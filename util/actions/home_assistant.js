const axios = require('axios')
const logger = require('../../logger')

const HA_TIMEOUT_MS = 8000
const ENTITY_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_LIST_DOMAINS = new Set([
  'light', 'switch', 'climate', 'scene', 'fan', 'vacuum', 'media_player', 'cover', 'lock', 'script'
])

let entityCache = { fetchedAt: 0, states: null }

async function fetchStatesCached (baseUrl, headers, { forceRefresh = false } = {}) {
  const now = Date.now()
  if (!forceRefresh && entityCache.states && (now - entityCache.fetchedAt) < ENTITY_CACHE_TTL_MS) {
    return entityCache.states
  }
  const res = await axios.get(`${baseUrl}/api/states`, { headers, timeout: HA_TIMEOUT_MS })
  const states = Array.isArray(res.data) ? res.data : []
  entityCache = { fetchedAt: now, states }
  return states
}

function inferPreferredDomain (target) {
  const q = String(target || '').toLowerCase()
  if (/\b(fan|ceiling fan)\b/.test(q) && !/\b(light|lights|lamp|bulb)\b/.test(q)) return 'fan'
  if (/\b(lamp|light|lights|bulb|strip|backlight)\b/.test(q)) return 'light'
  if (/\b(thermostat|temperature|hvac|ac|heater|climate)\b/.test(q)) return 'climate'
  if (/\b(vacuum|roborock)\b/.test(q)) return 'vacuum'
  if (/\b(scene)\b/.test(q)) return 'scene'
  return ''
}

function resolveEntityByTarget (states, target, preferredDomain = '') {
  const q = String(target || '').trim().toLowerCase()
  if (!q) return null
  const wantsSegment = q.includes('segment')
  const explicitPref = String(preferredDomain || '').trim().toLowerCase()
  const inferredPref = explicitPref || inferPreferredDomain(q)

  const matchWithDomain = (domFilter) => states.filter(s => {
    const eid = String(s.entity_id || '').toLowerCase()
    if (!wantsSegment && /_segment_\d+$/.test(eid)) return false
    const dom = eid.split('.')[0]
    if (domFilter && dom !== domFilter) return false
    if (!domFilter && !DEFAULT_LIST_DOMAINS.has(dom)) return false
    const fname = String(s.attributes?.friendly_name || '').toLowerCase()
    return eid === q || fname === q || eid.includes(q) || fname.includes(q)
  })

  let candidates = matchWithDomain(inferredPref)
  if (candidates.length === 0 && !explicitPref && inferredPref) {
    candidates = matchWithDomain('')
  }
  if (candidates.length === 0) return null
  // Prefer exact friendly_name or entity_id match first, then shorter friendly_name
  const exact = candidates.find(s =>
    String(s.entity_id || '').toLowerCase() === q ||
    String(s.attributes?.friendly_name || '').toLowerCase() === q
  )
  if (exact) return exact.entity_id
  candidates.sort((a, b) =>
    String(a.attributes?.friendly_name || a.entity_id).length -
    String(b.attributes?.friendly_name || b.entity_id).length
  )
  return candidates[0].entity_id
}

function getHaConfig () {
  const baseUrl = (process.env.HOME_ASSISTANT_URL || '').trim().replace(/\/+$/, '')
  const token = (process.env.HOME_ASSISTANT_TOKEN || '').trim()
  return { baseUrl, token }
}

function getHeaders (token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  }
}

function summarizeAttributes (domain, attrs = {}) {
  const out = {}
  if (attrs.friendly_name) out.name = attrs.friendly_name
  if (domain === 'light') {
    if (typeof attrs.brightness === 'number') out.brightness_pct = Math.round((attrs.brightness / 255) * 100)
    if (attrs.color_temp_kelvin) out.kelvin = attrs.color_temp_kelvin
    if (attrs.min_color_temp_kelvin && attrs.max_color_temp_kelvin) {
      out.kelvin_range = `${attrs.min_color_temp_kelvin}-${attrs.max_color_temp_kelvin}K`
    }
    if (Array.isArray(attrs.supported_color_modes)) out.color_modes = attrs.supported_color_modes
  } else if (domain === 'climate') {
    if (attrs.current_temperature !== undefined) out.current_temp = attrs.current_temperature
    if (attrs.temperature !== undefined) out.target_temp = attrs.temperature
    if (attrs.target_temp_low !== undefined) out.target_low = attrs.target_temp_low
    if (attrs.target_temp_high !== undefined) out.target_high = attrs.target_temp_high
    if (attrs.hvac_action) out.hvac_action = attrs.hvac_action
    if (attrs.hvac_modes) out.hvac_modes = attrs.hvac_modes
  } else if (domain === 'media_player') {
    if (attrs.media_title) out.media_title = attrs.media_title
    if (attrs.app_name) out.app = attrs.app_name
    if (typeof attrs.volume_level === 'number') out.volume_pct = Math.round(attrs.volume_level * 100)
  } else if (domain === 'fan') {
    if (attrs.percentage !== undefined) out.speed_pct = attrs.percentage
  } else if (domain === 'vacuum') {
    if (attrs.battery_level !== undefined) out.battery_pct = attrs.battery_level
  } else if (domain === 'sensor') {
    if (attrs.unit_of_measurement) out.unit = attrs.unit_of_measurement
    if (attrs.device_class) out.device_class = attrs.device_class
  }
  return out
}

module.exports = {
  name: 'home_assistant',
  description: 'Controls and inspects the owner\'s smart home via Home Assistant (lights, switches, thermostat/climate, scenes, fans, vacuum, media players, sensors). Owner-only. For controlling/mutating devices, ALWAYS use exact entity_ids with "turn_on", "turn_off", "toggle", "set_temperature", "activate_scene", or "call_service" (use "list" first if you don\'t already know the exact entity_id). Only use "assist" for simple read-only status queries (e.g. "what is the hallway temperature") — never for turning devices on/off or multi-device commands because HA Assist can over-match rooms and combo fixtures.',
  schema: {
    operation: 'string — one of: "list", "get_state", "turn_on", "turn_off", "toggle", "set_temperature", "activate_scene", "call_service", "assist" (read-only status queries only)',
    text: 'string (optional) — natural-language smart-home command or question for operation "assist" (e.g. "turn off the living room lights")',
    target: 'string (optional) — friendly device/room name to resolve automatically without a separate list call (e.g. "office lamp")',
    entity_id: 'string (optional) — exact Home Assistant entity ID (e.g. "light.office", "climate.hallway_hallway", "scene.movie_time")',
    domain: 'string (optional) — filter domain for "list" (e.g. "light", "switch", "climate", "scene", "media_player", "sensor", "vacuum", "fan") or service domain for "call_service"',
    service: 'string (optional) — service name for "call_service" (e.g. "turn_on", "set_temperature", "volume_set", "start")',
    search: 'string (optional) — case-insensitive search substring for "list" (matches entity_id and friendly name, e.g. "office", "kitchen", "tv")',
    temperature: 'number (optional) — target temperature for "set_temperature"',
    service_data: 'object (optional) — extra parameters passed directly to Home Assistant service. For lights, use valid HA keys such as "brightness_pct" (0-100), "color_temp_kelvin" (integer Kelvin within the light\'s kelvin_range, e.g. 2700-6500 — never a string in color_temp), "rgb_color" ([r,g,b]), or "color_name" (CSS color name). For climate, use "hvac_mode" / "temperature".'
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const isOwner = Boolean(
      context?.isOwner ||
      context?.interaction?.isOwner ||
      (process.env.OWNER_ID && context?.userId === process.env.OWNER_ID)
    )
    if (!isOwner) {
      return { success: false, error: 'Home Assistant control is restricted to the bot owner.' }
    }

    const { baseUrl, token } = getHaConfig()
    if (!baseUrl || !token) {
      return { success: false, error: 'Home Assistant is not configured (HOME_ASSISTANT_URL / HOME_ASSISTANT_TOKEN missing).' }
    }

    const op = String(params.operation || 'list').trim().toLowerCase()
    const headers = getHeaders(token)

    try {
      if (op === 'assist') {
        const text = String(params.text || params.search || '').trim()
        if (!text) return { success: false, error: 'Parameter "text" is required for assist.' }
        const start = Date.now()
        const res = await axios.post(
          `${baseUrl}/api/conversation/process`,
          { text },
          { headers, timeout: HA_TIMEOUT_MS }
        )
        const resp = res.data?.response || {}
        const speech = resp.speech?.plain?.speech || ''
        const responseType = resp.response_type || 'unknown'
        const ok = responseType !== 'error'
        logger.info(`home_assistant: Assist "${text}" -> ${responseType} in ${Date.now() - start}ms`)
        return {
          success: ok,
          operation: 'assist',
          response_type: responseType,
          speech: speech || (ok ? 'Done.' : 'Home Assistant Assist could not match that request; try operation "list" to find exact entity_id.'),
          ...(ok ? {} : { error: speech || 'Assist did not match an intent; fall back to operation "list" + "call_service".' })
        }
      }

      if (op === 'list') {
        const allStates = await fetchStatesCached(baseUrl, headers, { forceRefresh: true })
        const domainFilter = params.domain ? String(params.domain).trim().toLowerCase() : ''
        const searchFilter = params.search ? String(params.search).trim().toLowerCase() : ''

        const wantsSegments = searchFilter.includes('segment')
        let filtered = allStates.filter(s => {
          const eid = String(s.entity_id || '')
          if (!wantsSegments && /_segment_\d+$/i.test(eid)) return false
          const dom = eid.split('.')[0]
          const fname = String(s.attributes?.friendly_name || '')
          if (domainFilter && dom !== domainFilter) return false
          if (!domainFilter && !searchFilter && !DEFAULT_LIST_DOMAINS.has(dom)) return false
          if (searchFilter && !eid.toLowerCase().includes(searchFilter) && !fname.toLowerCase().includes(searchFilter)) {
            return false
          }
          return true
        })

        const totalMatched = filtered.length
        filtered = filtered.slice(0, 60)

        const items = filtered.map(s => {
          const dom = String(s.entity_id || '').split('.')[0]
          return {
            entity_id: s.entity_id,
            name: s.attributes?.friendly_name || s.entity_id,
            state: s.state,
            ...summarizeAttributes(dom, s.attributes)
          }
        })

        return {
          success: true,
          operation: 'list',
          totalMatched,
          returned: items.length,
          entities: items
        }
      }

      if (op === 'get_state') {
        const entityId = String(params.entity_id || '').trim()
        if (!entityId) return { success: false, error: 'Parameter "entity_id" is required for get_state.' }
        const res = await axios.get(`${baseUrl}/api/states/${encodeURIComponent(entityId)}`, { headers, timeout: HA_TIMEOUT_MS })
        const s = res.data || {}
        const dom = entityId.split('.')[0]
        return {
          success: true,
          operation: 'get_state',
          entity_id: s.entity_id || entityId,
          state: s.state,
          last_changed: s.last_changed,
          attributes: summarizeAttributes(dom, s.attributes)
        }
      }

      // Mutating service calls
      let domain = params.domain ? String(params.domain).trim().toLowerCase() : ''
      let service = params.service ? String(params.service).trim().toLowerCase() : ''
      let entityId = params.entity_id ? String(params.entity_id).trim() : ''
      if (
        params.service_data !== undefined &&
        (typeof params.service_data !== 'object' || params.service_data === null || Array.isArray(params.service_data))
      ) {
        return {
          success: false,
          error: 'Parameter "service_data" must be a JSON object (not a JSON-encoded string or array), e.g. { "brightness_pct": 50, "color_temp_kelvin": 4000 }.'
        }
      }
      const serviceData = params.service_data ? { ...params.service_data } : {}

      if (!entityId && params.target) {
        const states = await fetchStatesCached(baseUrl, headers)
        entityId = resolveEntityByTarget(states, params.target, domain) || ''
      }

      if (op === 'turn_on' || op === 'turn_off' || op === 'toggle') {
        if (!entityId) return { success: false, error: `Parameter "entity_id" (or "target") is required for ${op}.` }
        domain = domain || entityId.split('.')[0]
        service = op
      } else if (op === 'activate_scene') {
        if (!entityId) return { success: false, error: 'Parameter "entity_id" (or "target") is required for activate_scene.' }
        domain = 'scene'
        service = 'turn_on'
      } else if (op === 'set_temperature') {
        domain = 'climate'
        service = 'set_temperature'
        if (params.temperature !== undefined) serviceData.temperature = Number(params.temperature)
        if (!entityId) {
          // Auto-select if there is only one climate entity
          const states = await fetchStatesCached(baseUrl, headers)
          const climates = states.filter(s => String(s.entity_id || '').startsWith('climate.'))
          if (climates.length === 1) entityId = climates[0].entity_id
        }
        if (!entityId) return { success: false, error: 'Parameter "entity_id" is required for set_temperature.' }
      } else if (op === 'call_service') {
        if (!domain && entityId) domain = entityId.split('.')[0]
        if (!domain || !service) {
          return { success: false, error: 'Parameters "domain" and "service" are required for call_service.' }
        }
      } else {
        return { success: false, error: `Unknown Home Assistant operation "${op}".` }
      }

      if (entityId && !serviceData.entity_id) {
        serviceData.entity_id = entityId
      }

      const res = await axios.post(
        `${baseUrl}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`,
        serviceData,
        { headers, timeout: HA_TIMEOUT_MS }
      )

      const updated = Array.isArray(res.data)
        ? res.data.slice(0, 10).map(s => ({ entity_id: s.entity_id, state: s.state }))
        : []

      logger.info(`home_assistant: Executed ${domain}.${service} on ${entityId || 'all'} (${updated.length} state updates)`)
      return {
        success: true,
        operation: op,
        domain,
        service,
        entity_id: entityId || null,
        updated
      }
    } catch (err) {
      const status = err.response?.status
      const detail = err.response?.data?.message || err.message
      logger.warn(`home_assistant: ${op} failed (${status || 'network'}): ${detail}`)
      return {
        success: false,
        error: `Home Assistant request failed${status ? ` (HTTP ${status})` : ''}: ${detail}`
      }
    }
  },
  _clearCache: () => { entityCache = { fetchedAt: 0, states: null } }
}
