const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const HOME_DASHBOARD_DOMAINS = new Set([
  'climate', 'light', 'switch', 'scene', 'fan', 'vacuum', 'media_player', 'cover', 'lock', 'camera'
])
const CAMERA_STREAM_TTL_MS = 45 * 1000
const FAVORITES_FILE = path.join(__dirname, '../../data/home_favorites.json')
const CAMERA_PINS_FILE = path.join(__dirname, '../../data/home_camera_pins.json')

const DEFAULT_CAMERA_PINS = {
  'camera.outside_backyard_camera': { x: 73, y: 15, angle: 235 },
  'camera.living_room_living_room_camera': { x: 49, y: 34, angle: 135 },
  'camera.kitchen_kitchen_poopcam': { x: 73, y: 37, angle: 180 },
  'camera.office_office_outside_camera': { x: 88, y: 76, angle: 120 },
  'camera.outside_gate_camera': { x: 10, y: 55, angle: 270 },
  'camera.garage_garage_inside_camera': { x: 32, y: 69, angle: 135 },
  'camera.entryway_entryway_doorbell': { x: 51, y: 75, angle: 90 }
}

function normalizeHaState (s, areaMap = {}, motionByCamSlug = {}) {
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
}

function readFavorites () {
  try {
    if (!fs.existsSync(FAVORITES_FILE)) return []
    const parsed = JSON.parse(fs.readFileSync(FAVORITES_FILE, 'utf8'))
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string') : []
  } catch (_) {
    return []
  }
}

function writeFavorites (list) {
  const dir = path.dirname(FAVORITES_FILE)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const clean = [...new Set(list.filter(x => typeof x === 'string' && x.includes('.')))].slice(0, 60)
  fs.writeFileSync(FAVORITES_FILE, JSON.stringify(clean, null, 2), 'utf8')
  return clean
}

function sanitizeCameraPins (raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (!/^camera\.[a-z0-9_]+$/i.test(k)) continue
    if (!v || typeof v !== 'object') continue
    const x = Number(v.x)
    const y = Number(v.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    const rawAngle = Number(v.angle)
    const fallbackAngle = DEFAULT_CAMERA_PINS[k]?.angle ?? 90
    const angle = Number.isFinite(rawAngle) ? Math.round(((rawAngle % 360) + 360) % 360) : fallbackAngle
    out[k] = {
      x: Math.round(Math.min(98, Math.max(2, x)) * 10) / 10,
      y: Math.round(Math.min(98, Math.max(2, y)) * 10) / 10,
      angle
    }
  }
  return out
}

function readCameraPins () {
  try {
    if (!fs.existsSync(CAMERA_PINS_FILE)) return { ...DEFAULT_CAMERA_PINS }
    const parsed = JSON.parse(fs.readFileSync(CAMERA_PINS_FILE, 'utf8'))
    return { ...DEFAULT_CAMERA_PINS, ...sanitizeCameraPins(parsed) }
  } catch (_) {
    return { ...DEFAULT_CAMERA_PINS }
  }
}

function writeCameraPins (pins) {
  const dir = path.dirname(CAMERA_PINS_FILE)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const clean = sanitizeCameraPins(pins)
  fs.writeFileSync(CAMERA_PINS_FILE, JSON.stringify(clean, null, 2), 'utf8')
  return { ...DEFAULT_CAMERA_PINS, ...clean }
}

/**
 * Registers owner-only Home Assistant Dashboard & Nest WebRTC camera routes.
 */
function registerHomeRoutes (server, { authManager, bot, db, logger }) {
  let homeAreaCache = { fetchedAt: 0, map: {}, hidden: new Set() }
  const activeCameraStreams = new Map() // streamId -> { ws, timer }
  const sseClients = new Set() // active Express res objects for /api/chat/home/stream
  let eventWs = null
  let eventWsReconnectTimer = null
  let eventWsIdleTimer = null

  function broadcastSse (payload) {
    if (sseClients.size === 0) return
    const msg = `data: ${JSON.stringify(payload)}\n\n`
    for (const res of sseClients) {
      try { res.write(msg) } catch (_) { sseClients.delete(res) }
    }
  }

  function stopEventWsIfIdle () {
    if (sseClients.size > 0) return
    if (eventWsReconnectTimer) { clearTimeout(eventWsReconnectTimer); eventWsReconnectTimer = null }
    if (eventWs) {
      try { eventWs.close() } catch (_) {}
      eventWs = null
    }
  }

  function ensureHaEventStream (baseUrl, token) {
    if (eventWsIdleTimer) { clearTimeout(eventWsIdleTimer); eventWsIdleTimer = null }
    if (eventWs && (eventWs.readyState === 0 || eventWs.readyState === 1)) return

    const WebSocket = require('ws')
    const wsUrl = baseUrl.replace(/^http/i, 'ws') + '/api/websocket'
    const ws = new WebSocket(wsUrl)
    eventWs = ws

    ws.on('message', (raw) => {
      let msg
      try { msg = JSON.parse(raw.toString()) } catch (_) { return }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: token }))
      } else if (msg.type === 'auth_ok') {
        ws.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: 'state_changed' }))
      } else if (msg.type === 'event' && msg.event?.event_type === 'state_changed') {
        const newState = msg.event?.data?.new_state
        if (!newState || !newState.entity_id) return
        const eid = String(newState.entity_id)
        if (eid.startsWith('event.') && eid.endsWith('_motion')) {
          const slug = eid.slice(6, -7)
          if (newState.state && newState.state !== 'unknown' && newState.state !== 'unavailable') {
            broadcastSse({ type: 'camera_motion', entity_id: `camera.${slug}`, last_motion: String(newState.state) })
          }
          return
        }
        if (homeAreaCache.hidden && homeAreaCache.hidden.has(eid)) return
        const dom = eid.split('.')[0]
        if (!HOME_DASHBOARD_DOMAINS.has(dom)) return
        const entity = normalizeHaState(newState, homeAreaCache.map || {}, {})
        broadcastSse({ type: 'state_changed', entity })
      }
    })

    const scheduleReconnect = () => {
      if (eventWs === ws) eventWs = null
      if (sseClients.size > 0 && !eventWsReconnectTimer) {
        eventWsReconnectTimer = setTimeout(() => {
          eventWsReconnectTimer = null
          if (sseClients.size > 0) ensureHaEventStream(baseUrl, token)
        }, 3000)
        if (eventWsReconnectTimer.unref) eventWsReconnectTimer.unref()
      }
    }

    ws.on('close', scheduleReconnect)
    ws.on('error', () => { try { ws.close() } catch (_) {} })
  }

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

  function requireOwnerHa (req, res) {
    const session = authManager.resolveSession(req)
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' })
      return null
    }
    if (!session.isOwner) {
      res.status(403).json({ error: 'Owner access required.' })
      return null
    }
    const baseUrl = (process.env.HOME_ASSISTANT_URL || '').trim().replace(/\/+$/, '')
    const token = (process.env.HOME_ASSISTANT_TOKEN || '').trim()
    if (!baseUrl || !token) {
      res.status(503).json({ error: 'Home Assistant is not configured.' })
      return null
    }
    return { session, baseUrl, token }
  }

  server.get(['/api/chat/home/states', '/api/home/states'], async (req, res) => {
    const ctx = requireOwnerHa(req, res)
    if (!ctx) return
    const { baseUrl, token } = ctx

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
        .map(s => normalizeHaState(s, areaMap, motionByCamSlug))
        .sort((a, b) => a.name.localeCompare(b.name))

      res.setHeader('Cache-Control', 'no-store')
      return res.status(200).json({ ok: true, entities })
    } catch (err) {
      logger.warn(`Home Dashboard GET /states failed: ${err.message}`)
      return res.status(502).json({ error: 'Failed to reach Home Assistant.' })
    }
  })

  // Real-time Server-Sent Events stream for instant (<50ms) Home Assistant state updates
  server.get(['/api/chat/home/stream', '/api/home/stream'], (req, res) => {
    const ctx = requireOwnerHa(req, res)
    if (!ctx) return
    const { baseUrl, token } = ctx

    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache, no-store')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    if (res.flushHeaders) res.flushHeaders()

    sseClients.add(res)
    ensureHaEventStream(baseUrl, token)
    res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`)

    const keepalive = setInterval(() => {
      try { res.write(': ping\n\n') } catch (_) {}
    }, 25000)
    if (keepalive.unref) keepalive.unref()

    req.on('close', () => {
      clearInterval(keepalive)
      sseClients.delete(res)
      if (sseClients.size === 0) {
        if (eventWsIdleTimer) clearTimeout(eventWsIdleTimer)
        eventWsIdleTimer = setTimeout(stopEventWsIfIdle, 60000)
        if (eventWsIdleTimer.unref) eventWsIdleTimer.unref()
      }
    })
  })

  // Synced Pinned Favorites (shared across phone, desktop, and Tesla)
  server.get(['/api/chat/home/favorites', '/api/home/favorites'], (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({ ok: true, favorites: readFavorites() })
  })

  server.post(['/api/chat/home/favorites', '/api/home/favorites'], (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })
    if (!Array.isArray(req.body?.favorites)) {
      return res.status(400).json({ error: 'Array "favorites" is required.' })
    }
    const saved = writeFavorites(req.body.favorites)
    return res.status(200).json({ ok: true, favorites: saved })
  })

  // Synced Camera Floorplan Pin Positions (shared across phone, desktop, and Tesla)
  server.get(['/api/chat/home/camera-pins', '/api/home/camera-pins'], (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })
    res.setHeader('Cache-Control', 'no-store')
    return res.status(200).json({ ok: true, pins: readCameraPins() })
  })

  server.post(['/api/chat/home/camera-pins', '/api/home/camera-pins'], (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })
    if (!req.body?.pins || typeof req.body.pins !== 'object' || Array.isArray(req.body.pins)) {
      return res.status(400).json({ error: 'Object "pins" is required.' })
    }
    const saved = writeCameraPins(req.body.pins)
    return res.status(200).json({ ok: true, pins: saved })
  })

  // Dedicated 2-tier Home Command endpoint (no Discord DM mirroring, separate from main chat thread)
  // Tier 1: Home Assistant Assist (~25ms). Tier 2: Full Skynet AgentTurnManager fallback.
  server.post(['/api/chat/home/command', '/api/home/command'], async (req, res) => {
    const ctx = requireOwnerHa(req, res)
    if (!ctx) return
    const { session, baseUrl, token } = ctx

    const message = String(req.body?.message || '').trim()
    if (!message) return res.status(400).json({ ok: false, error: 'Message is required.' })

    const start = Date.now()
    const axios = require('axios')

    // Tier 1: Direct Home Assistant Assist fast-path (~25ms)
    try {
      const assistRes = await axios.post(
        `${baseUrl}/api/conversation/process`,
        { text: message },
        {
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          timeout: 4000
        }
      )
      const resp = assistRes.data?.response || {}
      const speech = String(resp.speech?.plain?.speech || '').trim()
      if (resp.response_type && resp.response_type !== 'error' && speech) {
        const elapsedMs = Date.now() - start
        logger.info(`Home Command [Assist] "${message.slice(0, 60)}" -> ${resp.response_type} in ${elapsedMs}ms`)
        return res.status(200).json({ ok: true, engine: 'assist', reply: speech, elapsedMs })
      }
    } catch (assistErr) {
      logger.warn(`Home Command Assist fast-path failed (${assistErr.message}); cascading to Skynet LLM`)
    }

    // Tier 2: Full Skynet LLM fallback (isolated Home thread, zero Discord DM mirroring)
    try {
      const { getBasePrompt } = require('../../util/systemPrompt')
      const AgentTurnManager = require('../../util/chat/AgentTurnManager')
      const NormalizedInteraction = require('../../interfaces/NormalizedInteraction')
      const ollama = require('../../util/ollama')

      const botName = process.env.BOT_NAME || 'Skynet'
      const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-8) : []
      const cleanHistory = rawHistory
        .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map(m => ({ role: m.role, content: m.content.slice(0, 1200) }))

      const systemPrompt = getBasePrompt({
        isOwner: true,
        isDM: true,
        guildId: null,
        userId: process.env.OWNER_ID || session.userId
      }) + '\n\n[HOME COMMAND DRAWER]: You are answering inside the compact Smart Home command drawer. Be concise, direct, and action-oriented. Home Assistant Assist already tried and did not match this request, so for smart-home controls use `home_assistant` with `operation: "turn_on"/"turn_off"/"call_service"/"list"` directly (pass `service_data` as a JSON object with `brightness_pct`, `color_temp_kelvin`, `rgb_color`, or `color_name`).'

      const channelHistory = {
        messages: [
          { role: 'system', content: systemPrompt },
          ...cleanHistory,
          { role: 'user', content: message }
        ]
      }

      const homeChannel = {
        id: `web_home_${session.userId || 'owner'}`,
        name: 'home-command-drawer',
        isWebChat: true,
        isDMBased: () => true,
        sendTyping: async () => {},
        send: async () => ({ id: `home_msg_${Date.now()}` })
      }

      const interaction = new NormalizedInteraction({
        clientId: 'web',
        content: message,
        user: { id: process.env.OWNER_ID || session.userId, username: session.displayName || session.username || 'Owner' },
        channel: homeChannel,
        client: bot,
        isOwner: true,
        isDM: true,
        profileId: session.profileId
      })
      interaction.isOwner = true
      interaction.isDM = true
      interaction.profileId = session.profileId

      const turnManager = new AgentTurnManager({ botName, queryOllamaWithContext: ollama.queryOllamaWithContext })
      const turnResult = await turnManager.executeTurn({
        interaction,
        database: db,
        channelHistory,
        ollamaContext: {
          userId: process.env.OWNER_ID || session.userId,
          isOwner: true,
          guildId: null
        },
        maxSteps: 10
      })

      const reply = String(turnResult?.replyContent || '').trim() || 'Done.'
      const elapsedMs = Date.now() - start
      logger.info(`Home Command [Skynet] "${message.slice(0, 60)}" completed in ${elapsedMs}ms`)
      return res.status(200).json({ ok: true, engine: 'skynet', reply, elapsedMs })
    } catch (err) {
      logger.warn(`Home Command [Skynet] failed: ${err.message}`)
      return res.status(502).json({ ok: false, error: 'Could not complete home command.' })
    }
  })

  server.post(['/api/chat/home/service', '/api/home/service'], async (req, res) => {
    const ctx = requireOwnerHa(req, res)
    if (!ctx) return
    const { baseUrl, token } = ctx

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

  server.get(['/api/chat/home/camera/config/:entityId', '/api/home/camera/config/:entityId'], async (req, res) => {
    const ctx = requireOwnerHa(req, res)
    if (!ctx) return
    const { baseUrl, token } = ctx
    const entityId = String(req.params.entityId || '').trim()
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
    const ctx = requireOwnerHa(req, res)
    if (!ctx) return
    const { baseUrl, token } = ctx
    const entityId = String(req.body?.entity_id || '').trim()
    const rawOffer = String(req.body?.offer || '')
    const offer = rawOffer.trim() ? rawOffer.replace(/\r?\n/g, '\r\n').replace(/(\r\n)*$/, '\r\n') : ''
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
}

module.exports = { registerHomeRoutes }
