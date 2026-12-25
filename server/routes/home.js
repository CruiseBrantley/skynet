const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { isTrustedHomeLan } = require('./lanTrust')

const HOME_DASHBOARD_DOMAINS = new Set([
  'climate', 'light', 'switch', 'scene', 'fan', 'vacuum', 'media_player', 'cover', 'lock', 'camera'
])
const VEHICLE_PLATFORMS = new Set(['tesla_fleet', 'teslemetry', 'tessie'])
const HOME_PROMPT_DOMAINS = new Set([
  'light', 'fan', 'climate', 'vacuum', 'cover', 'lock', 'media_player'
])
const HA_ASSIST_READONLY_QUERY_RE = /^(?:what(?:'s| is| are)?|which|how (?:warm|cold|hot|humid)|is|are)\b/i
const HA_ASSIST_SMART_HOME_TOPIC_RE = /\b(light|lights|lamp|lamps|fan|fans|thermostat|temp|temperature|humidity|ac|hvac|heat|heater|cool|tv|speaker|vacuum|lock|locks|door|doors|garage|window|windows|blind|blinds|shade|shades|switch|switches|on|off|open|closed|locked|unlocked|playing|paused|running)\b/i
const HA_ASSIST_SIMPLE_ACTION_RE = /^(?:turn\s+(?:on|off)|switch\s+(?:on|off)|toggle|set|dim|brighten|open|close|lock|unlock|start|stop|pause|resume)\b/i
const HA_ASSIST_FOLLOWUP_RE = /\b(it|them|that|this|those|these|again|same|more|less|brighter|dimmer|warmer|cooler|louder|quieter)\b/i
const HA_ASSIST_COMPOUND_RE = /(?:,|;|\b(?:and|also|plus|then|both|except|but|without|only|not|instead)\b)/i
const HA_ASSIST_COMBO_FIXTURE_RE = /\bceiling\s+fan\b/i
const HA_ASSIST_SYSTEM1_CONFIDENCE = 0.90

/**
 * 0ms fast-path for simple, unambiguous read-only smart-home status queries
 * (e.g. "What lights are on?", "What is the hallway temperature?").
 */
function isSafeHaAssistFastPath (message, hasHistory = false) {
  const text = String(message || '').trim()
  if (!text || text.length > 100) return false
  if (HA_ASSIST_COMPOUND_RE.test(text)) return false
  if (hasHistory && HA_ASSIST_FOLLOWUP_RE.test(text)) return false
  if (!HA_ASSIST_READONLY_QUERY_RE.test(text)) return false
  return HA_ASSIST_SMART_HOME_TOPIC_RE.test(text)
}

/**
 * Checks if a mutating command is a candidate for System 1 verification before
 * letting HA Assist run it. Obviously compound, follow-up, or non-home commands
 * skip System 1 completely and go straight to Skynet.
 */
function isSystem1AssistCandidate (message, hasHistory = false) {
  const text = String(message || '').trim()
  if (!text || text.length > 90) return false
  if (HA_ASSIST_COMPOUND_RE.test(text)) return false
  if (HA_ASSIST_COMBO_FIXTURE_RE.test(text)) return false
  if (hasHistory && HA_ASSIST_FOLLOWUP_RE.test(text)) return false
  if (!HA_ASSIST_SIMPLE_ACTION_RE.test(text)) return false
  return HA_ASSIST_SMART_HOME_TOPIC_RE.test(text)
}

/**
 * Uses System 1 (nimble on RTX 3070 when 5090 is online, or Mac Mini fallback)
 * to decide whether a single-target smart-home command is trivially safe for
 * Home Assistant's rule-based Assist or needs Skynet LLM reasoning.
 */
async function evaluateHomeCommandWithSystem1 (message, system1Client = null) {
  try {
    const client = system1Client || require('../../util/System1Gatekeeper')?.client
    if (!client || typeof client.systemOne !== 'function') return { allowAssist: false, reason: 'unavailable' }
    const s1Start = Date.now()
    const res = await client.systemOne({
      state: `Smart-home command: "${message}"`,
      questions: {
        route: {
          type: 'choice',
          instructions: 'Pick A ONLY if this is a completely unambiguous single-device or single-room Home Assistant command (e.g. "turn off bedroom light", "set hallway to 70", "turn off garage lights"). Pick B if it involves multiple devices, combo fixtures where fan vs light could be confused (e.g. "ceiling fan"), specific lamp vs room-light disambiguation, multi-attribute color+brightness settings, or anything even slightly complicated.',
          criteria: {
            A: 'Trivial single-target HA Assist command',
            B: 'Needs full Skynet LLM'
          }
        }
      },
      timeout: 3500
    })
    const ans = res?.answers?.route
    const pA = Number(ans?.probabilities?.A ?? 0)
    const allowAssist = ans?.choice === 'A' && pA >= HA_ASSIST_SYSTEM1_CONFIDENCE
    return { allowAssist, choice: ans?.choice || 'B', pA, elapsedMs: Date.now() - s1Start }
  } catch (err) {
    return { allowAssist: false, reason: err.message }
  }
}

function formatHomeEntityContext (rawStates, areaMap = {}, hiddenSet = new Set()) {
  if (!Array.isArray(rawStates) || rawStates.length === 0) return ''
  const byArea = new Map()
  for (const s of rawStates) {
    const eid = String(s.entity_id || '')
    if (!eid || hiddenSet.has(eid)) continue
    if (/_segment_\d+$/i.test(eid)) continue
    const dom = eid.split('.')[0]
    if (!HOME_PROMPT_DOMAINS.has(dom)) continue
    const state = String(s.state || 'unknown')
    if (state === 'unavailable') continue
    const name = String(s.attributes?.friendly_name || eid)
      .replace(/\b(.{3,}?)\s+\1\b/gi, '$1')
      .replace(/\s+/g, ' ')
      .trim()
    const area = areaMap[eid] || 'Other'
    let detail = state
    if (dom === 'light' && state === 'on' && typeof s.attributes?.brightness === 'number') {
      detail = `on ${Math.round((s.attributes.brightness / 255) * 100)}%`
    } else if (dom === 'climate' && s.attributes?.current_temperature !== undefined) {
      detail = `${state} (${s.attributes.current_temperature}°` +
        (s.attributes.temperature !== undefined ? ` -> ${s.attributes.temperature}°` : '') + ')'
    } else if (dom === 'fan' && state === 'on' && typeof s.attributes?.percentage === 'number') {
      detail = `on ${s.attributes.percentage}%`
    }
    if (!byArea.has(area)) byArea.set(area, [])
    byArea.get(area).push(`${name} [${dom}] (${eid}) = ${detail}`)
  }
  if (byArea.size === 0) return ''
  const lines = []
  for (const area of [...byArea.keys()].sort((a, b) => a.localeCompare(b))) {
    lines.push(`- ${area}: ${byArea.get(area).sort().join('; ')}`)
  }
  return `\n\n[LIVE HOME DEVICES]:\n${lines.join('\n')}`
}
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

const TELEMETRY_SSE_RE = /_(?:remaining_time|current_status|status|delayed_start|cleaning_progress|current_room|cleaning_time|humidity|fan_timer_timeout|door|water_filter|fridge_temperature|freezer_temperature|water_shortage|dirty_water_box|clean_water_box|vacuum_error|night_sound|speech_enhancement|power_minute_average|energy_today|current_limit)$/i

function isValidIsoTimestamp (val) {
  const s = String(val || '').trim()
  if (!s || s === 'unknown' || s === 'unavailable') return false
  return Number.isFinite(Date.parse(s))
}

function formatStatusLabel (raw) {
  return String(raw || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .trim()
}

function buildDeviceTelemetry (rawStates, deviceByEntity = {}, hiddenSet = new Set()) {
  const byDevice = {}
  const ensure = (devId) => {
    if (!byDevice[devId]) byDevice[devId] = { alerts: [], active_modes: [] }
    return byDevice[devId]
  }

  // Map vacuum slug -> device_id so dock alerts attach to the vacuum card
  const vacuumDevBySlug = {}
  for (const s of rawStates) {
    const eid = String(s.entity_id || '')
    if (eid.startsWith('vacuum.') && deviceByEntity[eid]) {
      vacuumDevBySlug[eid.slice(7)] = deviceByEntity[eid]
    }
  }

  for (const s of rawStates) {
    const eid = String(s.entity_id || '')
    if (!eid || hiddenSet.has(eid)) continue
    const dom = eid.split('.')[0]
    if (dom !== 'sensor' && dom !== 'binary_sensor' && dom !== 'number' && dom !== 'switch') continue
    let devId = deviceByEntity[eid]
    if (!devId) continue

    // Route Roborock dock problem sensors onto the main vacuum device card
    if (eid.includes('_dock_')) {
      for (const [slug, vacDevId] of Object.entries(vacuumDevBySlug)) {
        if (eid.includes(slug)) {
          devId = vacDevId
          break
        }
      }
    }

    const state = String(s.state ?? '').trim()
    const lowerState = state.toLowerCase()
    const a = s.attributes || {}
    const devClass = String(a.device_class || '').toLowerCase()
    const t = ensure(devId)

    if (dom === 'sensor') {
      if (eid.endsWith('_current_status') || eid.endsWith('_status')) {
        if (lowerState && !['unknown', 'unavailable', 'power_off', 'off', 'idle', 'none'].includes(lowerState)) {
          t.cycle_status = formatStatusLabel(lowerState)
        }
      } else if (eid.endsWith('_remaining_time') || eid.endsWith('_fan_timer_timeout')) {
        if (isValidIsoTimestamp(state)) {
          t.remaining_at = state
        }
      } else if (eid.endsWith('_delayed_start')) {
        if (isValidIsoTimestamp(state)) {
          t.delayed_start_at = state
        }
      } else if (eid.endsWith('_cleaning_progress')) {
        const pct = Number(state)
        if (Number.isFinite(pct) && pct > 0) t.progress_pct = Math.round(pct)
      } else if (eid.endsWith('_current_room')) {
        if (lowerState && !['unknown', 'unavailable', 'none'].includes(lowerState)) {
          t.current_room = formatStatusLabel(lowerState)
        }
      } else if (eid.endsWith('_cleaning_time')) {
        const mins = Number(state)
        if (Number.isFinite(mins) && mins >= 1) t.cleaning_time_min = Math.round(mins)
      } else if (eid.endsWith('_humidity') || devClass === 'humidity') {
        const hum = Number(state)
        if (Number.isFinite(hum)) t.humidity_pct = Math.round(hum)
      } else if (eid.endsWith('_power_minute_average') || devClass === 'power') {
        const w = Number(state)
        if (Number.isFinite(w)) t.power_w = Math.round(w)
      } else if (eid.endsWith('_energy_today')) {
        const val = Number(state)
        if (Number.isFinite(val)) {
          const unit = String(a.unit_of_measurement || '').toLowerCase()
          t.energy_today_kwh = Math.round((unit === 'wh' ? val / 1000 : val) * 10) / 10
        }
      } else if (eid.endsWith('_energy_this_month')) {
        const val = Number(state)
        if (Number.isFinite(val)) {
          const unit = String(a.unit_of_measurement || '').toLowerCase()
          t.energy_month_kwh = Math.round((unit === 'wh' ? val / 1000 : val) * 10) / 10
        }
      } else if (eid.endsWith('_water_filter') && lowerState === 'replace') {
        t.alerts.push({ label: 'Replace filter', severity: 'warn' })
      } else if (eid.endsWith('_vacuum_error') && lowerState && !['none', 'unknown', 'unavailable'].includes(lowerState)) {
        t.alerts.push({ label: formatStatusLabel(lowerState), severity: 'error' })
      } else if (/_(main_brush|side_brush|filter|sensor)_time_left$/.test(eid)) {
        const hrs = Number(state)
        if (Number.isFinite(hrs) && hrs <= 0) {
          const partMatch = eid.match(/_(main_brush|side_brush|filter|sensor)_time_left$/)
          const partLabel = partMatch ? formatStatusLabel(partMatch[1]) : 'Part'
          t.alerts.push({ label: `${partLabel} due`, severity: 'warn' })
        }
      }
    } else if (dom === 'binary_sensor') {
      if (devClass === 'door' && lowerState === 'on') {
        t.alerts.push({ label: 'Door open', severity: 'error' })
      } else if (devClass === 'problem' && lowerState === 'on') {
        const shortLabel = eid.endsWith('_water_shortage')
          ? 'Water shortage'
          : eid.endsWith('_dirty_water_box')
            ? 'Dirty water full'
            : eid.endsWith('_clean_water_box')
              ? 'Clean water low'
              : formatStatusLabel(eid.split('.').pop())
        t.alerts.push({ label: shortLabel, severity: 'error' })
      }
    } else if (dom === 'number') {
      if (eid.endsWith('_fridge_temperature')) {
        const temp = Number(state)
        if (Number.isFinite(temp)) {
          t.fridge_temp = Math.round(temp)
          t.fridge_temp_entity_id = eid
          if (typeof a.min === 'number') t.fridge_temp_min = a.min
          if (typeof a.max === 'number') t.fridge_temp_max = a.max
        }
      } else if (eid.endsWith('_freezer_temperature')) {
        const temp = Number(state)
        if (Number.isFinite(temp)) {
          t.freezer_temp = Math.round(temp)
          t.freezer_temp_entity_id = eid
          if (typeof a.min === 'number') t.freezer_temp_min = a.min
          if (typeof a.max === 'number') t.freezer_temp_max = a.max
        }
      } else if (eid.endsWith('_current_limit') || devClass === 'current') {
        const amps = Number(state)
        if (Number.isFinite(amps)) {
          t.current_limit_a = Math.round(amps)
          t.current_limit_entity_id = eid
          if (typeof a.min === 'number') t.current_limit_min = a.min
          if (typeof a.max === 'number') t.current_limit_max = a.max
        }
      }
    } else if (dom === 'switch' && lowerState === 'on') {
      if (eid.endsWith('_night_sound')) t.active_modes.push('Night Sound')
      else if (eid.endsWith('_speech_enhancement')) t.active_modes.push('Speech')
    }
  }

  const clean = {}
  for (const [devId, t] of Object.entries(byDevice)) {
    if (t.alerts.length === 0) delete t.alerts
    if (t.active_modes.length === 0) delete t.active_modes
    if (Object.keys(t).length > 0) clean[devId] = t
  }
  return clean
}

function stripParentPrefix (childName, parentName) {
  const child = String(childName || '').trim()
  const parent = String(parentName || '').trim()
  if (!parent || child.length <= parent.length) return child
  if (child.toLowerCase().startsWith(parent.toLowerCase())) {
    const rest = child.slice(parent.length).replace(/^[\s\-_:·]+/, '').trim()
    if (rest) return rest
  }
  return child
}

function normalizeHaState (s, areaMap = {}, motionByCamSlug = {}, metaByEntity = {}) {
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
  const devMeta = metaByEntity[eid] || {}
  return {
    entity_id: eid,
    domain,
    area: areaMap[eid] || null,
    name: cleanName,
    state: String(s.state || 'unknown'),
    platform: devMeta.platform || null,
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
    fan_mode: typeof a.fan_mode === 'string' ? a.fan_mode : null,
    fan_modes: Array.isArray(a.fan_modes) ? a.fan_modes : null,
    media_title: a.media_title ?? null,
    media_artist: a.media_artist ?? null,
    app_name: a.app_name ?? null,
    source: a.source ?? null,
    source_list: Array.isArray(a.source_list) ? a.source_list : null,
    is_volume_muted: typeof a.is_volume_muted === 'boolean' ? a.is_volume_muted : null,
    volume_pct: typeof a.volume_level === 'number' ? Math.round(a.volume_level * 100) : null,
    percentage: typeof a.percentage === 'number' ? a.percentage : null,
    percentage_step: typeof a.percentage_step === 'number' ? a.percentage_step : null,
    fan_speed: typeof a.fan_speed === 'string' ? a.fan_speed : null,
    fan_speed_list: Array.isArray(a.fan_speed_list) ? a.fan_speed_list : null,
    battery_pct: typeof a.battery_level === 'number' ? a.battery_level : null,
    last_motion: camSlug ? (motionByCamSlug[camSlug] || null) : null,
    remote_entity_id: devMeta.remote_entity_id || null,
    companions: Array.isArray(devMeta.companions) && devMeta.companions.length > 0 ? devMeta.companions : null,
    telemetry: devMeta.telemetry || null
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
  let homeAreaCache = { fetchedAt: 0, map: {}, hidden: new Set(), deviceByEntity: {}, platformByEntity: {}, deviceNameById: {} }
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
        const plat = homeAreaCache.platformByEntity?.[eid]
        if (plat && VEHICLE_PLATFORMS.has(plat)) return
        const dom = eid.split('.')[0]
        if ((dom === 'sensor' || dom === 'binary_sensor' || dom === 'number' || dom === 'switch') && TELEMETRY_SSE_RE.test(eid)) {
          broadcastSse({ type: 'telemetry_changed', entity_id: eid })
        }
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
      const [tplRes, regList, devList] = await Promise.all([
        axios.post(
          `${baseUrl}/api/template`,
          { template: tpl },
          { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, timeout: 4000 }
        ).catch(() => null),
        haWsCall(baseUrl, token, () => ({ type: 'config/entity_registry/list' }), { timeoutMs: 4000 }).catch(() => null),
        haWsCall(baseUrl, token, () => ({ type: 'config/device_registry/list' }), { timeoutMs: 4000 }).catch(() => null)
      ])
      if (tplRes?.data) {
        for (const k of Object.keys(map)) delete map[k]
        for (const line of String(tplRes.data).split('\n')) {
          const idx = line.indexOf('|')
          if (idx > 0) map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
        }
      }
      const deviceByEntity = {}
      const platformByEntity = {}
      const deviceNameById = {}
      if (Array.isArray(devList)) {
        for (const d of devList) {
          if (d && d.id) {
            deviceNameById[d.id] = String(d.name_by_user || d.name || d.model || 'Vehicle').trim()
          }
        }
      }
      if (Array.isArray(regList)) {
        for (const entry of regList) {
          if (!entry || !entry.entity_id) continue
          if (entry.hidden_by || entry.disabled_by) {
            hidden.add(entry.entity_id)
          }
          if (entry.device_id) deviceByEntity[entry.entity_id] = entry.device_id
          if (entry.platform) platformByEntity[entry.entity_id] = entry.platform
        }
      }
      homeAreaCache = { fetchedAt: now, map, hidden, deviceByEntity, platformByEntity, deviceNameById }
      return homeAreaCache
    } catch (_) {
      return homeAreaCache
    }
  }

  function resolveShortcutOwnerSession (req) {
    const rawEnv = String(process.env.SKYNET_SHORTCUT_TOKEN || '').trim()
    if (!rawEnv) return null
    const authHeader = String(req.headers?.authorization || '').trim()
    if (!authHeader.toLowerCase().startsWith('bearer ')) return null
    const provided = authHeader.slice(7).trim()
    if (!provided) return null
    const providedBuf = Buffer.from(provided, 'utf8')
    const validTokens = rawEnv.split(',').map(t => t.trim()).filter(Boolean)
    for (const token of validTokens) {
      const expectedBuf = Buffer.from(token, 'utf8')
      if (providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        return {
          userId: process.env.OWNER_ID || 'owner',
          username: 'Owner',
          displayName: 'Owner',
          isOwner: true,
          profileId: null,
          viaShortcut: true
        }
      }
    }
    return null
  }

  function resolveHomeSession (req, { allowLan = true, allowShortcutBearer = false } = {}) {
    const session = authManager.resolveSession(req)
    if (session?.isOwner) return session
    if (allowShortcutBearer) {
      const shortcutSession = resolveShortcutOwnerSession(req)
      if (shortcutSession) return shortcutSession
    }
    if (allowLan && isTrustedHomeLan(req)) {
      return {
        userId: 'home_lan',
        username: 'Home Wi-Fi',
        displayName: 'Home Wi-Fi',
        isOwner: false,
        isHomeLan: true,
        profileId: null
      }
    }
    return session || null
  }

  function requireOwnerHa (req, res, { allowLan = true, allowShortcutBearer = false } = {}) {
    const session = resolveHomeSession(req, { allowLan, allowShortcutBearer })
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' })
      return null
    }
    if (!session.isOwner && !session.isHomeLan) {
      res.status(403).json({ error: 'Owner or Home Wi-Fi access required.' })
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
      const deviceByEntity = meta.deviceByEntity || {}
      const platformByEntity = meta.platformByEntity || {}
      const deviceNameById = meta.deviceNameById || {}
      const rawStates = Array.isArray(haRes.data) ? haRes.data : []

      // Group vehicle integration entities by device_id so each vehicle renders as ONE unified card
      const vehicleStatesByDevice = new Map()
      const vehicleEntityIds = new Set()
      for (const s of rawStates) {
        const eid = String(s.entity_id || '')
        if (hiddenSet.has(eid)) continue
        const plat = platformByEntity[eid]
        const devId = deviceByEntity[eid]
        if (plat && VEHICLE_PLATFORMS.has(plat) && devId) {
          vehicleEntityIds.add(eid)
          if (!vehicleStatesByDevice.has(devId)) vehicleStatesByDevice.set(devId, [])
          vehicleStatesByDevice.get(devId).push(s)
        }
      }

      const vehicleEntities = []
      if (ctx.session.isOwner) {
        for (const [devId, vStates] of vehicleStatesByDevice.entries()) {
          const devName = deviceNameById[devId] || 'Vehicle'
          const area = vStates.map(s => areaMap[s.entity_id]).find(Boolean) || 'Garage'
          const findBySuffix = (dom, re) => vStates.find(s => s.entity_id.startsWith(`${dom}.`) && re.test(s.entity_id))
          const numVal = (s) => {
            const n = Number(s?.state)
            return Number.isFinite(n) ? n : null
          }

          const statusBin = findBySuffix('binary_sensor', /[._]status$/)
          const cableBin = findBySuffix('binary_sensor', /[._]charge_cable$/)
          const battSensor = findBySuffix('sensor', /[._]battery_level$/)
          const rangeSensor = findBySuffix('sensor', /[._]battery_range$/)
          const chargingSensor = findBySuffix('sensor', /[._]charging$/)
          const powerSensor = findBySuffix('sensor', /[._]charger_power$/)
          const rateSensor = findBySuffix('sensor', /[._]charge_rate$/)
          const insideSensor = findBySuffix('sensor', /[._]inside_temperature$/)
          const outsideSensor = findBySuffix('sensor', /[._]outside_temperature$/)
          const odoSensor = findBySuffix('sensor', /[._]odometer$/)
          const destSensor = findBySuffix('sensor', /[._]destination$/)
          const socArrSensor = findBySuffix('sensor', /[._]state_of_charge_at_arrival$/)
          const distArrSensor = findBySuffix('sensor', /[._]distance_to_arrival$/)
          const trafficSensor = findBySuffix('sensor', /[._]traffic_delay$/)
          const locTracker = findBySuffix('device_tracker', /[._]location$/)
          const climateRaw = findBySuffix('climate', /[._]climate$/) || vStates.find(s => s.entity_id.startsWith('climate.') && !/overheat/i.test(s.entity_id))
          const overheatRaw = findBySuffix('climate', /[._]cabin_overheat_protection$/)
          const mainLock = findBySuffix('lock', /[._]lock$/)

          const readTire = (corner) => {
            const p = findBySuffix('sensor', new RegExp(`[._]tire_pressure_${corner}$`))
            const w = findBySuffix('binary_sensor', new RegExp(`[._]tire_pressure_warning_${corner}$`))
            const val = numVal(p)
            return {
              psi: val !== null ? Math.round(val * 10) / 10 : null,
              unit: String(p?.attributes?.unit_of_measurement || 'psi'),
              warn: w ? w.state === 'on' : false
            }
          }
          const tires = {
            fl: readTire('front_left'),
            fr: readTire('front_right'),
            rl: readTire('rear_left'),
            rr: readTire('rear_right')
          }
          const hasTires = [tires.fl, tires.fr, tires.rl, tires.rr].some(t => t.psi !== null)

          const activeFlags = []
          if (findBySuffix('binary_sensor', /[._]preconditioning$/)?.state === 'on') activeFlags.push('Preconditioning')
          if (findBySuffix('binary_sensor', /[._]battery_heater$/)?.state === 'on') activeFlags.push('Battery Heater')
          if (findBySuffix('binary_sensor', /[._]dashcam$/)?.state === 'on') activeFlags.push('Dashcam')
          if (findBySuffix('binary_sensor', /[._]scheduled_charging_pending$/)?.state === 'on') activeFlags.push('Scheduled Charge')

          const destVal = destSensor && destSensor.state && !['unknown', 'unavailable', 'none', ''].includes(String(destSensor.state).toLowerCase())
            ? String(destSensor.state)
            : null
          const nav = destVal
            ? {
                destination: destVal,
                soc_at_arrival: numVal(socArrSensor),
                distance_mi: numVal(distArrSensor),
                traffic_delay_min: numVal(trafficSensor)
              }
            : null

          const online = statusBin ? statusBin.state === 'on' : true
          const chargingState = chargingSensor ? String(chargingSensor.state || '').toLowerCase() : null
          const isCharging = chargingState === 'charging'
          const batteryPct = numVal(battSensor)
          const rangeMi = numVal(rangeSensor)
          const odometerMi = numVal(odoSensor)
          const insideTemp = numVal(insideSensor) ?? (climateRaw?.attributes?.current_temperature ?? null)
          const outsideTemp = numVal(outsideSensor)

          const locks = vStates
            .filter(s => s.entity_id.startsWith('lock.'))
            .map(s => ({ entity_id: s.entity_id, label: stripParentPrefix(s.attributes?.friendly_name || s.entity_id, devName), state: String(s.state || 'unknown') }))
          const covers = vStates
            .filter(s => s.entity_id.startsWith('cover.'))
            .map(s => ({ entity_id: s.entity_id, label: stripParentPrefix(s.attributes?.friendly_name || s.entity_id, devName), state: String(s.state || 'unknown') }))
          const numbers = vStates
            .filter(s => s.entity_id.startsWith('number.'))
            .map(s => ({
              entity_id: s.entity_id,
              label: stripParentPrefix(s.attributes?.friendly_name || s.entity_id, devName),
              value: numVal(s),
              min: Number(s.attributes?.min ?? 0),
              max: Number(s.attributes?.max ?? 100),
              step: Number(s.attributes?.step ?? 1),
              unit: String(s.attributes?.unit_of_measurement || '')
            }))
          const switches = vStates
            .filter(s => s.entity_id.startsWith('switch.'))
            .map(s => ({ entity_id: s.entity_id, domain: 'switch', label: stripParentPrefix(s.attributes?.friendly_name || s.entity_id, devName), state: String(s.state || 'unknown') }))
            .sort((a, b) => a.label.localeCompare(b.label))
          const selects = vStates
            .filter(s => s.entity_id.startsWith('select.') && Array.isArray(s.attributes?.options) && s.attributes.options.length > 0)
            .map(s => ({ entity_id: s.entity_id, domain: 'select', label: stripParentPrefix(s.attributes?.friendly_name || s.entity_id, devName), state: String(s.state || 'unknown'), options: s.attributes.options }))
            .sort((a, b) => a.label.localeCompare(b.label))
          const buttons = vStates
            .filter(s => s.entity_id.startsWith('button.'))
            .map(s => ({ entity_id: s.entity_id, domain: 'button', label: stripParentPrefix(s.attributes?.friendly_name || s.entity_id, devName), state: String(s.state || 'unknown') }))
            .sort((a, b) => a.label.localeCompare(b.label))

          vehicleEntities.push({
            entity_id: `vehicle.${devId}`,
            domain: 'vehicle',
            area,
            name: devName,
            state: isCharging ? 'charging' : (online ? 'online' : 'asleep'),
            platform: platformByEntity[vStates[0].entity_id] || 'tesla_fleet',
            brightness_pct: null,
            supports_brightness: false,
            supports_color_temp: false,
            supports_color: false,
            color_temp_kelvin: null,
            min_kelvin: 2000,
            max_kelvin: 6500,
            rgb_color: null,
            current_temp: insideTemp,
            target_temp: climateRaw?.attributes?.temperature ?? null,
            hvac_action: climateRaw?.attributes?.hvac_action ?? null,
            hvac_modes: Array.isArray(climateRaw?.attributes?.hvac_modes) ? climateRaw.attributes.hvac_modes : null,
            media_title: null,
            media_artist: null,
            app_name: null,
            source: null,
            source_list: null,
            is_volume_muted: null,
            volume_pct: null,
            percentage: null,
            percentage_step: null,
            fan_speed: null,
            fan_speed_list: null,
            battery_pct: batteryPct,
            last_motion: null,
            remote_entity_id: null,
            companions: null,
            vehicle: {
              online,
              plugged_in: cableBin ? cableBin.state === 'on' : false,
              charging_state: chargingState,
              range_mi: rangeMi !== null ? Math.round(rangeMi) : null,
              charger_power_kw: numVal(powerSensor),
              charge_rate_mph: numVal(rateSensor),
              inside_temp: insideTemp !== null ? Math.round(insideTemp) : null,
              outside_temp: outsideTemp !== null ? Math.round(outsideTemp) : null,
              odometer_mi: odometerMi !== null ? Math.round(odometerMi) : null,
              locked: mainLock ? mainLock.state === 'locked' : null,
              location: locTracker ? String(locTracker.state || '') : null,
              active_flags: activeFlags,
              tires: hasTires ? tires : null,
              nav,
              climate: climateRaw
                ? {
                    entity_id: climateRaw.entity_id,
                    state: String(climateRaw.state || 'off'),
                    target_temp: climateRaw.attributes?.temperature ?? 70
                  }
                : null,
              cabin_overheat: overheatRaw
                ? {
                    entity_id: overheatRaw.entity_id,
                    state: String(overheatRaw.state || 'off'),
                    hvac_modes: Array.isArray(overheatRaw.attributes?.hvac_modes) ? overheatRaw.attributes.hvac_modes : ['off', 'fan_only', 'cool']
                  }
                : null,
              locks,
              covers,
              numbers,
              switches,
              selects,
              buttons
            }
          })
        }
      }

      const motionByCamSlug = {}
      const remoteByDevice = {}
      const companionsByDevice = {}
      for (const s of rawStates) {
        const eid = String(s.entity_id || '')
        if (hiddenSet.has(eid) || vehicleEntityIds.has(eid)) continue
        const dom = eid.split('.')[0]
        if (eid.startsWith('event.') && eid.endsWith('_motion')) {
          const slug = eid.slice(6, -7)
          if (s.state && s.state !== 'unknown' && s.state !== 'unavailable') {
            motionByCamSlug[slug] = String(s.state)
          }
        } else if (dom === 'remote') {
          const devId = deviceByEntity[eid]
          if (devId) remoteByDevice[devId] = eid
        } else if (dom === 'select' || dom === 'button' || dom === 'switch') {
          const devId = deviceByEntity[eid]
          if (!devId) continue
          const opts = Array.isArray(s.attributes?.options) ? s.attributes.options.filter(Boolean) : null
          if (dom === 'select' && (!opts || opts.length === 0)) continue
          if (!companionsByDevice[devId]) companionsByDevice[devId] = []
          companionsByDevice[devId].push({
            entity_id: eid,
            domain: dom,
            rawName: String(s.attributes?.friendly_name || eid).trim(),
            state: String(s.state || 'unknown'),
            ...(opts ? { options: opts } : {})
          })
        }
      }

      const PRIMARY_COMPANION_DOMAINS = new Set(['vacuum', 'media_player', 'fan', 'climate'])
      const TELEMETRY_ATTACH_DOMAINS = new Set(['vacuum', 'media_player', 'fan', 'climate'])
      const APPLIANCE_SWITCH_RE = /(?:washer|dryer|refrigerator|fridge|dishwasher|oven|emporia|ev_charger|evse)/i
      const telemetryByDevice = buildDeviceTelemetry(rawStates, deviceByEntity, hiddenSet)
      const metaByEntity = {}
      for (const s of rawStates) {
        const eid = String(s.entity_id || '')
        if (hiddenSet.has(eid)) continue
        const dom = eid.split('.')[0]
        if (!HOME_DASHBOARD_DOMAINS.has(dom)) continue
        const devId = deviceByEntity[eid]
        const parentName = String(s.attributes?.friendly_name || eid)
          .replace(/\b(.{3,}?)\s+\1\b/gi, '$1')
          .replace(/\s+/g, ' ')
          .trim()
        const rawComps = (devId && PRIMARY_COMPANION_DOMAINS.has(dom)) ? (companionsByDevice[devId] || []) : []
        const companions = rawComps
          .filter(c => c.entity_id !== eid)
          .map(c => ({
            entity_id: c.entity_id,
            domain: c.domain,
            label: stripParentPrefix(c.rawName, parentName),
            state: c.state,
            ...(c.options ? { options: c.options } : {})
          }))
          .sort((a, b) => a.label.localeCompare(b.label))
        const attachTelemetry = Boolean(
          devId &&
          telemetryByDevice[devId] &&
          (TELEMETRY_ATTACH_DOMAINS.has(dom) || (dom === 'switch' && APPLIANCE_SWITCH_RE.test(eid)))
        )
        metaByEntity[eid] = {
          platform: platformByEntity[eid] || null,
          remote_entity_id: (dom === 'media_player' && devId) ? (remoteByDevice[devId] || null) : null,
          companions,
          telemetry: attachTelemetry ? telemetryByDevice[devId] : null
        }
      }

      const entities = [
        ...rawStates
          .filter(s => {
            const eid = String(s.entity_id || '')
            if (hiddenSet.has(eid) || vehicleEntityIds.has(eid)) return false
            return HOME_DASHBOARD_DOMAINS.has(eid.split('.')[0])
          })
          .map(s => normalizeHaState(s, areaMap, motionByCamSlug, metaByEntity)),
        ...vehicleEntities
      ].sort((a, b) => a.name.localeCompare(b.name))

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

  // Synced Pinned Favorites (readable on Home Wi-Fi, editable by Owner only)
  server.get(['/api/chat/home/favorites', '/api/home/favorites'], (req, res) => {
    const session = resolveHomeSession(req, { allowLan: true })
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner && !session.isHomeLan) return res.status(403).json({ error: 'Owner or Home Wi-Fi access required.' })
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

  // Synced Camera Floorplan Pin Positions (readable on Home Wi-Fi, editable by Owner only)
  server.get(['/api/chat/home/camera-pins', '/api/home/camera-pins'], (req, res) => {
    const session = resolveHomeSession(req, { allowLan: true })
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner && !session.isHomeLan) return res.status(403).json({ error: 'Owner or Home Wi-Fi access required.' })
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

  // Owner-only: Reassign a device/entity to a Home Assistant Area (persists directly in HA)
  server.post(['/api/chat/home/assign-area', '/api/home/assign-area'], async (req, res) => {
    const ctx = requireOwnerHa(req, res, { allowLan: false })
    if (!ctx) return
    const { session, baseUrl, token } = ctx
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })

    const entityId = String(req.body?.entity_id || '').trim()
    const rawAreaName = req.body?.area_name === null || req.body?.area_name === undefined
      ? ''
      : String(req.body.area_name).trim()
    if (!/^[a-z0-9_]+\.[a-z0-9_]+$/i.test(entityId)) {
      return res.status(400).json({ error: 'Valid entity_id is required.' })
    }

    try {
      const axios = require('axios')
      const [areas, meta] = await Promise.all([
        haWsCall(baseUrl, token, () => ({ type: 'config/area_registry/list' }), { timeoutMs: 5000 }),
        getHomeMeta(axios, baseUrl, token)
      ])
      let areaId = null
      let resolvedAreaName = null
      if (rawAreaName && rawAreaName.toLowerCase() !== 'other') {
        const match = (Array.isArray(areas) ? areas : []).find(
          a => String(a.name || '').trim().toLowerCase() === rawAreaName.toLowerCase() ||
               String(a.area_id || '').trim().toLowerCase() === rawAreaName.toLowerCase()
        )
        if (!match) {
          return res.status(404).json({ error: `Home Assistant area "${rawAreaName}" not found.` })
        }
        areaId = match.area_id
        resolvedAreaName = match.name
      }

      const deviceId = meta?.deviceByEntity?.[entityId] || null
      // In HA, entities whose name comes from their parent device reject entity-level area_id.
      // When the entity belongs to a device, update device_registry (and clear any stale entity override).
      if (deviceId) {
        await haWsCall(baseUrl, token, () => ({
          type: 'config/device_registry/update',
          device_id: deviceId,
          area_id: areaId
        }), { timeoutMs: 5000 })
        // Clear any explicit entity-level area override so it inherits the device's new area
        await haWsCall(baseUrl, token, () => ({
          type: 'config/entity_registry/update',
          entity_id: entityId,
          area_id: null
        }), { timeoutMs: 5000 }).catch(() => {})
      } else {
        await haWsCall(baseUrl, token, () => ({
          type: 'config/entity_registry/update',
          entity_id: entityId,
          area_id: areaId
        }), { timeoutMs: 5000 })
      }

      // Invalidate area cache so subsequent /states immediately reflects the move
      homeAreaCache.fetchedAt = 0
      if (resolvedAreaName) homeAreaCache.map[entityId] = resolvedAreaName
      else delete homeAreaCache.map[entityId]

      logger.info(`Home Dashboard: Moved ${entityId}${deviceId ? ` (device ${deviceId})` : ''} -> ${resolvedAreaName || 'Other'}`)
      return res.status(200).json({ ok: true, entity_id: entityId, area: resolvedAreaName })
    } catch (err) {
      logger.warn(`Home Dashboard POST /assign-area (${entityId}) failed: ${err.message}`)
      return res.status(502).json({ error: err.message || 'Failed to update Home Assistant area.' })
    }
  })

  // Dedicated 2-tier Home Command endpoint (no Discord DM mirroring, separate from main chat thread)
  // Tier 1: Home Assistant Assist (~25ms). Tier 2: Full Skynet AgentTurnManager fallback.
  server.post(['/api/chat/home/command', '/api/home/command'], async (req, res) => {
    const ctx = requireOwnerHa(req, res, { allowShortcutBearer: true })
    if (!ctx) return
    const { session, baseUrl, token } = ctx

    const message = String(req.body?.message || '').trim()
    if (!message) return res.status(400).json({ ok: false, error: 'Message is required.' })

    const start = Date.now()
    const axios = require('axios')

    // Keep vehicle voice/text commands strictly Owner-only (even on Home Wi-Fi)
    if (!session.isOwner && /\b(car|tesla|model\s*y|frunk|trunk|sentry|charge\s*cable)\b/i.test(message)) {
      return res.status(403).json({ ok: false, error: 'Owner login required for vehicle commands.' })
    }
    const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-8) : []
    const cleanHistory = rawHistory
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map(m => ({ role: m.role, content: m.content.slice(0, 1200) }))

    // Tier 1: Direct Home Assistant Assist fast-path (~25ms).
    // - Home Wi-Fi guests remain Assist-only (no Skynet tool access).
    // - Owner read-only smart-home queries hit Assist directly in 0ms.
    // - Owner single-target smart-home actions are gated by System 1 (nimble on 3070/Mac Mini);
    //   only trivially unambiguous commands (pA >= 0.90) go to Assist, everything else goes to Skynet.
    let tryAssistFastPath = !session.isOwner || isSafeHaAssistFastPath(message, cleanHistory.length > 0)
    if (!tryAssistFastPath && isSystem1AssistCandidate(message, cleanHistory.length > 0)) {
      const s1Decision = await evaluateHomeCommandWithSystem1(message)
      tryAssistFastPath = s1Decision.allowAssist
      logger.info(
        `Home Command [System1] "${message.slice(0, 60)}" -> ${s1Decision.allowAssist ? 'assist' : 'skynet'} ` +
        `(choice=${s1Decision.choice || 'none'}, pA=${typeof s1Decision.pA === 'number' ? s1Decision.pA.toFixed(2) : 'n/a'}, ${s1Decision.elapsedMs || 0}ms)`
      )
    }
    if (tryAssistFastPath) {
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
    }

    // Tier 2: Full Skynet LLM fallback — strictly Owner-only (Home Wi-Fi guests only get Tier 1 Assist)
    if (!session.isOwner) {
      return res.status(200).json({
        ok: true,
        engine: 'assist',
        reply: 'Home Wi-Fi access supports smart-home commands only. Log in as Owner to ask Skynet general questions.',
        elapsedMs: Date.now() - start
      })
    }

    try {
      const AgentTurnManager = require('../../util/chat/AgentTurnManager')
      const NormalizedInteraction = require('../../interfaces/NormalizedInteraction')
      const ollama = require('../../util/ollama')

      const botName = process.env.BOT_NAME || 'Skynet'

      // Pre-inject live controllable entities so Skynet can target exact entity_ids in 1 step
      let liveDevicesBlock = ''
      try {
        const [haRes, meta] = await Promise.all([
          axios.get(`${baseUrl}/api/states`, {
            headers: { Authorization: `Bearer ${token}` },
            timeout: 3000
          }),
          getHomeMeta(axios, baseUrl, token)
        ])
        liveDevicesBlock = formatHomeEntityContext(haRes.data, meta?.map || {}, meta?.hidden || new Set())
      } catch (snapErr) {
        logger.debug(`Home Command live device snapshot skipped: ${snapErr.message}`)
      }

      const systemPrompt =
        `You are ${botName}, the owner's intelligent, direct, deadpan AI assistant answering inside the Smart Home Command / iPhone Shortcut interface. ` +
        'Be concise, accurate, and action-oriented (1-3 short sentences suitable for voice playback). ' +
        '\n\n[HOME COMMAND DRAWER]: You are answering inside the compact Smart Home command drawer. Be concise, direct, and action-oriented. ' +
        'For smart-home controls, NEVER use `operation: "assist"` (HA\'s built-in Assist over-matches rooms and combo fixtures). ' +
        'Instead, call `home_assistant` directly with exact `entity_id` values from [LIVE HOME DEVICES] using `operation: "turn_on"`, `"turn_off"`, `"toggle"`, `"set_temperature"`, `"activate_scene"`, or `"call_service"` (pass `service_data` as a JSON object with `brightness_pct`, `color_temp_kelvin`, `rgb_color`, or `color_name`). ' +
        'Pay strict attention to entity domain and exact device identity: a ceiling fan fixture has a separate `[fan]` entity and `[light]` entity — never turn off a `[light]` when the user only asked for the fan, and never turn off the main ceiling light when the user only asked for a lamp. ' +
        'For multi-device requests, issue one `home_assistant` tool call per target entity in the same step. Only call `operation: "list"` if you need a scene, switch, or sensor not shown below.' +
        liveDevicesBlock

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
    if (entityId && !ctx.session.isOwner) {
      const plat = homeAreaCache.platformByEntity?.[entityId]
      if (plat && VEHICLE_PLATFORMS.has(plat)) {
        return res.status(403).json({ error: 'Owner access required for vehicle controls.' })
      }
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
    const session = resolveHomeSession(req, { allowLan: true })
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner && !session.isHomeLan) return res.status(403).json({ error: 'Owner or Home Wi-Fi access required.' })
    const streamId = String(req.body?.streamId || req.query?.streamId || '').trim()
    const alive = streamId ? touchCameraStream(streamId) : false
    return res.status(200).json({ ok: alive })
  })

  server.post(['/api/chat/home/camera/stop', '/api/home/camera/stop'], (req, res) => {
    const session = resolveHomeSession(req, { allowLan: true })
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner && !session.isHomeLan) return res.status(403).json({ error: 'Owner or Home Wi-Fi access required.' })
    const streamId = String(req.body?.streamId || req.query?.streamId || '').trim()
    if (streamId) closeCameraStream(streamId)
    return res.status(200).json({ ok: true })
  })
}

module.exports = {
  registerHomeRoutes,
  isSafeHaAssistFastPath,
  isSystem1AssistCandidate,
  evaluateHomeCommandWithSystem1,
  formatHomeEntityContext,
  buildDeviceTelemetry
}
