const axios = require('axios')
const botAnnounce = require('../events/botAnnounce')
const logger = require('../logger')
const oauth = require('./oauth')
const express = require('express')
const getURL = require('./ngrok')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { stripBotPrefix } = require('../util/chat/constants')

const server = express()
const port = process.env.TWITCH_LISTEN_PORT
const configPath = path.join(__dirname, '../config/announcements.json')

server.use(express.json({ limit: '15mb' }))

let streamID
let oauthToken
const processedMessageIds = new Set()
const MESSAGE_ID_CACHE_SIZE = 1000

async function twitchSubscribe (id, url, twitchToken) {
  const data = {
    version: '1',
    type: 'stream.online',
    condition: {
      broadcaster_user_id: id
    },
    transport: {
      method: 'webhook',
      callback: await url,
      secret: 'abcdefghij0123456789'
    }
  }
  return axios
    .post('https://api.twitch.tv/helix/eventsub/subscriptions', data, {
      headers: {
        'Client-ID': process.env.TWITCH_CLIENTID,
        Authorization: `Bearer ${twitchToken || oauthToken}`,
        'Content-Type': 'application/json'
      }
    })
    .then(res => {
      logger.info('Successfully subscribed to Twitch Updates for ' + id)
      return res.status
    })
    .catch(err => {
      logger.info(`Failed Subscribing for ${id}: ${err.response?.data?.message || err.message}`)
      return err.response?.data
    })
}

async function deleteSubscription (subscriptionId) {
  return axios
    .delete(`https://api.twitch.tv/helix/eventsub/subscriptions?id=${subscriptionId}`, {
      headers: {
        'Client-ID': process.env.TWITCH_CLIENTID,
        Authorization: `Bearer ${oauthToken}`
      }
    })
    .then(res =>
      logger.info('Successfully deleted Twitch subscription: ' + subscriptionId)
    )
    .catch(err => {
      logger.info(`Failed deleting subscription ${subscriptionId}: ${err.message}`)
    })
}

async function getSubscriptions (oauthParam) {
  return axios
    .get('https://api.twitch.tv/helix/eventsub/subscriptions', {
      headers: {
        'Client-ID': process.env.TWITCH_CLIENTID,
        Authorization: `Bearer ${oauthParam || oauthToken}`,
        'Content-Type': 'application/json'
      }
    })
    .then(res => {
      logger.info(`Successfully got all ${String(res.data?.total)} Subscriptions`)
      return res.data
    })
    .catch(err => {
      logger.info('Failed Getting Subscriptions:', err)
    })
}

async function subscribeAll () {
  try {
    const url = await getURL()
    oauthToken = await oauth()

    // Clean up old subscriptions to prevent accumulation
    const existingSubs = await getSubscriptions(oauthToken)
    if (existingSubs && existingSubs.data && existingSubs.data.length > 0) {
      logger.info(`Cleaning up ${existingSubs.data.length} old Twitch subscriptions...`)
      for (const sub of existingSubs.data) {
        await deleteSubscription(sub.id)
      }
    }

    // Load unique streamers from config
    const configData = fs.readFileSync(configPath, 'utf8')
    const config = JSON.parse(configData)
    const uniqueStreamers = new Set()

    config.groups.forEach(group => {
      group.streamers.forEach(id => uniqueStreamers.add(id))
    })

    logger.info(`Subscribing to ${uniqueStreamers.size} unique Twitch streamers...`)
    for (const id of uniqueStreamers) {
      await twitchSubscribe(id, url)
    }
  } catch (err) {
    logger.error('Error in subscribeAll:', err)
  }
}

async function subscribeStreamer (streamerId) {
  try {
    const url = await getURL()
    if (!oauthToken) {
      oauthToken = await oauth()
    }
    return await twitchSubscribe(streamerId, url)
  } catch (err) {
    logger.error(`Error subscribing streamer ${streamerId}:`, err)
  }
}

async function unsubscribeStreamer (streamerId) {
  try {
    if (!oauthToken) {
      oauthToken = await oauth()
    }
    const existingSubs = await getSubscriptions(oauthToken)
    if (existingSubs && existingSubs.data) {
      const match = existingSubs.data.find(s => s.condition?.broadcaster_user_id === streamerId)
      if (match) {
        await deleteSubscription(match.id)
        logger.info(`Unsubscribed streamer ${streamerId} (sub: ${match.id})`)
      }
    }
  } catch (err) {
    logger.error(`Error unsubscribing streamer ${streamerId}:`, err)
  }
}

async function getGameInfo (id) {
  try {
    const res = await axios.get(`https://api.twitch.tv/helix/games?id=${id}`, {
      headers: {
        'Client-ID': process.env.TWITCH_CLIENTID,
        Authorization: `Bearer ${oauthToken}`
      }
    })
    if (res && res.data && res.data.data && res.data.data.length) {
      const response = res.data.data[0]
      logger.info(`Looked up data for: ${response.name}`)
      return { game_name: response.name, game_image: response.box_art_url }
    }
    logger.info("Response wasn't right, or there was no game:\n ", res.data)
  } catch (err) {
    logger.info("Couldn't get game info: " + err)
  }
}

async function getChannelInfo (id) {
  try {
    const res = await axios.get(`https://api.twitch.tv/helix/channels?broadcaster_id=${id}`, {
      headers: {
        'Client-ID': process.env.TWITCH_CLIENTID,
        Authorization: `Bearer ${oauthToken}`
      }
    })
    if (res && res.data && res.data.data && res.data.data.length) {
      return res.data.data[0]
    }
    logger.info("Response wasn't right, or there was no channel:\n ", res.data)
  } catch (err) {
    logger.info("Couldn't get channel info: " + err)
  }
}

function setupServer (coreOrBot, database) {
  const bot = coreOrBot?.client || coreOrBot?.getClient?.('discord')?.client || coreOrBot
  const db = database || coreOrBot?.database
  subscribeAll()

  // Serve Static Web UI Assets from public/
  const publicDir = path.join(__dirname, '../public')
  const webArtifactsDir = path.join(__dirname, '../data/web_artifacts')
  if (typeof express.static === 'function') {
    server.use(express.static(publicDir))
    server.use('/chat', express.static(publicDir))
    server.use('/home', express.static(publicDir))
  }

  // Localhost-only internal runtime status endpoint (used by scripts/safe-restart.js to wait for idle)
  server.get('/api/internal/status', (req, res) => {
    const remote = req.socket?.remoteAddress || req.ip || ''
    const isDirectLoopback = (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') &&
      !req.headers['x-forwarded-for'] && !req.headers['x-real-ip']
    if (!isDirectLoopback) {
      return res.status(403).json({ error: 'Forbidden' })
    }
    const { hasAnyChannelInFlight, getInFlightChannels, getInFlightCount } = require('../util/inFlightChannels')
    return res.status(200).json({
      ok: true,
      busy: hasAnyChannelInFlight(),
      inFlightCount: getInFlightCount(),
      inFlightChannels: getInFlightChannels(),
      uptimeSeconds: Math.round(process.uptime())
    })
  })

  // Live Bot & Homelab Status Endpoint (GET /api/chat/status) — reads shared util/nodeHealth monitor
  server.get('/api/chat/status', async (req, res) => {
    const session = authManager.resolveSession(req)
    const { hasAnyChannelInFlight, getInFlightCount } = require('../util/inFlightChannels')
    const bgRegistry = require('../util/backgroundTaskRegistry')
    const nodeHealth = require('../util/nodeHealth')
    const { hasKokoro } = require('../util/tts')

    const nodes = await nodeHealth.getSnapshot()

    const activeTasks = bgRegistry.getActiveTasks()
    const recentTasks = session ? bgRegistry.getRecentTasks(5) : []
    const inFlightCount = getInFlightCount()
    const busy = hasAnyChannelInFlight() || activeTasks.length > 0
    const anyMainGpuUp = nodes.some(n => (n.id === 'primary' || n.id === 'secondary') && n.online)
    const state = busy ? 'working' : (anyMainGpuUp ? 'online' : 'degraded')

    let scheduledTasks = []
    if (session) {
      try {
        const tasksFile = path.join(__dirname, '../data/agent_tasks.json')
        if (fs.existsSync(tasksFile)) {
          const parsed = JSON.parse(fs.readFileSync(tasksFile, 'utf8'))
          if (Array.isArray(parsed)) {
            scheduledTasks = parsed
              .filter(t => t && (session.isOwner || t.userId === session.userId))
              .sort((a, b) => (a.scheduledAt || 0) - (b.scheduledAt || 0))
              .slice(0, 6)
              .map(t => ({
                id: t.id,
                description: String(t.description || t.action || 'Scheduled task').slice(0, 90),
                action: t.action,
                repeat: t.repeat || null,
                scheduledAt: t.scheduledAt || null
              }))
          }
        }
      } catch (_) {}
    }

    const discordAdapter = coreOrBot?.getClient?.('discord') || (coreOrBot?.id === 'discord' ? coreOrBot : null)
    const discordOnline = Boolean(discordAdapter?.client?.isReady?.())

    return res.status(200).json({
      ok: true,
      state,
      busy,
      inFlightCount,
      uptimeSeconds: Math.round(process.uptime()),
      discordOnline,
      nodes,
      voice: {
        tts: hasKokoro() ? `Kokoro-82M (${process.env.KOKORO_VOICE || 'bm_george'})` : 'Piper',
        stt: fs.existsSync(path.join(__dirname, '../tts_engine/ggml-large-v3-turbo-q5_0.bin')) ? 'Whisper Large-v3-Turbo' : 'Whisper Base'
      },
      activeTasks: session ? activeTasks : activeTasks.map(t => ({ id: t.id, type: t.type, status: t.status, startedAt: t.startedAt })),
      recentTasks,
      scheduledTasks
    })
  })

  // On-demand GPU model pre-warm endpoint (POST /api/chat/warmup)
  server.post('/api/chat/warmup', async (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required to warm up models.' })
    const nodeId = String(req.body?.nodeId || 'primary').trim()
    const nodeHealth = require('../util/nodeHealth')
    const result = await nodeHealth.warmNode(nodeId)
    return res.status(result.ok ? 200 : 502).json(result)
  })

  // Owner-only Smart Home Dashboard API (proxied under /api/chat/home/*)
  const HOME_DASHBOARD_DOMAINS = new Set(['climate', 'light', 'switch', 'scene', 'fan', 'vacuum', 'media_player', 'cover', 'lock', 'camera'])
  let homeAreaCache = { fetchedAt: 0, map: {}, hidden: new Set() }

  async function getHomeMeta (axios, baseUrl, token) {
    const now = Date.now()
    if (now - homeAreaCache.fetchedAt < 5 * 60 * 1000 && Object.keys(homeAreaCache.map).length > 0) {
      return homeAreaCache
    }
    const map = { ...homeAreaCache.map }
    const hidden = new Set()
    try {
      const tpl = '{% set ns = namespace(items=[]) %}{% for s in states %}{% set a = area_name(s.entity_id) %}{% if a %}{% set ns.items = ns.items + [(s.entity_id ~ "|" ~ a)] %}{% endif %}{% endfor %}{{ ns.items | join("\n") }}'
      const [tplRes, regList] = await Promise.all([
        axios.post(
          `${baseUrl}/api/template`,
          { template: tpl },
          { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, timeout: 4000 }
        ).catch(() => null),
        haWsCall(baseUrl, token, () => ({ type: 'config/entity_registry/list' }), { timeoutMs: 4000 }).catch(() => null)
      ])
      if (tplRes?.data) {
        for (const k of Object.keys(map)) delete map[k]
        for (const line of String(tplRes.data).split('\n')) {
          const idx = line.indexOf('|')
          if (idx > 0) map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
        }
      }
      if (Array.isArray(regList)) {
        for (const entry of regList) {
          if (entry && entry.entity_id && (entry.hidden_by || entry.disabled_by)) {
            hidden.add(entry.entity_id)
          }
        }
      }
      homeAreaCache = { fetchedAt: now, map, hidden }
      return homeAreaCache
    } catch (_) {
      return homeAreaCache
    }
  }

  server.get(['/api/chat/home/states', '/api/home/states'], async (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })

    const baseUrl = (process.env.HOME_ASSISTANT_URL || '').trim().replace(/\/+$/, '')
    const token = (process.env.HOME_ASSISTANT_TOKEN || '').trim()
    if (!baseUrl || !token) {
      return res.status(503).json({ error: 'Home Assistant is not configured.' })
    }

    try {
      const axios = require('axios')
      const [haRes, meta] = await Promise.all([
        axios.get(`${baseUrl}/api/states`, {
          headers: { Authorization: `Bearer ${token}` },
          timeout: 6000
        }),
        getHomeMeta(axios, baseUrl, token)
      ])
      const areaMap = meta.map || {}
      const hiddenSet = meta.hidden || new Set()
      const rawStates = Array.isArray(haRes.data) ? haRes.data : []
      // Map event.<slug>_motion -> ISO timestamp for camera Last Motion badges
      const motionByCamSlug = {}
      for (const s of rawStates) {
        const eid = String(s.entity_id || '')
        if (eid.startsWith('event.') && eid.endsWith('_motion')) {
          const slug = eid.slice(6, -7)
          if (s.state && s.state !== 'unknown' && s.state !== 'unavailable') {
            motionByCamSlug[slug] = String(s.state)
          }
        }
      }
      const entities = rawStates
        .filter(s => {
          const eid = String(s.entity_id || '')
          if (hiddenSet.has(eid)) return false
          return HOME_DASHBOARD_DOMAINS.has(eid.split('.')[0])
        })
        .map(s => {
          const eid = String(s.entity_id || '')
          const domain = eid.split('.')[0]
          const a = s.attributes || {}
          const colorModes = Array.isArray(a.supported_color_modes) ? a.supported_color_modes : []
          const supportsBrightness = domain === 'light' && colorModes.some(m => m && m !== 'onoff' && m !== 'unknown')
          const supportsColorTemp = domain === 'light' && colorModes.includes('color_temp')
          const supportsColor = domain === 'light' && colorModes.some(m => ['rgb', 'rgbw', 'rgbww', 'hs', 'xy'].includes(m))
          const camSlug = domain === 'camera' ? eid.slice(7) : null
          const cleanName = String(a.friendly_name || eid)
            .replace(/\b(.{3,}?)\s+\1\b/gi, '$1')
            .replace(/\s+/g, ' ')
            .trim()
          return {
            entity_id: eid,
            domain,
            area: areaMap[eid] || null,
            name: cleanName,
            state: String(s.state || 'unknown'),
            brightness_pct: typeof a.brightness === 'number' ? Math.round((a.brightness / 255) * 100) : null,
            supports_brightness: supportsBrightness,
            supports_color_temp: supportsColorTemp,
            supports_color: supportsColor,
            color_temp_kelvin: typeof a.color_temp_kelvin === 'number' ? a.color_temp_kelvin : null,
            min_kelvin: typeof a.min_color_temp_kelvin === 'number' ? a.min_color_temp_kelvin : 2000,
            max_kelvin: typeof a.max_color_temp_kelvin === 'number' ? a.max_color_temp_kelvin : 6500,
            rgb_color: Array.isArray(a.rgb_color) ? a.rgb_color : null,
            current_temp: a.current_temperature ?? null,
            target_temp: a.temperature ?? null,
            hvac_action: a.hvac_action ?? null,
            hvac_modes: Array.isArray(a.hvac_modes) ? a.hvac_modes : null,
            media_title: a.media_title ?? null,
            media_artist: a.media_artist ?? null,
            app_name: a.app_name ?? null,
            source: a.source ?? null,
            source_list: Array.isArray(a.source_list) ? a.source_list : null,
            is_volume_muted: typeof a.is_volume_muted === 'boolean' ? a.is_volume_muted : null,
            volume_pct: typeof a.volume_level === 'number' ? Math.round(a.volume_level * 100) : null,
            percentage: typeof a.percentage === 'number' ? a.percentage : null,
            percentage_step: typeof a.percentage_step === 'number' ? a.percentage_step : null,
            battery_pct: typeof a.battery_level === 'number' ? a.battery_level : null,
            last_motion: camSlug ? (motionByCamSlug[camSlug] || null) : null
          }
        })
        .sort((a, b) => a.name.localeCompare(b.name))

      res.setHeader('Cache-Control', 'no-store')
      return res.status(200).json({ ok: true, entities })
    } catch (err) {
      logger.warn(`Home Dashboard GET /states failed: ${err.message}`)
      return res.status(502).json({ error: 'Failed to reach Home Assistant.' })
    }
  })

  server.post(['/api/chat/home/service', '/api/home/service'], async (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })

    const baseUrl = (process.env.HOME_ASSISTANT_URL || '').trim().replace(/\/+$/, '')
    const token = (process.env.HOME_ASSISTANT_TOKEN || '').trim()
    if (!baseUrl || !token) {
      return res.status(503).json({ error: 'Home Assistant is not configured.' })
    }

    const domain = String(req.body?.domain || '').trim().toLowerCase()
    const service = String(req.body?.service || '').trim().toLowerCase()
    const entityId = req.body?.entity_id ? String(req.body.entity_id).trim() : ''
    const serviceData = (req.body?.service_data && typeof req.body.service_data === 'object') ? { ...req.body.service_data } : {}

    if (!domain || !service || !/^[a-z0-9_]+$/.test(domain) || !/^[a-z0-9_]+$/.test(service)) {
      return res.status(400).json({ error: 'Valid domain and service are required.' })
    }
    if (entityId && !serviceData.entity_id) serviceData.entity_id = entityId

    try {
      const axios = require('axios')
      const haRes = await axios.post(
        `${baseUrl}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`,
        serviceData,
        {
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          timeout: 6000
        }
      )
      const updated = Array.isArray(haRes.data)
        ? haRes.data.map(s => ({ entity_id: s.entity_id, state: s.state }))
        : []
      return res.status(200).json({ ok: true, updated })
    } catch (err) {
      logger.warn(`Home Dashboard POST /service (${domain}.${service}) failed: ${err.message}`)
      return res.status(502).json({ error: err.response?.data?.message || err.message })
    }
  })

  const activeCameraStreams = new Map() // streamId -> { ws, timer, ttlMs }
  const CAMERA_STREAM_TTL_MS = 45 * 1000

  function closeCameraStream (streamId) {
    const entry = activeCameraStreams.get(streamId)
    if (!entry) return
    activeCameraStreams.delete(streamId)
    if (entry.timer) clearTimeout(entry.timer)
    try { entry.ws.close() } catch (_) {}
  }

  function touchCameraStream (streamId) {
    const entry = activeCameraStreams.get(streamId)
    if (!entry) return false
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => closeCameraStream(streamId), CAMERA_STREAM_TTL_MS)
    if (entry.timer.unref) entry.timer.unref()
    return true
  }

  // Helper to run a single authenticated WebSocket command against Home Assistant
  function haWsCall (baseUrl, token, buildCmd, { waitForAnswer = false, keepAliveMs = 0, timeoutMs = 12000 } = {}) {
    const WebSocket = require('ws')
    const wsUrl = baseUrl.replace(/^http/i, 'ws') + '/api/websocket'
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl)
      let settled = false
      let answer = null
      const candidates = []
      let answerTimer = null

      const done = (err, val) => {
        if (settled) return
        settled = true
        if (answerTimer) clearTimeout(answerTimer)
        clearTimeout(overallTimer)
        if (err || !keepAliveMs) {
          try { ws.close() } catch (_) {}
        }
        if (err) reject(err)
        else resolve(val)
      }

      const overallTimer = setTimeout(() => {
        if (waitForAnswer && answer) {
          const streamId = keepAliveMs ? crypto.randomBytes(12).toString('hex') : null
          if (streamId) {
            const timer = setTimeout(() => closeCameraStream(streamId), keepAliveMs)
            if (timer.unref) timer.unref()
            activeCameraStreams.set(streamId, { ws, timer })
            ws.once('close', () => closeCameraStream(streamId))
          }
          return done(null, { streamId, answer, candidates })
        }
        done(new Error('Home Assistant WebSocket timed out'))
      }, timeoutMs)

      ws.on('error', (err) => done(err))
      ws.on('message', (raw) => {
        let msg
        try { msg = JSON.parse(raw.toString()) } catch (_) { return }
        if (msg.type === 'auth_required') {
          ws.send(JSON.stringify({ type: 'auth', access_token: token }))
        } else if (msg.type === 'auth_invalid') {
          done(new Error('Home Assistant WebSocket auth invalid'))
        } else if (msg.type === 'auth_ok') {
          ws.send(JSON.stringify({ id: 1, ...buildCmd() }))
        } else if (msg.id === 1 && msg.type === 'result') {
          if (!msg.success) {
            return done(new Error(msg.error?.message || 'Home Assistant WebSocket command failed'))
          }
          if (!waitForAnswer) {
            return done(null, msg.result)
          }
        } else if (msg.id === 1 && msg.type === 'event' && waitForAnswer) {
          const ev = msg.event || {}
          if (ev.type === 'answer' && ev.answer) {
            answer = ev.answer
            // Give ICE candidates ~600ms to trickle in before returning, while keeping WS open for Nest subscription
            answerTimer = setTimeout(() => {
              const streamId = keepAliveMs ? crypto.randomBytes(12).toString('hex') : null
              if (streamId) {
                const timer = setTimeout(() => closeCameraStream(streamId), keepAliveMs)
                if (timer.unref) timer.unref()
                activeCameraStreams.set(streamId, { ws, timer })
                ws.once('close', () => closeCameraStream(streamId))
              }
              done(null, { streamId, answer, candidates })
            }, 600)
          } else if (ev.type === 'candidate' && ev.candidate) {
            candidates.push(ev.candidate)
          } else if (ev.type === 'error') {
            done(new Error(ev.message || 'WebRTC offer error'))
          }
        }
      })
    })
  }

  server.get(['/api/chat/home/camera/config/:entityId', '/api/home/camera/config/:entityId'], async (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })

    const baseUrl = (process.env.HOME_ASSISTANT_URL || '').trim().replace(/\/+$/, '')
    const token = (process.env.HOME_ASSISTANT_TOKEN || '').trim()
    const entityId = String(req.params.entityId || '').trim()
    if (!baseUrl || !token) return res.status(503).json({ error: 'Home Assistant is not configured.' })
    if (!/^camera\.[a-z0-9_]+$/i.test(entityId)) return res.status(400).json({ error: 'Invalid camera entity_id.' })

    try {
      const result = await haWsCall(baseUrl, token, () => ({
        type: 'camera/webrtc/get_client_config',
        entity_id: entityId
      }), { timeoutMs: 6000 })
      return res.status(200).json({ ok: true, config: result || {} })
    } catch (err) {
      logger.warn(`Home Camera config (${entityId}) failed: ${err.message}`)
      return res.status(502).json({ error: err.message })
    }
  })

  server.post(['/api/chat/home/camera/offer', '/api/home/camera/offer'], async (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })

    const baseUrl = (process.env.HOME_ASSISTANT_URL || '').trim().replace(/\/+$/, '')
    const token = (process.env.HOME_ASSISTANT_TOKEN || '').trim()
    const entityId = String(req.body?.entity_id || '').trim()
    const rawOffer = String(req.body?.offer || '')
    const offer = rawOffer.trim() ? rawOffer.replace(/\r?\n/g, '\r\n').replace(/(\r\n)*$/, '\r\n') : ''
    if (!baseUrl || !token) return res.status(503).json({ error: 'Home Assistant is not configured.' })
    if (!/^camera\.[a-z0-9_]+$/i.test(entityId) || !offer) {
      return res.status(400).json({ error: 'Valid camera entity_id and SDP offer are required.' })
    }

    try {
      const result = await haWsCall(baseUrl, token, () => ({
        type: 'camera/webrtc/offer',
        entity_id: entityId,
        offer
      }), { waitForAnswer: true, keepAliveMs: CAMERA_STREAM_TTL_MS, timeoutMs: 12000 })
      return res.status(200).json({ ok: true, streamId: result.streamId, answer: result.answer, candidates: result.candidates })
    } catch (err) {
      logger.warn(`Home Camera WebRTC offer (${entityId}) failed: ${err.message}`)
      return res.status(502).json({ error: err.message })
    }
  })

  server.post(['/api/chat/home/camera/keepalive', '/api/home/camera/keepalive'], (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })
    const streamId = String(req.body?.streamId || req.query?.streamId || '').trim()
    const alive = streamId ? touchCameraStream(streamId) : false
    return res.status(200).json({ ok: alive })
  })

  server.post(['/api/chat/home/camera/stop', '/api/home/camera/stop'], (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })
    const streamId = String(req.body?.streamId || req.query?.streamId || '').trim()
    if (streamId) closeCameraStream(streamId)
    return res.status(200).json({ ok: true })
  })

  // Serve generated Web Chat artifacts (charts, screenshots, CSVs from run_code / browse_page / send_file)
  server.get(['/api/chat/artifacts/:filename', '/api/artifacts/:filename'], (req, res) => {
    const rawName = String(req.params.filename || '')
    const safeName = path.basename(rawName)
    if (!safeName || safeName !== rawName || safeName.startsWith('.')) {
      return res.status(400).json({ error: 'Invalid artifact filename' })
    }
    const fullPath = path.join(webArtifactsDir, safeName)
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Artifact not found' })
    }
    res.setHeader('Cache-Control', 'public, max-age=86400')
    return res.sendFile(fullPath)
  })

  // Local Neural TTS Endpoint (POST /api/chat/tts) using Kokoro-82M (with Piper fallback)
  server.post('/api/chat/tts', async (req, res) => {
    const rawText = String(req.body?.text || '').trim()
    if (!rawText) {
      return res.status(400).json({ error: 'Missing "text" field' })
    }

    // Strip markdown, code blocks, links, images, and emojis for clean spoken audio
    const cleanText = rawText
      .replace(/```[\s\S]*?```/g, ' code block omitted. ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[*_~`#>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1500)

    if (!cleanText) {
      return res.status(400).json({ error: 'No speakable text after sanitization' })
    }

    const os = require('os')
    const { synthesizeToWav } = require('../util/tts')
    const tmpWav = path.join(os.tmpdir(), `skynet-tts-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.wav`)

    try {
      const voice = typeof req.body?.voice === 'string' ? req.body.voice.trim() : undefined
      await synthesizeToWav(cleanText, tmpWav, { voice })
      const audioBuf = fs.readFileSync(tmpWav)
      res.setHeader('Content-Type', 'audio/wav')
      res.setHeader('Cache-Control', 'no-store')
      return res.status(200).send(audioBuf)
    } catch (err) {
      logger.warn(`Server TTS failed: ${err.message}`)
      return res.status(503).json({ error: 'TTS synthesis failed' })
    } finally {
      try { if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav) } catch (_) {}
    }
  })

  // Local Whisper STT Endpoint (POST /api/chat/stt) — browser-agnostic, zero Google cloud dependency
  server.post('/api/chat/stt', async (req, res) => {
    const rawAudio = String(req.body?.audio || '').trim()
    if (!rawAudio) {
      return res.status(400).json({ success: false, error: 'Missing "audio" field' })
    }

    const whisperBin = fs.existsSync('/opt/homebrew/bin/whisper-cli')
      ? '/opt/homebrew/bin/whisper-cli'
      : 'whisper-cli'
    const ffmpegBin = fs.existsSync('/opt/homebrew/bin/ffmpeg')
      ? '/opt/homebrew/bin/ffmpeg'
      : 'ffmpeg'
    const preferredModel = path.join(__dirname, '../tts_engine', process.env.WHISPER_MODEL || 'ggml-large-v3-turbo-q5_0.bin')
    const fallbackModel = path.join(__dirname, '../tts_engine', 'ggml-base.en.bin')
    const modelPath = fs.existsSync(preferredModel) ? preferredModel : fallbackModel

    if (!fs.existsSync(modelPath)) {
      return res.status(503).json({ success: false, error: 'Local Whisper model not installed' })
    }

    const os = require('os')
    const { execFile } = require('child_process')
    const { promisify } = require('util')
    const execFileAsync = promisify(execFile)

    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    const match = rawAudio.match(/^data:audio\/([a-z0-9+.-]+)(?:;[^,]*)?,(.*)$/i)
    const ext = match ? match[1].replace(/[^a-z0-9]/gi, '').slice(0, 8) : 'webm'
    const b64 = match ? match[2] : rawAudio
    const tmpIn = path.join(os.tmpdir(), `skynet-stt-in-${id}.${ext || 'webm'}`)
    const tmpWav = path.join(os.tmpdir(), `skynet-stt-${id}.wav`)

    try {
      const buf = Buffer.from(b64, 'base64')
      if (!buf.length || buf.length > 12 * 1024 * 1024) {
        return res.status(400).json({ success: false, error: 'Invalid or oversized audio payload' })
      }
      fs.writeFileSync(tmpIn, buf)

      await execFileAsync(ffmpegBin, ['-y', '-i', tmpIn, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', tmpWav], {
        timeout: 15000
      })

      const { stdout } = await execFileAsync(whisperBin, ['-m', modelPath, '-f', tmpWav, '--no-timestamps', '-l', 'en'], {
        timeout: 30000,
        maxBuffer: 2 * 1024 * 1024
      })

      const text = String(stdout || '')
        .replace(/\[(?:BLANK_AUDIO|MUSIC|NOISE|SILENCE|INAUDIBLE)\]/gi, '')
        .replace(/\s+/g, ' ')
        .trim()

      return res.status(200).json({ success: true, text })
    } catch (err) {
      logger.warn(`Server STT failed: ${err.message}`)
      return res.status(500).json({ success: false, error: 'Speech transcription failed' })
    } finally {
      try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn) } catch (_) {}
      try { if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav) } catch (_) {}
    }
  })

  // Web Chat & Smart Home Interface Routes
  server.get(['/', '/chat', '/chat/', '/home', '/home/'], (req, res, next) => {
    // If Twitch sends challenge on root /, delegate to Twitch challenge handler
    if (req.query && (req.query['hub.challenge'] || req.query.challenge)) {
      return next()
    }
    res.sendFile(path.join(publicDir, 'index.html'))
  })

  const authManager = require('./auth/AuthManager')

  // Auth: List configured OAuth providers (GET /api/chat/auth/providers & GET /api/auth/providers)
  server.get(['/api/chat/auth/providers', '/api/auth/providers'], (req, res) => {
    const providers = authManager.listConfiguredProviders()
    res.status(200).json({ success: true, providers })
  })

  // Auth: Current Session State (GET /api/chat/auth/me & GET /api/auth/me)
  server.get(['/api/chat/auth/me', '/api/auth/me'], (req, res) => {
    const session = authManager.resolveSession(req)
    if (session) {
      res.status(200).json({
        authenticated: true,
        user: {
          id: session.userId,
          profileId: session.profileId,
          username: session.username,
          displayName: session.displayName,
          avatar: session.avatar,
          isOwner: session.isOwner
        }
      })
    } else {
      res.status(200).json({ authenticated: false, user: null })
    }
  })

  // Auth: Logout (POST /api/chat/auth/logout & POST /api/auth/logout)
  server.post(['/api/chat/auth/logout', '/api/auth/logout'], (req, res) => {
    res.setHeader('Set-Cookie', 'skynet_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0')
    res.status(200).json({ success: true, message: 'Logged out successfully.' })
  })

  // Auth: Initiate OAuth Login (GET /api/chat/auth/:provider/login & GET /api/auth/:provider/login)
  server.get(['/api/chat/auth/:provider/login', '/api/auth/:provider/login'], (req, res) => {
    const providerName = req.params.provider
    const provider = authManager.getProvider(providerName)

    if (!provider || !provider.isConfigured()) {
      return res.status(400).send(`OAuth provider "${providerName}" is not configured or enabled.`)
    }

    // Determine public callback URL based on host (using /api/chat/auth/:provider/callback for lighttpd proxy compatibility)
    const host = req.get('host') || 'localhost:3000'
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http'
    const redirectUri = `${proto}://${host}/api/chat/auth/${providerName}/callback`

    const state = Math.random().toString(36).substring(2) + Date.now().toString(36)
    const authUrl = provider.getAuthorizationUrl(state, redirectUri)
    res.redirect(authUrl)
  })

  // Auth: OAuth Callback (GET /api/chat/auth/:provider/callback & GET /api/auth/:provider/callback)
  server.get(['/api/chat/auth/:provider/callback', '/api/auth/:provider/callback'], async (req, res) => {
    const providerName = req.params.provider
    const { code } = req.query

    if (!code) {
      return res.status(400).send('Missing authorization code from OAuth provider.')
    }

    const provider = authManager.getProvider(providerName)
    if (!provider) {
      return res.status(400).send(`Unknown OAuth provider "${providerName}".`)
    }

    try {
      const host = req.get('host') || 'localhost:3000'
      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http'
      const redirectUri = `${proto}://${host}/api/chat/auth/${providerName}/callback`

      const profile = await provider.handleCallback(code, redirectUri)
      const user = authManager.upsertUser(profile)
      const token = authManager.createSessionToken(user)

      // Set session cookie (30 days) and redirect to root /
      res.setHeader('Set-Cookie', `skynet_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`)
      res.redirect('/')
    } catch (err) {
      logger.error(`OAuth Callback Error for "${providerName}": ${err.message}`)
      res.status(500).send(`Authentication failed: ${err.message}`)
    }
  })

  // Discord DM One-Tap Login (User-Agnostic Passwordless Approval via Discord Bot DM)
  const pendingDmLogins = new Map()
  const dmLoginRateByKey = new Map()

  const isRateLimited = (key, maxCount, windowMs) => {
    const now = Date.now()
    const list = (dmLoginRateByKey.get(key) || []).filter(ts => now - ts <= windowMs)
    if (list.length >= maxCount) {
      dmLoginRateByKey.set(key, list)
      return true
    }
    list.push(now)
    dmLoginRateByKey.set(key, list)
    return false
  }

  const resolveDiscordUserByHandle = async (discordClient, rawHandle) => {
    const clean = String(rawHandle || '').trim().replace(/^@+/, '')
    if (!clean || clean.length < 2 || clean.length > 64) return null
    const lower = clean.toLowerCase()

    // 1. Direct Discord snowflake ID
    if (/^\d{17,20}$/.test(clean)) {
      const byId = await discordClient.users.fetch(clean).catch(() => null)
      if (byId && !byId.bot) return byId
    }

    // 2. Check cached users
    if (discordClient.users?.cache) {
      const cached = discordClient.users.cache.find(u =>
        !u.bot && (
          u.username?.toLowerCase() === lower ||
          u.globalName?.toLowerCase() === lower
        )
      )
      if (cached) return cached
    }

    // 3. Search across all shared guilds via member query
    if (discordClient.guilds?.cache) {
      for (const guild of discordClient.guilds.cache.values()) {
        try {
          const members = await guild.members.fetch({ query: clean, limit: 10 })
          const match = members.find(m =>
            !m.user?.bot && (
              m.user?.username?.toLowerCase() === lower ||
              m.user?.globalName?.toLowerCase() === lower ||
              m.nickname?.toLowerCase() === lower
            )
          )
          if (match?.user) return match.user
        } catch (_) {}
      }
    }

    return null
  }

  const parseDeviceSummary = (ua = '') => {
    const s = String(ua || '')
    const os = /iPhone/i.test(s)
      ? 'iPhone'
      : /iPad/i.test(s)
        ? 'iPad'
        : /Android/i.test(s)
          ? 'Android'
          : /Macintosh|Mac OS X/i.test(s)
            ? 'macOS'
            : /Windows/i.test(s)
              ? 'Windows'
              : /Linux/i.test(s)
                ? 'Linux'
                : 'Unknown Device'
    const browser = /Edg\//i.test(s)
      ? 'Edge'
      : /Chrome\//i.test(s) && !/Edg\//i.test(s)
        ? 'Chrome'
        : /Firefox\//i.test(s)
          ? 'Firefox'
          : /Safari\//i.test(s) && !/Chrome\//i.test(s)
            ? 'Safari'
            : 'Browser'
    return `${os} · ${browser}`
  }

  server.post('/api/chat/auth/discord-dm/request', async (req, res) => {
    const rawUsername = String(req.body?.username || '').trim()
    if (!rawUsername) {
      return res.status(400).json({ success: false, error: 'Enter your Discord username.' })
    }

    const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown'
    if (isRateLimited(`ip:${clientIp}`, 6, 5 * 60 * 1000)) {
      return res.status(429).json({ success: false, error: 'Too many login requests. Please wait a few minutes.' })
    }

    const discordAdapter = coreOrBot?.getClient?.('discord') || (coreOrBot?.id === 'discord' ? coreOrBot : null)
    const discordClient = discordAdapter?.client || (bot?.users ? bot : null)
    if (!discordClient?.users) {
      return res.status(503).json({ success: false, error: 'Discord bot is not connected.' })
    }

    try {
      const targetUser = await resolveDiscordUserByHandle(discordClient, rawUsername)
      if (!targetUser) {
        return res.status(404).json({ success: false, error: 'Discord user not found in any shared server. Use standard Discord OAuth instead.' })
      }

      if (isRateLimited(`user:${targetUser.id}`, 3, 5 * 60 * 1000)) {
        return res.status(429).json({ success: false, error: 'Too many DM login requests for this user. Wait a few minutes.' })
      }

      const dmChannel = targetUser.dmChannel || await targetUser.createDM()
      const now = Date.now()
      const challengeId = crypto.randomBytes(24).toString('hex')
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
      let code = ''
      for (let i = 0; i < 4; i++) {
        code += alphabet[crypto.randomInt(alphabet.length)]
      }
      const deviceInfo = parseDeviceSummary(req.headers['user-agent'])
      const expiresAt = now + 120000

      const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } = require('discord.js')
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`dm_login_approve:${challengeId}`)
          .setLabel(`Approve (${code})`)
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`dm_login_deny:${challengeId}`)
          .setLabel('Deny')
          .setStyle(ButtonStyle.Danger)
      )

      const dmMessage = await dmChannel.send({
        content: `🔐 **Skynet Web Login Request**\nDevice: **${deviceInfo}**\nCode: **\`${code}\`**\n\nTap **Approve** if this is you (expires in 2 min).`,
        components: [row]
      })

      const entry = {
        code,
        status: 'pending',
        deviceInfo,
        expiresAt,
        targetUser: {
          id: targetUser.id,
          username: targetUser.username,
          displayName: targetUser.globalName || targetUser.username,
          avatar: targetUser.displayAvatarURL ? targetUser.displayAvatarURL({ extension: 'png', size: 128 }) : null
        }
      }
      pendingDmLogins.set(challengeId, entry)

      const collector = dmMessage.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: 120000
      })

      collector.on('collect', async (btnInteraction) => {
        if (btnInteraction.user?.id !== targetUser.id) {
          await btnInteraction.reply({ content: 'Unauthorized.', ephemeral: true }).catch(() => {})
          return
        }
        const approved = btnInteraction.customId === `dm_login_approve:${challengeId}`
        entry.status = approved ? 'approved' : 'denied'
        await btnInteraction.update({
          content: approved
            ? `✅ **Skynet Web Login Approved** (${deviceInfo} · Code \`${code}\`)`
            : `❌ **Skynet Web Login Denied** (${deviceInfo} · Code \`${code}\`)`,
          components: []
        }).catch(() => {})
        collector.stop('resolved')
      })

      collector.on('end', async (_collected, reason) => {
        if (reason !== 'resolved' && entry.status === 'pending') {
          entry.status = 'expired'
          await dmMessage.edit({
            content: `⌛ **Skynet Web Login Expired** (${deviceInfo} · Code \`${code}\`)`,
            components: []
          }).catch(() => {})
        }
        setTimeout(() => pendingDmLogins.delete(challengeId), 60000).unref?.()
      })

      return res.status(200).json({ success: true, challengeId, code, expiresInSeconds: 120 })
    } catch (err) {
      logger.error(`Server: Discord DM login request failed: ${err.message}`)
      return res.status(500).json({ success: false, error: 'Could not send Discord DM. Ensure DMs from server members are enabled, or use standard Discord OAuth.' })
    }
  })

  server.get('/api/chat/auth/discord-dm/status/:challengeId', (req, res) => {
    const entry = pendingDmLogins.get(String(req.params.challengeId || ''))
    if (!entry) return res.status(200).json({ status: 'expired' })
    if (entry.status === 'pending' && Date.now() > entry.expiresAt) {
      entry.status = 'expired'
    }
    return res.status(200).json({ status: entry.status })
  })

  server.post('/api/chat/auth/discord-dm/complete', (req, res) => {
    const challengeId = String(req.body?.challengeId || '')
    const entry = pendingDmLogins.get(challengeId)
    if (!entry || entry.status !== 'approved' || Date.now() > entry.expiresAt) {
      return res.status(401).json({ success: false, error: 'Login challenge is not approved or has expired.' })
    }
    // Single-use token
    pendingDmLogins.delete(challengeId)

    const user = authManager.upsertUser({
      id: entry.targetUser.id,
      provider: 'discord',
      username: entry.targetUser.username,
      displayName: entry.targetUser.displayName,
      avatar: entry.targetUser.avatar
    })
    const token = authManager.createSessionToken(user)
    res.setHeader('Set-Cookie', `skynet_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`)
    return res.status(200).json({
      success: true,
      user: {
        id: user.id,
        profileId: user.profileId,
        username: user.username,
        displayName: user.displayName,
        avatar: user.avatar,
        isOwner: Boolean(user.isOwner)
      }
    })
  })

  // MyAnimeList OAuth Routes
  server.get(['/mal/login', '/api/mal/login'], (req, res) => {
    try {
      const malClient = require('../util/malClient')
      const authUrl = malClient.getAuthUrl()
      res.redirect(authUrl)
    } catch (err) {
      res.status(500).send(`Failed to generate MAL auth URL: ${err.message}`)
    }
  })

  server.get(['/mal/callback', '/api/mal/callback'], async (req, res) => {
    const { code, error, message } = req.query
    if (error || message) {
      return res.status(400).send(`MyAnimeList OAuth error: ${error || message}`)
    }
    if (!code) {
      return res.status(400).send('Missing authorization code from MyAnimeList.')
    }

    try {
      const malClient = require('../util/malClient')
      await malClient.handleCallback(code)
      res.send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Skynet - MyAnimeList Connected</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
            .card { background: #1e293b; padding: 2.5rem; border-radius: 1rem; box-shadow: 0 10px 25px rgba(0,0,0,0.5); text-align: center; max-width: 450px; border: 1px solid #334155; }
            h1 { color: #38bdf8; margin-bottom: 0.5rem; }
            p { color: #94a3b8; line-height: 1.6; }
            .badge { display: inline-block; background: #0284c7; color: white; padding: 0.25rem 0.75rem; border-radius: 9999px; font-weight: 600; font-size: 0.875rem; margin-top: 1rem; }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>✅ MyAnimeList Connected</h1>
            <p>Skynet has successfully authenticated with your MyAnimeList account. The bot can now programmatically add, update, and manage your watchlist from Discord!</p>
            <div class="badge">You can close this tab</div>
          </div>
        </body>
        </html>
      `)
    } catch (err) {
      logger.error(`MAL Callback Error: ${err.message}`)
      res.status(500).send(`Authentication failed: ${err.message}`)
    }
  })

  // Conversation History Endpoint (GET /api/conversations/history & GET /api/chat/history)
  server.get(['/api/conversations/history', '/api/chat/history', '/api/chat/conversations/history'], async (req, res) => {
    const conversationStore = require('../core/conversationStore')
    const session = authManager.resolveSession(req)

    if (!session) {
      // Never expose owner or user chat history to unauthenticated requests (including reverse-proxied requests)
      return res.status(200).json({ success: true, profile: 'guest_session', history: [] })
    }

    const profile = session.profileId || (session.isOwner ? 'sirian' : `user_${session.userId}`)
    let discordUserId = null

    // Check if session has a Discord identity
    const fullUser = authManager.getUser(session.userId)
    const discordIdentity = fullUser?.identities?.find(i => i.provider === 'discord')
    if (discordIdentity) {
      discordUserId = discordIdentity.id
    } else if (session.isOwner) {
      discordUserId = process.env.OWNER_ID
    }

    // Sync latest messages from Discord DM if Discord client is active
    if (discordUserId && profile) {
      try {
        const discordAdapter = coreOrBot?.getClient?.('discord') || (coreOrBot?.id === 'discord' ? coreOrBot : null)
        if (discordAdapter?.client?.users) {
          const user = await discordAdapter.client.users.fetch(discordUserId).catch(() => null)
          const dm = user ? (user.dmChannel || await user.createDM().catch(() => null)) : null
          if (dm) {
            await conversationStore.syncFromDiscord(profile, dm, discordAdapter.client.user?.id, 30)
          }
        }
      } catch (err) {
        logger.warn(`Server history sync warning for profile ${profile}: ${err.message}`)
      }
    }

    const limit = parseInt(req.query.limit, 10) || 30
    const history = conversationStore.getHistory(profile, limit).map(m => (
      typeof m?.content === 'string' && m.content.includes('/api/artifacts/')
        ? { ...m, content: m.content.replace(/\/api\/artifacts\//g, '/api/chat/artifacts/') }
        : m
    ))
    res.status(200).json({ success: true, profile, history })
  })

  server.get(['/', '/twitch'], async (req, res) => {
    logger.info('Get: ' + (req.query['hub.challenge'] || req.query.challenge))
    res
      .status(200)
      .type('text/plain')
      .send(req.query['hub.challenge'] || req.query.challenge)
  })

  server.post(['/', '/twitch'], async (req, res) => {
    const messageId = req.headers['twitch-eventsub-message-id']

    // 1. Strict Webhook Deduplication (Twitch Retries)
    if (messageId) {
      if (processedMessageIds.has(messageId)) {
        logger.info(`Webhook Deduplicated: ${messageId}`)
        return res.status(200).send('Deduplicated')
      }
      processedMessageIds.add(messageId)
      // Prune cache if it gets too large
      if (processedMessageIds.size > MESSAGE_ID_CACHE_SIZE) {
        const firstValue = processedMessageIds.values().next().value
        processedMessageIds.delete(firstValue)
      }
    }

    logger.info('Post Received.')
    const { body } = req

    if (body.challenge) {
      logger.info('Challenge Token: ' + body.challenge)
      res
        .status(200)
        .type('text/plain')
        .send(body.challenge)
    } else if (
      body &&
      body.subscription &&
      body.event &&
      body.subscription.id !== streamID
    ) {
      const response = await getChannelInfo(body.event.broadcaster_user_id)
      if (!response) {
        return res.status(500).send('Failed to get channel info')
      }
      const gameInfo = await getGameInfo(response.game_id)
      const betterResponse = { ...response, ...gameInfo }
      botAnnounce(bot, betterResponse, db)
      streamID = body.subscription.id
      res.status(200).send('OK')
    } else {
      res.status(200).send('OK')
    }
  })

  const serverInstance = server.listen(port, () =>
    logger.info(`Twitch updates listening on port: ${port}!`)
  )

  if (serverInstance && typeof serverInstance.on === 'function') {
    serverInstance.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        logger.error(`Port ${port} is already in use. Web server failed to start, but bot will continue.`)
      } else {
        logger.error(`Web server error: ${err.message}`)
      }
    })
  }

  // HTTP endpoint to refresh Twitch EventSub subscriptions (updates ngrok tunnel)
  server.get('/refresh-subscriptions', async (req, res) => {
    logger.info('Manual subscription refresh requested via HTTP')
    res.status(202).send('Subscription refresh started')
    subscribeAll().catch(err => logger.error('Error during subscription refresh:', err))
  })

  // Generic Webhook Receiver for external services (e.g. POST /api/webhook/github_alerts)
  server.post('/api/webhook/:id', async (req, res) => {
    const webhookId = req.params.id
    const payload = req.body || {}
    logger.info(`Server: Received external webhook POST on /api/webhook/${webhookId}`)

    try {
      const triggerEngine = require('../util/TriggerEngine')
      const result = await triggerEngine.evaluateWebhook(webhookId, payload, bot)
      res.status(200).json({ success: true, webhookId, matchedTriggers: result?.matched || 0 })
    } catch (err) {
      logger.error(`Server: Error processing webhook /api/webhook/${webhookId}: ${err.message}`)
      res.status(500).json({ success: false, error: err.message })
    }
  })

  const pendingWebPrompts = new Map()

  server.post('/api/chat/prompt/:id', (req, res) => {
    const promptId = String(req.params.id || '').trim()
    const answer = String(req.body?.answer || '').trim()
    if (!promptId || !answer) {
      return res.status(400).json({ success: false, error: 'Missing prompt id or answer.' })
    }
    const entry = pendingWebPrompts.get(promptId)
    if (!entry) {
      return res.status(404).json({ success: false, error: 'Prompt expired or already answered.' })
    }
    entry.resolveAnswer(answer)
    return res.status(200).json({ success: true })
  })

  // Direct Web & CLI API Chat Endpoint (POST /api/chat)
  server.post('/api/chat', async (req, res) => {
    const { message = '', stream = false, attachments = [] } = req.body || {}
    const safeAttachments = Array.isArray(attachments) ? attachments.slice(0, 4) : []
    if ((!message || typeof message !== 'string' || !message.trim()) && safeAttachments.length === 0) {
      return res.status(400).json({ success: false, error: 'Missing required field "message".' })
    }

    const conversationStore = require('../core/conversationStore')
    const { getBasePrompt } = require('../util/systemPrompt')
    const AgentTurnManager = require('../util/chat/AgentTurnManager')
    const NormalizedInteraction = require('../interfaces/NormalizedInteraction')
    const ollama = require('../util/ollama')

    const botName = process.env.BOT_NAME || 'Skynet'
    const session = authManager.resolveSession(req)

    let userId = null
    let authorName = 'User'
    let isOwner = false
    let profileId = 'guest_session'
    let heartbeat = null

    if (session) {
      userId = session.userId
      authorName = session.displayName || session.username || 'User'
      isOwner = Boolean(
        session.isOwner ||
        userId === process.env.OWNER_ID ||
        session.username?.toLowerCase() === 'sirian' ||
        session.displayName?.toLowerCase() === 'sirian'
      )
      if (isOwner && !userId) userId = process.env.OWNER_ID
      profileId = session.profileId || (isOwner ? 'sirian' : `user_${userId}`)
    } else {
      // Unauthenticated requests are strictly guest sessions — never elevate to owner via IP, headers, or body params
      userId = null
      isOwner = false
      profileId = 'guest_session'
      authorName = 'Guest'
    }

    const { markChannelInFlight, clearChannelInFlight } = require('../util/inFlightChannels')
    const webInFlightId = `web_${profileId}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`
    markChannelInFlight(webInFlightId)

    let sseKeepalive = null
    try {
      // Hydrate local context
      const promptOptions = { isOwner, isDM: true, guildId: null, userId: isOwner ? process.env.OWNER_ID : userId }
      const storedHistory = session ? conversationStore.getHistory(profileId, 20) : []
      // Process any uploaded Web Chat attachments (images -> multimodal vision, text/JSON/CSV -> inline context)
      const uploadedImages = []
      const attachedTextBlocks = []
      for (const att of safeAttachments) {
        if (!att || typeof att.data !== 'string') continue
        const attName = String(att.name || 'attachment').slice(0, 80)
        const attType = String(att.type || '').toLowerCase()
        if (attType.startsWith('image/') || att.data.startsWith('data:image/')) {
          const b64 = att.data.includes(',') ? att.data.split(',')[1] : att.data
          if (b64) uploadedImages.push(b64)
        } else {
          // Decode text-based files (UTF-8 or base64 data URL)
          let decoded = ''
          try {
            if (att.data.startsWith('data:')) {
              const b64 = att.data.split(',')[1] || ''
              decoded = Buffer.from(b64, 'base64').toString('utf8')
            } else {
              decoded = att.data
            }
          } catch (_) {}
          if (decoded.trim()) {
            const snippet = decoded.length > 12000 ? decoded.slice(0, 12000) + '\n...(truncated)' : decoded
            attachedTextBlocks.push(`[Attached File: ${attName}]\n${snippet}`)
          }
        }
      }

      const trimmedMessage = (typeof message === 'string' ? message.trim() : '') || (uploadedImages.length > 0 ? 'Analyze the attached image(s).' : 'Analyze the attached file(s).')
      const userPromptText = attachedTextBlocks.length > 0
        ? `${trimmedMessage}\n\n${attachedTextBlocks.join('\n\n')}`
        : trimmedMessage

      const channelHistory = {
        messages: [
          { role: 'system', content: getBasePrompt(promptOptions) },
          ...storedHistory.map(m => {
            const isAssistant = m.role === 'assistant'
            const clean = isAssistant ? stripBotPrefix(m.content, 'Skynet').trim() : m.content
            return {
              role: m.role || 'user',
              content: isAssistant ? clean : (m.author ? `@${m.author}: ${clean}` : clean)
            }
          }),
          {
            role: 'user',
            content: `@${authorName}: ${userPromptText}`,
            ...(uploadedImages.length > 0 ? { images: uploadedImages } : {})
          }
        ]
      }

      if (stream) {
        if (typeof req.setTimeout === 'function') req.setTimeout(0)
        if (typeof res.setTimeout === 'function') res.setTimeout(0)
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache, no-transform')
        res.setHeader('Connection', 'keep-alive')
        res.setHeader('X-Accel-Buffering', 'no') // Disable proxy buffering (Nginx, Lighttpd)
        res.flushHeaders?.()
        sseKeepalive = setInterval(() => {
          try {
            if (!res.writableEnded) {
              res.write('data: {"keepalive":true}\n\n')
              if (typeof res.flush === 'function') res.flush()
            }
          } catch (_) {}
        }, 10000)
        if (sseKeepalive.unref) sseKeepalive.unref()
      }

      const { createStatusHeartbeat } = require('../util/chat/statusHeartbeat')

      const webUploadedArtifacts = []
      const webChannel = {
        id: `web_${profileId}`,
        name: `web_${profileId}`,
        send: async (payload) => {
          const files = Array.isArray(payload?.files) ? payload.files : []
          if (files.length === 0) return { id: `web_msg_${Date.now()}` }
          try {
            fs.mkdirSync(webArtifactsDir, { recursive: true })
            for (const f of files) {
              const rawBuf = Buffer.isBuffer(f?.attachment)
                ? f.attachment
                : (typeof f?.attachment === 'string' && fs.existsSync(f.attachment) ? fs.readFileSync(f.attachment) : null)
              if (!rawBuf) continue
              const origName = String(f?.name || 'artifact.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64)
              const savedName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${origName}`
              fs.writeFileSync(path.join(webArtifactsDir, savedName), rawBuf)
              const url = `/api/chat/artifacts/${encodeURIComponent(savedName)}`
              const isImage = /\.(png|jpe?g|gif|webp|svg)$/i.test(origName)
              webUploadedArtifacts.push({
                name: origName,
                url,
                markdown: isImage ? `![${origName}](${url})` : `[Download ${origName}](${url})`
              })
            }
            // Best-effort prune if directory grows past 200 artifacts
            const existing = fs.readdirSync(webArtifactsDir)
            if (existing.length > 200) {
              const sorted = existing
                .map(name => ({ name, mtime: fs.statSync(path.join(webArtifactsDir, name)).mtimeMs }))
                .sort((a, b) => a.mtime - b.mtime)
              for (const old of sorted.slice(0, existing.length - 150)) {
                try { fs.unlinkSync(path.join(webArtifactsDir, old.name)) } catch (_) {}
              }
            }
          } catch (artErr) {
            logger.warn(`Server: Failed to save web artifact: ${artErr.message}`)
          }
          return { id: `web_msg_${Date.now()}` }
        }
      }

      heartbeat = null
      const interaction = new NormalizedInteraction({
        clientId: 'web',
        user: { id: isOwner ? process.env.OWNER_ID : (userId || 'guest_user'), username: authorName },
        channel: webChannel,
        client: bot,
        isOwner,
        isDM: true,
        profileId
      })
      interaction.isOwner = isOwner
      interaction.isDM = true
      interaction.profileId = profileId

      if (stream) {
        interaction.streamToken = (token) => {
          if (heartbeat) {
            heartbeat.stop()
            heartbeat = null
          }
          res.write(`data: ${JSON.stringify({ token })}\n\n`)
          if (typeof res.flush === 'function') res.flush()
        }

        interaction.askWebPrompt = ({ id, question, options = [], defaultOption = '', defaultIndex = -1, timeoutSeconds = 60 }) => {
          return new Promise((resolve) => {
            let settled = false
            const cleanup = () => {
              pendingWebPrompts.delete(id)
              clearTimeout(timer)
            }
            const resolveAnswer = (answer) => {
              if (settled) return
              settled = true
              cleanup()
              const idx = options.findIndex(o => o.toLowerCase() === answer.toLowerCase())
              if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify({ promptResolved: { id, answer } })}\n\n`)
                if (typeof res.flush === 'function') res.flush()
              }
              resolve({
                success: true,
                answered: true,
                answer,
                via: idx >= 0 ? 'button' : 'message',
                ...(idx >= 0 ? { selectedIndex: idx } : {})
              })
            }
            const timer = setTimeout(() => {
              if (settled) return
              settled = true
              cleanup()
              if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify({ promptResolved: { id, timedOut: true, defaultOption } })}\n\n`)
                if (typeof res.flush === 'function') res.flush()
              }
              if (defaultOption) {
                resolve({
                  success: true,
                  answered: false,
                  timedOut: true,
                  defaultUsed: true,
                  answer: defaultOption,
                  via: 'default',
                  selectedIndex: defaultIndex,
                  message: `User did not respond within ${timeoutSeconds}s. Proceed automatically using the default option: "${defaultOption}". Mention briefly in your reply that you used the default.`
                })
              } else {
                resolve({
                  success: true,
                  answered: false,
                  timedOut: true,
                  defaultUsed: false,
                  message: `User did not respond within ${timeoutSeconds}s and no default was set. If this was a destructive or irreversible action, cancel safely; otherwise proceed with your best reasonable assumption or explain what is needed.`
                })
              }
            }, timeoutSeconds * 1000)
            if (timer.unref) timer.unref()

            pendingWebPrompts.set(id, { resolveAnswer })
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify({ prompt: { id, question, options, defaultOption, timeoutSeconds } })}\n\n`)
              if (typeof res.flush === 'function') res.flush()
            }
          })
        }

        interaction.showStatus = async (text) => {
          if (!heartbeat) {
            heartbeat = createStatusHeartbeat(async (payload) => {
              const statusText = typeof payload === 'string' ? payload : (payload.content || '')
              res.write(`data: ${JSON.stringify({ status: statusText })}\n\n`)
              if (typeof res.flush === 'function') res.flush()
            }, text)
            await heartbeat.start()
          } else {
            await heartbeat.updateStatus(text)
          }
        }
      }

      if (stream && typeof interaction.showStatus === 'function') {
        await interaction.showStatus(`${botName} is thinking...`).catch(() => {})
      }

      const turnManager = new AgentTurnManager({ botName, queryOllamaWithContext: ollama.queryOllamaWithContext })
      const turnResult = await turnManager.executeTurn({
        interaction,
        database: db,
        channelHistory,
        ollamaContext: {
          userId: isOwner ? process.env.OWNER_ID : userId,
          isOwner,
          guildId: null
        },
        maxSteps: 25
      })

      let finalReplyContent = turnResult?.replyContent || ''
      if (webUploadedArtifacts.length > 0) {
        const missingArtifacts = webUploadedArtifacts
          .filter(a => !finalReplyContent.includes(a.url))
          .map(a => a.markdown)
        if (missingArtifacts.length > 0) {
          finalReplyContent = finalReplyContent
            ? `${missingArtifacts.join('\n\n')}\n\n${finalReplyContent}`
            : missingArtifacts.join('\n\n')
        }
      }

      // Persist turn to conversationStore only for authenticated sessions (avoid shared guest bleed)
      if (session) {
        conversationStore.appendMessage(profileId, {
          role: 'user',
          content: message,
          author: authorName,
          source: 'web',
          timestamp: Date.now()
        })

        if (finalReplyContent) {
          conversationStore.appendMessage(profileId, {
            role: 'assistant',
            content: finalReplyContent,
            author: botName,
            source: 'local',
            timestamp: Date.now()
          })
        }
      }

      // Mirror turn to Discord DM for user context if Discord adapter is available
      if (finalReplyContent) {
        let discordTargetId = null
        if (session) {
          const fullUser = authManager.getUser(session.userId)
          const discordIdentity = fullUser?.identities?.find(i => i.provider === 'discord')
          if (discordIdentity) {
            discordTargetId = discordIdentity.id
          } else if (session.isOwner) {
            discordTargetId = process.env.OWNER_ID
          }
        } else if (isOwner) {
          discordTargetId = process.env.OWNER_ID
        }

        if (discordTargetId) {
          const discordAdapter = coreOrBot?.getClient?.('discord') ||
            (coreOrBot?.id === 'discord' ? coreOrBot : null)
          if (discordAdapter && typeof discordAdapter.mirrorWebTurnToUser === 'function') {
            discordAdapter.mirrorWebTurnToUser(discordTargetId, message, finalReplyContent, turnResult.executedTools)
              .catch(e => logger.warn(`Server: Failed to mirror web turn to Discord: ${e.message}`))
          }
        }
      }

      if (stream) {
        res.write(`data: ${JSON.stringify({ done: true, replyContent: finalReplyContent })}\n\n`)
        return res.end()
      } else {
        return res.status(200).json({
          success: true,
          profileId,
          replyContent: finalReplyContent,
          executedTools: turnResult?.executedTools || []
        })
      }
    } catch (err) {
      logger.error(`Server: Error on /api/chat: ${err.message}`)
      if (stream) {
        res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`)
        return res.end()
      }
      return res.status(500).json({ success: false, error: err.message })
    } finally {
      clearChannelInFlight(webInFlightId)
      if (sseKeepalive) {
        clearInterval(sseKeepalive)
        sseKeepalive = null
      }
      if (heartbeat) {
        heartbeat.stop()
        heartbeat = null
      }
    }
  })

  // Perform a delayed health check after startup (give Twitch 10s to verify webhooks)
  setTimeout(() => {
    checkTwitchHealth(bot).catch(err => logger.warn(`Initial Twitch health check failed: ${err.message}`))
  }, 10_000).unref()

  // Return the express app for tests/introspection; callers don't use the return today.
  return server
}

/**
 * Checks the health of all active Twitch EventSub subscriptions and alerts the bot owner via Discord DM if issues are found.
 * @param {import('discord.js').Client} bot
 * @returns {Promise<{ healthy: boolean, failedSubs: object[], total: number }>}
 */
async function checkTwitchHealth (bot) {
  try {
    const token = oauthToken || await oauth()
    const subs = await getSubscriptions(token)
    if (!subs || !subs.data) {
      return { healthy: false, failedSubs: [], total: 0 }
    }

    const failedSubs = subs.data.filter(s => s.status === 'webhook_callback_verification_failed' || s.status.includes('failed'))
    const healthy = failedSubs.length === 0

    if (!healthy && bot && process.env.OWNER_ID) {
      try {
        const owner = await bot.users.fetch(process.env.OWNER_ID).catch(() => null)
        if (owner) {
          const sampleFailure = failedSubs[0]
          const alertMsg = `⚠️ **Twitch Ingress Alert**: ${failedSubs.length}/${subs.data.length} Twitch EventSub subscriptions failed webhook callback verification.\n` +
            `**Target Callback**: \`${sampleFailure.transport?.callback || 'unknown'}\`\n` +
            `**Status**: \`${sampleFailure.status}\`\n\n` +
            '💡 **Likely Cause**: The SSL/TLS certificate for your DDNS domain expired or the port forwarding/reverse proxy is unreachable.\n' +
            'Use `/twitch-notify sync` once resolved, or comment out `TWITCH_CALLBACK_URL` in `.env` to fallback to Ngrok.'
          await owner.send(alertMsg).catch(e => logger.warn(`Could not send DM alert to owner: ${e.message}`))
        }
      } catch (alertErr) {
        logger.warn(`Failed to dispatch Twitch health alert DM: ${alertErr.message}`)
      }
    }

    logger.info(`Twitch Health Check: ${subs.data.length - failedSubs.length}/${subs.data.length} subscriptions healthy.`)
    return { healthy, failedSubs, total: subs.data.length }
  } catch (err) {
    logger.error(`Error in checkTwitchHealth: ${err.message}`)
    return { healthy: false, failedSubs: [], total: 0 }
  }
}

module.exports.setupServer = setupServer
module.exports.getSubscriptions = getSubscriptions
module.exports.deleteSubscription = deleteSubscription
module.exports.twitchSubscribe = twitchSubscribe
module.exports.subscribeStreamer = subscribeStreamer
module.exports.unsubscribeStreamer = unsubscribeStreamer
module.exports.subscribeAll = subscribeAll
module.exports.checkTwitchHealth = checkTwitchHealth
