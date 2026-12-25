const net = require('net')
const axios = require('axios')
const logger = require('../logger')

const DEFAULT_INTERVAL_MS = 15000
const DEFAULT_TIMEOUT_MS = 800
const INSTALLED_TAGS_TTL_MS = 5 * 60 * 1000
const WARM_RETRY_COOLDOWN_MS = 2 * 60 * 1000
const COLD_POLLS_BEFORE_AUTO_WARM = 2

function isDecisionModel (modelName) {
  return /^nimble(?:[:-]|$)/i.test(String(modelName || '').trim())
}

function getWarmNumCtx (id, model) {
  if (isDecisionModel(model)) return null
  if (id === 'secondary') {
    return parseInt(process.env.OLLAMA_SECONDARY_NUM_CTX, 10) || 16384
  }
  const lower = String(model || '').toLowerCase()
  if (/qwen[34]/i.test(lower)) return 65536
  if (lower.includes('qwen') || lower.includes('gemma4')) return 16384
  return 8192
}

function modelNameMatches (loadedName, targetModel) {
  const a = String(loadedName || '').toLowerCase().trim()
  const b = String(targetModel || '').toLowerCase().trim()
  if (!a || !b) return false
  if (a === b) return true
  if (a === `${b}:latest` || `${a}:latest` === b) return true
  return a.split(':')[0] === b.split(':')[0] && (!b.includes(':') || a.includes(b))
}

async function fetchOllamaLoadedModels (host, port, timeoutMs = DEFAULT_TIMEOUT_MS) {
  try {
    const res = await axios.get(`http://${host}:${port}/api/ps`, { timeout: timeoutMs })
    const models = Array.isArray(res?.data?.models) ? res.data.models : []
    return models.map(m => m?.name || m?.model).filter(Boolean)
  } catch (_) {
    return null
  }
}

async function fetchOllamaInstalledModels (host, port, timeoutMs = 1500) {
  try {
    const res = await axios.get(`http://${host}:${port}/api/tags`, { timeout: timeoutMs })
    const models = Array.isArray(res?.data?.models) ? res.data.models : []
    return models.map(m => m?.name || m?.model).filter(Boolean)
  } catch (_) {
    return null
  }
}

function parseUrlHostPort (rawUrl, fallbackPort = 80) {
  if (!rawUrl) return null
  try {
    const u = new URL(rawUrl)
    return {
      host: u.hostname,
      port: parseInt(u.port, 10) || (u.protocol === 'https:' ? 443 : fallbackPort)
    }
  } catch (_) {
    return null
  }
}

function checkTcp (host, port, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (!host || !port) return resolve(false)
    const socket = new net.Socket()
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch (_) {}
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    try {
      socket.connect(port, host)
    } catch (_) {
      finish(false)
    }
  })
}

class NodeHealthMonitor {
  constructor () {
    this._state = new Map() // id -> { id, name, model, host, port, online, checkedAt }
    this._installedCache = new Map() // id -> { models: string[], fetchedAt: number }
    this._lastWarmAttempt = new Map() // `${id}:${model}` -> timestamp
    this._coldPolls = new Map() // id -> consecutive cold poll count
    this._missingModelWarned = new Set()
    this._reconciling = false
    this._timer = null
    this._inFlightRefresh = null
    this._lastRefreshAt = 0
  }

  getSecondarySystem1Model () {
    return process.env.SYSTEM1_SECONDARY_MODEL || 'nimble:9b-q4_K_M'
  }

  getLocalSystem1Model () {
    return process.env.SYSTEM1_MODEL || process.env.VON_MODEL || 'nimble'
  }

  hasInstalledModel (id, targetModel) {
    const cached = this._installedCache.get(id)
    if (!cached || !Array.isArray(cached.models)) return false
    return cached.models.some(m => modelNameMatches(m, targetModel))
  }

  isSecondarySystem1Mode () {
    const primary = this._state.get('primary')
    const secondary = this._state.get('secondary')
    if (!primary?.online || !secondary?.online) return false
    return this.hasInstalledModel('secondary', this.getSecondarySystem1Model())
  }

  /**
   * Returns the preferred System 1 endpoint based on live GPU topology.
   * When RTX 5090 is online and RTX 3070 has nimble:9b-q4_K_M installed,
   * routes System 1 to the 3070 (~150-220ms) with instant fallback to Mac Mini.
   */
  getActiveSystem1Target () {
    const localModel = this.getLocalSystem1Model()
    const localBaseURL = (process.env.SYSTEM1_BASE_URL || process.env.VON_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '')
    if (this.isSecondarySystem1Mode()) {
      const secondary = this._state.get('secondary')
      if (secondary?.host && secondary?.port) {
        return {
          id: 'secondary',
          baseURL: `http://${secondary.host}:${secondary.port}`,
          model: this.getSecondarySystem1Model(),
          fallbackBaseURL: localBaseURL,
          fallbackModel: localModel
        }
      }
    }
    return {
      id: 'local',
      baseURL: localBaseURL,
      model: localModel,
      fallbackBaseURL: null,
      fallbackModel: null
    }
  }

  getNodeDefinitions () {
    const primaryHost = process.env.OLLAMA_REMOTE_HOST || '192.168.50.182'
    const primaryPort = parseInt(process.env.OLLAMA_REMOTE_PORT, 10) || 11434
    const secondaryHost = process.env.OLLAMA_SECONDARY_HOST || '192.168.50.100'
    const secondaryPort = parseInt(process.env.OLLAMA_SECONDARY_PORT, 10) || 11434
    const primarySearx = parseUrlHostPort(process.env.SEARXNG_URL, 8888)
    const fallbackSearx = parseUrlHostPort(process.env.SEARXNG_FALLBACK_URL, 8888)
    const homeAssistant = parseUrlHostPort(process.env.HOME_ASSISTANT_URL, 80)

    const isLocalSearx = primarySearx && (primarySearx.host === '127.0.0.1' || primarySearx.host === 'localhost')
    const secondaryIsSystem1 = this.isSecondarySystem1Mode()
    const secondaryModel = secondaryIsSystem1
      ? this.getSecondarySystem1Model()
      : (process.env.OLLAMA_SECONDARY_MODEL || 'qwen3.5:9b')
    const defs = [
      { id: 'primary', name: 'RTX 5090 (Primary)', model: process.env.OLLAMA_REMOTE_MODEL || process.env.OLLAMA_MODEL || 'qwen4:35b-a3b', host: primaryHost, port: primaryPort, kind: 'ollama' },
      { id: 'secondary', name: secondaryIsSystem1 ? 'RTX 3070 (System 1)' : 'RTX 3070 (Fallback)', model: secondaryModel, host: secondaryHost, port: secondaryPort, kind: 'ollama' },
      { id: 'local', name: secondaryIsSystem1 ? 'Mac Mini (System 1 Backup)' : 'Mac Mini (System 1)', model: this.getLocalSystem1Model(), host: '127.0.0.1', port: 11434, kind: 'ollama' },
      { id: 'search', name: isLocalSearx ? 'Mac Mini (SearXNG)' : 'RPi 5 (SearXNG)', model: 'Meta-Search', host: primarySearx?.host || null, port: primarySearx?.port || 8888, kind: 'service' }
    ]

    if (fallbackSearx) {
      defs.push({
        id: 'search_backup',
        name: 'Mac Mini (SearXNG Backup)',
        model: 'Meta-Search',
        host: fallbackSearx.host,
        port: fallbackSearx.port
      })
    }
    if (homeAssistant) {
      defs.push({
        id: 'home_assistant',
        name: 'RPi 5 (Home Assistant)',
        model: 'Smart Home + AdGuard',
        host: homeAssistant.host,
        port: homeAssistant.port
      })
    }
    return defs
  }

  async refresh ({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (this._inFlightRefresh) return this._inFlightRefresh
    const defs = this.getNodeDefinitions()

    this._inFlightRefresh = (async () => {
      const now = Date.now()
      const results = await Promise.all(
        defs.map(async (d) => {
          const prev = this._state.get(d.id)
          const online = d.host ? await checkTcp(d.host, d.port, timeoutMs) : false
          let warm = null
          let loadedModels = []
          if (online && d.kind === 'ollama') {
            const cachedTags = this._installedCache.get(d.id)
            const needTags = !cachedTags || (now - cachedTags.fetchedAt) > INSTALLED_TAGS_TTL_MS
            const [loaded, installed] = await Promise.all([
              fetchOllamaLoadedModels(d.host, d.port, Math.max(timeoutMs, 1000)),
              needTags ? fetchOllamaInstalledModels(d.host, d.port, 1500) : Promise.resolve(null)
            ])
            if (Array.isArray(installed)) {
              this._installedCache.set(d.id, { models: installed, fetchedAt: now })
            }
            if (Array.isArray(loaded)) {
              loadedModels = loaded
              warm = loaded.some(m => modelNameMatches(m, d.model))
            }
          } else if (!online && d.kind === 'ollama') {
            warm = false
          }
          if (prev && prev.online !== online) {
            logger.info(`NodeHealth: ${d.name} (${d.host}:${d.port}) transitioned ${prev.online ? 'ONLINE -> OFFLINE' : 'OFFLINE -> ONLINE'}`)
          }
          const entry = { ...d, online, warm, loadedModels, checkedAt: now }
          this._state.set(d.id, entry)
          if (d.kind === 'ollama') {
            if (online && warm === false) {
              this._coldPolls.set(d.id, (this._coldPolls.get(d.id) || 0) + 1)
            } else {
              this._coldPolls.set(d.id, 0)
            }
          }
          return entry
        })
      )
      // Re-evaluate secondary's warm status if its active role changed after primary/tags refreshed
      const secEntry = this._state.get('secondary')
      if (secEntry && secEntry.online) {
        const secondaryIsSystem1 = this.isSecondarySystem1Mode()
        const activeModel = secondaryIsSystem1
          ? this.getSecondarySystem1Model()
          : (process.env.OLLAMA_SECONDARY_MODEL || 'qwen3.5:9b')
        secEntry.model = activeModel
        secEntry.name = secondaryIsSystem1 ? 'RTX 3070 (System 1)' : 'RTX 3070 (Fallback)'
        secEntry.warm = Array.isArray(secEntry.loadedModels)
          ? secEntry.loadedModels.some(m => modelNameMatches(m, activeModel))
          : secEntry.warm
      }
      this._lastRefreshAt = now
      return results
    })()

    try {
      const results = await this._inFlightRefresh
      if (process.env.NODE_ENV !== 'test' && process.env.NODE_AUTO_WARM !== 'false') {
        this.reconcileWarmModels().catch(() => {})
      }
      return results
    } finally {
      this._inFlightRefresh = null
    }
  }

  start (intervalMs = DEFAULT_INTERVAL_MS) {
    if (this._timer || process.env.NODE_ENV === 'test') return
    this.refresh().catch(() => {})
    this._timer = setInterval(() => {
      this.refresh().catch(() => {})
    }, intervalMs)
    if (this._timer.unref) this._timer.unref()
  }

  stop () {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
  }

  /**
   * Returns cached online boolean for a node ID, or null if not yet probed.
   */
  isOnline (id, maxAgeMs = 45000) {
    const entry = this._state.get(id)
    if (!entry) return null
    if (Date.now() - entry.checkedAt > maxAgeMs) return null
    return Boolean(entry.online)
  }

  /**
   * Immediately marks a node offline/online on live request failure/success so failover is instant.
   */
  markStatus (id, online) {
    let entry = this._state.get(id)
    if (!entry) {
      const def = this.getNodeDefinitions().find(d => d.id === id)
      if (!def) return
      entry = { ...def, online: Boolean(online), checkedAt: Date.now() }
      this._state.set(id, entry)
      return
    }
    entry.online = Boolean(online)
    entry.checkedAt = Date.now()
  }

  /**
   * Look up cached online status by host and port (returns boolean or null if untracked/stale).
   */
  isHostOnline (host, port, maxAgeMs = 45000) {
    if (!host) return null
    const targetPort = parseInt(port, 10) || 80
    for (const entry of this._state.values()) {
      if (entry.host === host && entry.port === targetPort) {
        if (Date.now() - entry.checkedAt > maxAgeMs) return null
        return Boolean(entry.online)
      }
    }
    return null
  }

  /**
   * Update cached status for any tracked node matching host and port.
   */
  markHostStatus (host, port, online) {
    if (!host) return
    const targetPort = parseInt(port, 10) || 80
    const now = Date.now()
    for (const entry of this._state.values()) {
      if (entry.host === host && entry.port === targetPort) {
        entry.online = Boolean(online)
        entry.checkedAt = now
      }
    }
  }

  async _pingOllamaModel (host, port, model, keepAlive, numCtx = null) {
    if (isDecisionModel(model)) {
      await axios.post(
        `http://${host}:${port}/v1/systemone`,
        {
          model,
          state: 'ping',
          questions: { ok: { type: 'noul', instructions: 'Ready?' } },
          keep_alive: keepAlive
        },
        { timeout: 120000 }
      )
      return
    }
    const body = { model, prompt: '', keep_alive: keepAlive, stream: false }
    if (keepAlive !== 0 && keepAlive !== '0' && Number.isFinite(numCtx) && numCtx > 0) {
      body.options = { num_ctx: numCtx }
    }
    await axios.post(
      `http://${host}:${port}/api/generate`,
      body,
      { timeout: 120000 }
    )
  }

  /**
   * Automatically keeps the right models warm on each online GPU based on topology:
   * - 5090 ONLINE: warm 5090 primary chat model; shift 3070 to nimble (unload fallback chat model).
   * - 5090 OFFLINE: shift 3070 to fallback chat model (unload nimble); keep Mac Mini nimble warm.
   */
  async reconcileWarmModels () {
    if (this._reconciling) return
    this._reconciling = true
    const now = Date.now()
    const canAttempt = (id, model) => {
      const key = `${id}:${model}`
      const last = this._lastWarmAttempt.get(key) || 0
      if (now - last < WARM_RETRY_COOLDOWN_MS) return false
      this._lastWarmAttempt.set(key, now)
      return true
    }

    try {
      const primary = this._state.get('primary')
      const secondary = this._state.get('secondary')
      const local = this._state.get('local')

      // 1. Keep RTX 5090 warm whenever it is online (require consecutive cold polls to avoid racing a live reload)
      if (primary?.online && primary.warm === false && (this._coldPolls.get('primary') || 0) >= COLD_POLLS_BEFORE_AUTO_WARM && canAttempt('primary', primary.model)) {
        const ka = process.env.OLLAMA_REMOTE_KEEP_ALIVE || -1
        const numCtx = getWarmNumCtx('primary', primary.model)
        this._pingOllamaModel(primary.host, primary.port, primary.model, ka, numCtx)
          .then(() => logger.info(`NodeHealth: Auto-warmed ${primary.name} (${primary.model}, num_ctx=${numCtx}, keep_alive=${ka})`))
          .catch(err => logger.warn(`NodeHealth: Auto-warm ${primary.name} failed: ${err.message}`))
      }

      // 2. Shift RTX 3070 role based on whether RTX 5090 is online
      if (secondary?.online) {
        const fallbackChatModel = process.env.OLLAMA_SECONDARY_MODEL || 'qwen3.5:9b'
        const secSystem1Model = this.getSecondarySystem1Model()
        const loaded = Array.isArray(secondary.loadedModels) ? secondary.loadedModels : []

        if (primary?.online) {
          if (this.hasInstalledModel('secondary', secSystem1Model)) {
            // Unload fallback chat model first if still resident, then warm nimble on 3070
            if (loaded.some(m => modelNameMatches(m, fallbackChatModel))) {
              await this._pingOllamaModel(secondary.host, secondary.port, fallbackChatModel, 0).catch(() => {})
            }
            if (!loaded.some(m => modelNameMatches(m, secSystem1Model)) && canAttempt('secondary', secSystem1Model)) {
              await this._pingOllamaModel(secondary.host, secondary.port, secSystem1Model, -1)
                .then(() => logger.info(`NodeHealth: Shifted RTX 3070 to System 1 (${secSystem1Model}, keep_alive=-1)`))
                .catch(err => logger.warn(`NodeHealth: Failed to warm ${secSystem1Model} on RTX 3070: ${err.message}`))
            }
          } else if (!this._missingModelWarned.has(secSystem1Model)) {
            this._missingModelWarned.add(secSystem1Model)
            logger.info(`NodeHealth: RTX 5090 is online, but ${secSystem1Model} is not installed on RTX 3070 (run "ollama pull ${secSystem1Model}" on 3070 to offload System 1).`)
          }
        } else {
          // 5090 is offline -> 3070 serves as primary fallback chat LLM
          if (loaded.some(m => modelNameMatches(m, secSystem1Model))) {
            await this._pingOllamaModel(secondary.host, secondary.port, secSystem1Model, 0).catch(() => {})
          }
          if (!loaded.some(m => modelNameMatches(m, fallbackChatModel)) && canAttempt('secondary', fallbackChatModel)) {
            const ka = process.env.OLLAMA_SECONDARY_KEEP_ALIVE || -1
            const numCtx = getWarmNumCtx('secondary', fallbackChatModel)
            await this._pingOllamaModel(secondary.host, secondary.port, fallbackChatModel, ka, numCtx)
              .then(() => logger.info(`NodeHealth: Auto-warmed RTX 3070 fallback (${fallbackChatModel}, num_ctx=${numCtx}, keep_alive=${ka})`))
              .catch(err => logger.warn(`NodeHealth: Auto-warm RTX 3070 fallback failed: ${err.message}`))
          }
        }
      }

      // 3. Keep Mac Mini System 1 warm when it is the active System 1 host
      if (local?.online && !this.isSecondarySystem1Mode() && local.warm === false && (this._coldPolls.get('local') || 0) >= COLD_POLLS_BEFORE_AUTO_WARM && canAttempt('local', local.model)) {
        this._pingOllamaModel(local.host, local.port, local.model, -1)
          .then(() => logger.info(`NodeHealth: Auto-warmed ${local.name} (${local.model}, keep_alive=-1)`))
          .catch(err => logger.warn(`NodeHealth: Auto-warm ${local.name} failed: ${err.message}`))
      }
    } finally {
      this._reconciling = false
    }
  }

  /**
   * Pre-warms an Ollama node by loading its configured model into VRAM (0 generated tokens).
   */
  async warmNode (id, keepAlive = null) {
    const def = this.getNodeDefinitions().find(d => d.id === id)
    if (!def || def.kind !== 'ollama' || !def.host) {
      return { ok: false, error: `Unknown or non-Ollama node "${id}".` }
    }
    const ka = keepAlive !== null
      ? keepAlive
      : (isDecisionModel(def.model)
          ? -1
          : (id === 'primary' ? (process.env.OLLAMA_REMOTE_KEEP_ALIVE || -1) : (process.env.OLLAMA_SECONDARY_KEEP_ALIVE || -1)))
    const start = Date.now()
    const numCtx = getWarmNumCtx(def.id, def.model)
    try {
      await this._pingOllamaModel(def.host, def.port, def.model, ka, numCtx)
      await this.refresh()
      const elapsedMs = Date.now() - start
      logger.info(`NodeHealth: Warmed ${def.name} (${def.model}${numCtx ? `, num_ctx=${numCtx}` : ''}) in ${elapsedMs}ms (keep_alive=${ka})`)
      return { ok: true, id: def.id, model: def.model, elapsedMs }
    } catch (err) {
      logger.warn(`NodeHealth: Failed to warm ${def.name}: ${err.message}`)
      return { ok: false, error: err.message }
    }
  }

  /**
   * Returns public-safe node summaries for the Web UI Status Drawer (triggers a refresh if stale).
   */
  async getSnapshot ({ maxAgeMs = 15000 } = {}) {
    if (!this._lastRefreshAt || Date.now() - this._lastRefreshAt > maxAgeMs) {
      await this.refresh()
    }
    const defs = this.getNodeDefinitions()
    return defs.map(d => {
      const s = this._state.get(d.id)
      const online = Boolean(s?.online)
      const warm = d.kind === 'ollama' ? (online ? (s?.warm ?? null) : false) : null
      const status = !online ? 'offline' : (warm === false ? 'cold' : 'ready')
      return {
        id: d.id,
        name: d.name,
        model: d.model,
        online,
        warm,
        status
      }
    })
  }
}

const monitor = new NodeHealthMonitor()
monitor.start()

module.exports = monitor
module.exports.NodeHealthMonitor = NodeHealthMonitor
module.exports.checkTcp = checkTcp
