const net = require('net')
const axios = require('axios')
const logger = require('../logger')

const DEFAULT_INTERVAL_MS = 15000
const DEFAULT_TIMEOUT_MS = 800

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
    this._timer = null
    this._inFlightRefresh = null
    this._lastRefreshAt = 0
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
    const defs = [
      { id: 'primary', name: 'RTX 5090 (Primary)', model: process.env.OLLAMA_REMOTE_MODEL || process.env.OLLAMA_MODEL || 'qwen4:35b-a3b', host: primaryHost, port: primaryPort, kind: 'ollama' },
      { id: 'secondary', name: 'RTX 3070 (Fallback)', model: process.env.OLLAMA_SECONDARY_MODEL || 'qwen3.5:9b', host: secondaryHost, port: secondaryPort, kind: 'ollama' },
      { id: 'local', name: 'Mac Mini (System 1)', model: process.env.SYSTEM1_MODEL || 'nimble', host: '127.0.0.1', port: 11434, kind: 'ollama' },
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
            const loaded = await fetchOllamaLoadedModels(d.host, d.port, Math.max(timeoutMs, 1000))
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
          return entry
        })
      )
      this._lastRefreshAt = now
      return results
    })()

    try {
      return await this._inFlightRefresh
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

  /**
   * Pre-warms an Ollama node by loading its configured model into VRAM (0 generated tokens).
   */
  async warmNode (id, keepAlive = null) {
    const def = this.getNodeDefinitions().find(d => d.id === id)
    if (!def || def.kind !== 'ollama' || !def.host) {
      return { ok: false, error: `Unknown or non-Ollama node "${id}".` }
    }
    const ka = keepAlive || (id === 'primary' ? (process.env.OLLAMA_REMOTE_KEEP_ALIVE || '30m') : '15m')
    const start = Date.now()
    try {
      await axios.post(
        `http://${def.host}:${def.port}/api/generate`,
        { model: def.model, prompt: '', keep_alive: ka, stream: false },
        { timeout: 120000 }
      )
      await this.refresh()
      const elapsedMs = Date.now() - start
      logger.info(`NodeHealth: Warmed ${def.name} (${def.model}) in ${elapsedMs}ms (keep_alive=${ka})`)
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
