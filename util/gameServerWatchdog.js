const childProcess = require('child_process')
const dgram = require('dgram')
const fs = require('fs')
const path = require('path')
const { EmbedBuilder } = require('discord.js')
const logger = require('../logger')
const { clearCache } = require('./gameServerDetector')
const stateStore = require('./StateStore')

const appConfigPath = path.join(__dirname, '../config/steam_apps.json')
const DEFAULT_IDLE_MINUTES = 30
const DEFAULT_CHECK_INTERVAL_MS = 2 * 60 * 1000 // 2 minutes

// In-memory state tracking:
// Map<appKey, { idleSince: number|null, startedAt: number|null, lastPlayerCount: number }>
const serverIdleState = new Map()

let watchdogInterval = null
let isCheckRunning = false

function loadSteamApps () {
  try {
    if (fs.existsSync(appConfigPath)) {
      const data = fs.readFileSync(appConfigPath, 'utf8')
      const apps = JSON.parse(data)
      if (Array.isArray(apps)) return apps
    }
  } catch (err) {
    logger.error(`gameServerWatchdog: Failed to read steam_apps.json: ${err.message}`)
  }
  return []
}

function runSSH (command, { timeout = 10000 } = {}) {
  const sshHost = process.env.STEAM_SSH_HOST
  const sshKey = process.env.STEAM_SSH_KEY

  return new Promise((resolve, reject) => {
    if (!sshHost || !sshKey) {
      return reject(new Error('STEAM_SSH_HOST or STEAM_SSH_KEY not configured.'))
    }

    childProcess.execFile(
      'ssh',
      [
        '-i', sshKey,
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'ConnectTimeout=5',
        '-o', 'ServerAliveInterval=10',
        '-o', 'ServerAliveCountMax=2',
        sshHost,
        command
      ],
      { timeout },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout
          error.stderr = stderr
          return reject(error)
        }
        resolve((stdout || '').trim())
      }
    )
  })
}

/**
 * Queries server info via Steam A2S protocol.
 */
function getServerInfo (host, port, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const client = dgram.createSocket('udp4')
    const query = Buffer.from([
      0xFF, 0xFF, 0xFF, 0xFF,
      0x54, 0x53, 0x6F, 0x75, 0x72, 0x63, 0x65, 0x20,
      0x45, 0x6E, 0x67, 0x69, 0x6E, 0x65, 0x20, 0x51,
      0x75, 0x65, 0x72, 0x79, 0x00
    ])

    let resolved = false
    let timer = null

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      try { client.close() } catch {}
    }

    const sendQuery = (payload) => {
      client.send(payload, port, host, (err) => {
        if (err && !resolved) {
          resolved = true
          cleanup()
          reject(err)
        }
      })
    }

    timer = setTimeout(() => {
      if (!resolved) {
        resolved = true
        cleanup()
        resolve(null)
      }
    }, timeout)

    client.on('message', (msg) => {
      if (resolved) return

      if (msg.length === 9 && msg[4] === 0x41) {
        const challenge = msg.slice(5)
        const challengeQuery = Buffer.concat([query, challenge])
        sendQuery(challengeQuery)
        return
      }

      resolved = true
      cleanup()

      try {
        let offset = 6
        const readString = () => {
          const end = msg.indexOf(0, offset)
          if (end === -1) return ''
          const str = msg.toString('utf8', offset, end)
          offset = end + 1
          return str
        }

        const info = {
          name: readString(),
          map: readString(),
          folder: readString(),
          game: readString()
        }

        offset += 2 // Skip Steam ID
        info.players = msg.readUInt8(offset)
        offset += 1
        info.maxPlayers = msg.readUInt8(offset)
        offset += 1
        info.bots = msg.readUInt8(offset)
        offset += 1
        info.serverType = String.fromCharCode(msg.readUInt8(offset))
        offset += 1
        info.environment = String.fromCharCode(msg.readUInt8(offset))
        offset += 1
        info.visibility = msg.readUInt8(offset)
        offset += 1
        info.vac = msg.readUInt8(offset)
        offset += 1
        info.version = readString()

        resolve(info)
      } catch (err) {
        reject(err)
      }
    })

    client.on('error', (err) => {
      if (!resolved) {
        resolved = true
        cleanup()
        reject(err)
      }
    })

    sendQuery(query)
  })
}

/**
 * Checks if a game server process is currently running on the remote Windows host.
 */
async function isServerRunning (processName) {
  try {
    const tasklist = await runSSH('tasklist /FO CSV')
    return tasklist.toLowerCase().includes(processName.toLowerCase())
  } catch (err) {
    logger.warn(`gameServerWatchdog: Failed to check tasklist: ${err.message}`)
    return false
  }
}

/**
 * Tracks or updates the Discord channel where a server was started or commanded from.
 */
function trackServerChannel (appKey, channelId, guildId = null) {
  if (!appKey || !channelId) return
  let state = serverIdleState.get(appKey)
  if (!state) {
    state = {
      idleSince: null,
      startedAt: Date.now(),
      lastPlayerCount: 0,
      startedChannelId: channelId,
      startedGuildId: guildId
    }
    serverIdleState.set(appKey, state)
  } else {
    state.startedChannelId = channelId
    if (guildId) state.startedGuildId = guildId
    serverIdleState.set(appKey, state)
  }

  try {
    stateStore.set(`game_server_${appKey}_origin`, {
      channelId,
      guildId,
      startedAt: state.startedAt || Date.now()
    })
  } catch (err) {
    logger.warn(`gameServerWatchdog: Failed to persist channel origin: ${err.message}`)
  }
}

/**
 * Starts a game server process on the host via SSH.
 */
async function startServerProcess (app, { channelId = null, guildId = null } = {}) {
  const originChannelId = channelId || app.channelId || null
  const originGuildId = guildId || app.guildId || null

  const running = await isServerRunning(app.processName)
  if (running) {
    if (originChannelId) {
      trackServerChannel(app.key, originChannelId, originGuildId)
    }
    return { success: true, alreadyRunning: true }
  }

  const exeParts = app.executable.split(' ')
  const exePath = `${app.installDir}\\${exeParts[0]}`
  const cmdArgs = exeParts.slice(1).join(' ')
  const fullCmd = cmdArgs ? `\\"${exePath}\\" ${cmdArgs}` : `\\"${exePath}\\"`

  try {
    await runSSH(
      `powershell -Command "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${fullCmd}'; CurrentDirectory='${app.installDir}'}"`,
      { timeout: 15000 }
    )
  } catch {
    await runSSH(
      `wmic process call create "${app.installDir}\\${app.executable}", "${app.installDir}"`,
      { timeout: 15000 }
    )
  }

  // Record startup timestamp, origin channel, and reset idle state
  serverIdleState.set(app.key, {
    idleSince: null,
    startedAt: Date.now(),
    lastPlayerCount: 0,
    startedChannelId: originChannelId,
    startedGuildId: originGuildId
  })

  if (originChannelId) {
    try {
      stateStore.set(`game_server_${app.key}_origin`, {
        channelId: originChannelId,
        guildId: originGuildId,
        startedAt: Date.now()
      })
    } catch (e) {
      logger.warn(`gameServerWatchdog: Failed to persist start origin: ${e.message}`)
    }
  }

  clearCache()
  logger.info(`gameServerWatchdog: Successfully initiated start for "${app.name}" (origin channel: ${originChannelId || 'none'}).`)
  return { success: true, alreadyRunning: false }
}

/**
 * Stops a game server process gracefully (with force fallback).
 */
async function stopServerProcess (app, { force = false, waitMs = (process.env.NODE_ENV === 'test' ? 0 : 5000) } = {}) {
  const running = await isServerRunning(app.processName)
  if (!running) {
    serverIdleState.delete(app.key)
    try {
      stateStore.delete(`game_server_${app.key}_origin`)
    } catch {}
    clearCache()
    return { success: true, alreadyStopped: true }
  }

  const hostIp = (process.env.STEAM_SSH_HOST || '').split('@')[1]
  if (!force && app.queryPort && hostIp) {
    const info = await getServerInfo(hostIp, app.queryPort).catch(() => null)
    if (info && info.players > 0) {
      return { success: false, reason: 'players_online', playerCount: info.players }
    }
  }

  try {
    // Attempt graceful close first
    await runSSH(`taskkill /IM ${app.processName}`, { timeout: 10000 }).catch(() => {})
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs))

    // Check if still running; if so, force terminate process tree
    const checkAgain = await isServerRunning(app.processName)
    if (checkAgain) {
      await runSSH(`taskkill /F /IM ${app.processName} /T`, { timeout: 10000 }).catch(() => {})
      if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, 3000)))
    }
  } catch (err) {
    logger.error(`gameServerWatchdog: Error terminating "${app.name}": ${err.message}`)
    return { success: false, error: err.message }
  }

  serverIdleState.delete(app.key)
  try {
    stateStore.delete(`game_server_${app.key}_origin`)
  } catch {}
  clearCache()
  logger.info(`gameServerWatchdog: Stopped process "${app.processName}" for server "${app.name}".`)
  return { success: true, alreadyStopped: false }
}

/**
 * Posts an idle shutdown notification to the appropriate Discord channel.
 */
async function notifyIdleShutdown (coreOrClient, app) {
  try {
    let client = coreOrClient
    if (typeof coreOrClient?.getClient === 'function') {
      const adapter = coreOrClient.getClient('discord')
      client = adapter?.client || adapter
    } else if (coreOrClient?.client) {
      client = coreOrClient.client
    }

    if (!client?.guilds?.cache) return

    const state = serverIdleState.get(app.key)
    const startedChannelId = state?.startedChannelId
    const targetGuildId = state?.startedGuildId || app.guildId

    const guild = client.guilds.cache.get(targetGuildId)
    if (!guild) return

    // Find the best channel for the notification
    let targetChannel = null

    // 1. Highest priority: the exact channel the server was started from
    if (startedChannelId) {
      targetChannel = guild.channels.cache.get(startedChannelId)
      if (!targetChannel && typeof guild.channels.fetch === 'function') {
        targetChannel = await guild.channels.fetch(startedChannelId).catch(() => null)
      }
    }

    // 2. Secondary priority: statically configured app.channelId
    if (!targetChannel && app.channelId) {
      targetChannel = guild.channels.cache.get(app.channelId)
      if (!targetChannel && typeof guild.channels.fetch === 'function') {
        targetChannel = await guild.channels.fetch(app.channelId).catch(() => null)
      }
    }

    // 3. Fallback: discover best matching text channel
    if (!targetChannel) {
      const me = guild.members?.me || client.user
      const channels = guild.channels.cache.filter(c =>
        c.isTextBased && c.isTextBased() &&
        (!c.isThread || !c.isThread()) &&
        (!me || !c.permissionsFor || c.permissionsFor(me)?.has(['SendMessages', 'ViewChannel']))
      )

      const appKeyLower = (app.key || '').toLowerCase()
      const appNameLower = (app.name || '').toLowerCase()

      targetChannel =
        channels.find(c => c.name.toLowerCase() === appKeyLower || c.name.toLowerCase() === appNameLower) ||
        channels.find(c => c.name.toLowerCase().includes('game') || c.name.toLowerCase().includes('gaming')) ||
        (guild.systemChannel && (!me || !guild.systemChannel.permissionsFor || guild.systemChannel.permissionsFor(me)?.has(['SendMessages', 'ViewChannel'])) ? guild.systemChannel : null) ||
        channels.find(c => c.name.toLowerCase() === 'general') ||
        channels.first()
    }

    if (!targetChannel) return

    const idleMinutes = app.idleMinutes || DEFAULT_IDLE_MINUTES
    const embed = new EmbedBuilder()
      .setTitle(`💤 ${app.name} Server Idle Shutdown`)
      .setDescription(
        `The **${app.name}** server has been shut down after **${idleMinutes} minutes** of inactivity to free system resources for Skynet.\n\n` +
        `🎮 Players can restart it anytime using \`/server start ${app.key}\` or by clicking **Start Server** in \`/server status\`.`
      )
      .setColor(0x95a5a6)
      .setTimestamp()

    await targetChannel.send({ embeds: [embed] }).catch((err) => {
      logger.warn(`gameServerWatchdog: Failed to send shutdown notification: ${err.message}`)
    })
  } catch (err) {
    logger.warn(`gameServerWatchdog: Could not notify Discord: ${err.message}`)
  }
}

/**
 * Evaluates all configured game servers and stops any that have been empty for the idle threshold.
 */
async function checkIdleServers (coreOrClient, { forceNow = false, stopOptions = {} } = {}) {
  if (isCheckRunning && !forceNow) return
  isCheckRunning = true

  try {
    const apps = loadSteamApps()
    if (apps.length === 0) return

    const sshHost = process.env.STEAM_SSH_HOST
    if (!sshHost) return
    const hostIp = sshHost.split('@')[1]

    let tasklist = ''
    try {
      tasklist = await runSSH('tasklist /FO CSV', { timeout: 8000 })
    } catch (err) {
      logger.warn(`gameServerWatchdog: SSH unreachable or tasklist failed: ${err.message}`)
      return
    }

    const tasklistLower = tasklist.toLowerCase()
    const now = Date.now()

    for (const app of apps) {
      const isRunning = tasklistLower.includes(app.processName.toLowerCase())

      if (!isRunning) {
        serverIdleState.delete(app.key)
        continue
      }

      let info = null
      if (app.queryPort && hostIp) {
        try {
          info = await getServerInfo(hostIp, app.queryPort, 3000)
        } catch {
          info = null
        }
      }

      let state = serverIdleState.get(app.key)
      if (!state) {
        let savedChannel = null
        let savedGuild = null
        try {
          const persisted = stateStore.get(`game_server_${app.key}_origin`)
          if (persisted?.channelId) {
            savedChannel = persisted.channelId
            savedGuild = persisted.guildId
          }
        } catch {}

        state = {
          idleSince: null,
          startedAt: now,
          lastPlayerCount: 0,
          startedChannelId: savedChannel || app.channelId || null,
          startedGuildId: savedGuild || app.guildId || null
        }
        serverIdleState.set(app.key, state)
      }

      // If query failed or server is initializing:
      if (!info) {
        // If within 15-minute startup grace window, do not treat as idle
        if (state.startedAt && (now - state.startedAt) < 15 * 60 * 1000) {
          continue
        }
      }

      const players = info ? (info.players || 0) : 0
      state.lastPlayerCount = players

      if (players > 0) {
        state.idleSince = null
        serverIdleState.set(app.key, state)
      } else {
        // players === 0
        if (!state.idleSince) {
          state.idleSince = now
          serverIdleState.set(app.key, state)
          logger.info(`gameServerWatchdog: "${app.name}" is empty (0 players). Idle countdown started.`)
        } else {
          const thresholdMs = (app.idleMinutes || DEFAULT_IDLE_MINUTES) * 60 * 1000
          const idleElapsedMs = now - state.idleSince

          if (idleElapsedMs >= thresholdMs) {
            logger.info(`gameServerWatchdog: "${app.name}" idle for ${Math.round(idleElapsedMs / 60000)}m (>= ${thresholdMs / 60000}m). Stopping server.`)
            await stopServerProcess(app, { force: true, ...stopOptions })
            await notifyIdleShutdown(coreOrClient, app)
          }
        }
      }
    }
  } catch (err) {
    logger.error(`gameServerWatchdog: Exception during idle evaluation: ${err.message}`)
  } finally {
    isCheckRunning = false
  }
}

function startWatchdog (coreOrClient, intervalMs = DEFAULT_CHECK_INTERVAL_MS) {
  if (watchdogInterval) {
    clearInterval(watchdogInterval)
  }
  logger.info(`gameServerWatchdog: Started game server idle watchdog (interval: ${intervalMs / 1000}s).`)
  watchdogInterval = setInterval(() => {
    checkIdleServers(coreOrClient)
  }, intervalMs)
  if (watchdogInterval.unref) watchdogInterval.unref()
}

function stopWatchdog () {
  if (watchdogInterval) {
    clearInterval(watchdogInterval)
    watchdogInterval = null
    logger.info('gameServerWatchdog: Stopped.')
  }
}

function getIdleState (appKey) {
  return serverIdleState.get(appKey) || null
}

function resetIdleState (appKey) {
  serverIdleState.delete(appKey)
}

module.exports = {
  loadSteamApps,
  getServerInfo,
  isServerRunning,
  startServerProcess,
  stopServerProcess,
  trackServerChannel,
  checkIdleServers,
  notifyIdleShutdown,
  startWatchdog,
  stopWatchdog,
  getIdleState,
  resetIdleState,
  DEFAULT_IDLE_MINUTES
}
