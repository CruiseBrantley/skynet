const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const { promisify } = require('util')
const axios = require('axios')
const logger = require('../logger')

const execFileAsync = promisify(execFile)

const HEALTH_FILE = path.join(__dirname, '../data/responsiveness_health.json')
const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000 // At most 1 DM alert per issue every 6 hours
const SYSTEM1_SLOW_MS = parseInt(process.env.WATCHDOG_SYSTEM1_SLOW_MS, 10) || 4000
const HA_SLOW_MS = parseInt(process.env.WATCHDOG_HA_SLOW_MS, 10) || 2500
const SWAP_WARN_MB = parseInt(process.env.WATCHDOG_SWAP_WARN_MB, 10) || 4500

class ResponsivenessWatchdog {
  constructor () {
    this.consecutiveFailures = new Map() // key -> count
    this.lastAlertAt = new Map() // key -> timestamp
    this.lastSnapshot = null
  }

  _recordStatus (key, ok) {
    if (ok) {
      this.consecutiveFailures.set(key, 0)
      return 0
    }
    const next = (this.consecutiveFailures.get(key) || 0) + 1
    this.consecutiveFailures.set(key, next)
    return next
  }

  _canAlert (key) {
    const prev = this.lastAlertAt.get(key) || 0
    return (Date.now() - prev) >= ALERT_COOLDOWN_MS
  }

  async _notifyOwner (discordClient, key, message) {
    if (!this._canAlert(key)) return false
    const ownerId = process.env.OWNER_ID
    if (!discordClient || !ownerId || !discordClient.users?.fetch) return false
    try {
      const owner = await discordClient.users.fetch(ownerId)
      if (owner) {
        await owner.send(message)
        this.lastAlertAt.set(key, Date.now())
        logger.info(`ResponsivenessWatchdog: Sent owner alert for "${key}".`)
        return true
      }
    } catch (err) {
      logger.warn(`ResponsivenessWatchdog: Could not DM owner (${key}): ${err.message}`)
    }
    return false
  }

  async checkSystem1 () {
    const baseUrl = (process.env.SYSTEM1_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '')
    const model = process.env.SYSTEM1_MODEL || 'nimble'
    const result = { ok: true, warm: false, latencyMs: null, repaired: false, detail: null }

    try {
      const psRes = await axios.get(`${baseUrl}/api/ps`, { timeout: 3000 })
      const models = Array.isArray(psRes.data?.models) ? psRes.data.models : []
      const loaded = models.some(m => String(m?.name || '').toLowerCase().startsWith(model.toLowerCase()))
      result.warm = loaded

      const t0 = Date.now()
      await axios.post(
        `${baseUrl}/v1/systemone`,
        {
          model,
          state: 'watchdog ping',
          questions: { ok: { type: 'noul', instructions: 'Is this a ping?' } },
          keep_alive: -1
        },
        { timeout: 15000 }
      )
      result.latencyMs = Date.now() - t0
      if (!loaded) {
        result.repaired = true
        result.warm = true
        result.detail = `Re-warmed ${model} into VRAM (${result.latencyMs}ms)`
        logger.info(`ResponsivenessWatchdog: ${result.detail}`)
      } else if (result.latencyMs > SYSTEM1_SLOW_MS) {
        result.ok = false
        result.detail = `System 1 (${model}) slow: ${result.latencyMs}ms > ${SYSTEM1_SLOW_MS}ms`
      }
    } catch (err) {
      result.ok = false
      result.detail = `System 1 (${model}) unreachable/error: ${err.message}`
    }
    return result
  }

  async checkMacMemory () {
    const result = { ok: true, swapUsedMb: null, topProcess: null, detail: null }
    if (process.platform !== 'darwin') return result

    try {
      const { stdout } = await execFileAsync('sysctl', ['-n', 'vm.swapusage'], { timeout: 3000 })
      const m = String(stdout).match(/used\s*=\s*([\d.]+)M/i)
      if (m) {
        const usedMb = Math.round(parseFloat(m[1]))
        result.swapUsedMb = usedMb
        if (usedMb >= SWAP_WARN_MB) {
          result.ok = false
          try {
            const { stdout: psOut } = await execFileAsync('ps', ['-eo', 'rss=,comm=', '-r'], { timeout: 3000 })
            const topLines = String(psOut).trim().split('\n').slice(0, 3).map(line => {
              const parts = line.trim().match(/^(\d+)\s+(.+)$/)
              if (!parts) return line.trim()
              const mb = Math.round(parseInt(parts[1], 10) / 1024)
              return `${path.basename(parts[2])} (${mb} MB)`
            })
            result.topProcess = topLines.join(', ')
          } catch (_) {}
          result.detail = `High macOS swap (${usedMb} MB >= ${SWAP_WARN_MB} MB)${result.topProcess ? ` — top RAM: ${result.topProcess}` : ''}`
        }
      }
    } catch (err) {
      result.detail = `Memory check skipped: ${err.message}`
    }
    return result
  }

  async checkHomeAssistant () {
    const baseUrl = (process.env.HOME_ASSISTANT_URL || '').trim().replace(/\/+$/, '')
    const token = (process.env.HOME_ASSISTANT_TOKEN || '').trim()
    if (!baseUrl || !token) return { ok: true, skipped: true, latencyMs: null }

    const t0 = Date.now()
    try {
      await axios.get(`${baseUrl}/api/config`, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 4000
      })
      const latencyMs = Date.now() - t0
      if (latencyMs > HA_SLOW_MS) {
        return { ok: false, latencyMs, detail: `Home Assistant slow: ${latencyMs}ms > ${HA_SLOW_MS}ms` }
      }
      return { ok: true, latencyMs, detail: null }
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, detail: `Home Assistant unreachable: ${err.message}` }
    }
  }

  async checkPrimaryContextDrift () {
    const host = (process.env.OLLAMA_REMOTE_HOST || '').trim()
    const port = parseInt(process.env.OLLAMA_REMOTE_PORT, 10) || 11434
    const model = (process.env.OLLAMA_REMOTE_MODEL || '').trim()
    if (!host || !model || !/qwen[34]/i.test(model)) {
      return { ok: true, skipped: true }
    }

    try {
      const res = await axios.get(`http://${host}:${port}/api/ps`, { timeout: 2000 })
      const models = Array.isArray(res.data?.models) ? res.data.models : []
      const loaded = models.find(m => String(m?.name || '').toLowerCase() === model.toLowerCase())
      if (!loaded) return { ok: true, loaded: false, contextLength: null }
      const ctx = Number(loaded.context_length || 0)
      if (ctx > 0 && ctx < 32768) {
        return {
          ok: false,
          loaded: true,
          contextLength: ctx,
          detail: `Primary GPU (${host}) ${model} drifted to num_ctx=${ctx} (expected >= 32768)`
        }
      }
      return { ok: true, loaded: true, contextLength: ctx }
    } catch (_) {
      // Sleeping primary PC is normal; not a failure
      return { ok: true, online: false }
    }
  }

  async checkSearxng () {
    const url = (process.env.SEARXNG_URL || '').trim().replace(/\/+$/, '')
    if (!url || (!url.includes('127.0.0.1') && !url.includes('localhost'))) {
      return { ok: true, skipped: true }
    }

    const t0 = Date.now()
    try {
      await axios.get(`${url}/`, { timeout: 3000 })
      return { ok: true, latencyMs: Date.now() - t0, repaired: false }
    } catch (err) {
      const fails = this._recordStatus('searxng_raw', false)
      let repaired = false
      if (fails >= 2 && process.platform === 'darwin') {
        try {
          const uid = typeof process.getuid === 'function' ? process.getuid() : null
          if (uid !== null) {
            await execFileAsync('launchctl', ['kickstart', '-k', `gui/${uid}/com.user.searxng`], { timeout: 5000 })
            repaired = true
            logger.info('ResponsivenessWatchdog: Auto-restarted com.user.searxng via launchctl.')
          }
        } catch (kickErr) {
          logger.warn(`ResponsivenessWatchdog: Failed to restart com.user.searxng: ${kickErr.message}`)
        }
      }
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        repaired,
        detail: `Local SearXNG down (${err.message})${repaired ? ' — auto-restart triggered' : ''}`
      }
    }
  }

  async runCheck ({ discordClient = null } = {}) {
    const [system1, memory, homeAssistant, primaryCtx, searxng] = await Promise.all([
      this.checkSystem1(),
      this.checkMacMemory(),
      this.checkHomeAssistant(),
      this.checkPrimaryContextDrift(),
      this.checkSearxng()
    ])

    const checks = { system1, memory, homeAssistant, primaryCtx, searxng }
    const issues = []
    const repairs = []

    for (const [key, res] of Object.entries(checks)) {
      if (res.repaired && res.detail) repairs.push(res.detail)
      const failCount = this._recordStatus(key, Boolean(res.ok))
      if (!res.ok && res.detail) {
        issues.push({ key, failCount, detail: res.detail })
        // Require 2 consecutive failures before alerting owner (avoids transient blip spam)
        if (failCount >= 2) {
          await this._notifyOwner(
            discordClient,
            key,
            `⚠️ **Skynet Responsiveness Watchdog**\n**Issue:** ${res.detail}\n*(Detected on ${failCount} consecutive checks; alerts muted for 6h.)*`
          )
        }
      }
    }

    const snapshot = {
      checkedAt: Date.now(),
      ok: issues.length === 0,
      checks,
      repairs,
      issues
    }
    this.lastSnapshot = snapshot

    try {
      const dir = path.dirname(HEALTH_FILE)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(HEALTH_FILE, JSON.stringify(snapshot, null, 2), 'utf8')
    } catch (_) {}

    if (issues.length > 0) {
      logger.warn(`ResponsivenessWatchdog: ${issues.length} issue(s) — ${issues.map(i => i.detail).join(' | ')}`)
    } else {
      logger.info(
        'ResponsivenessWatchdog: All healthy ' +
        `(S1=${system1.latencyMs ?? '-'}ms, HA=${homeAssistant.latencyMs ?? '-'}ms, swap=${memory.swapUsedMb ?? '-'}MB)`
      )
    }

    return snapshot
  }

  getLastSnapshot () {
    if (this.lastSnapshot) return this.lastSnapshot
    try {
      if (fs.existsSync(HEALTH_FILE)) {
        return JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8'))
      }
    } catch (_) {}
    return null
  }
}

const watchdog = new ResponsivenessWatchdog()
watchdog.ResponsivenessWatchdog = ResponsivenessWatchdog
module.exports = watchdog
