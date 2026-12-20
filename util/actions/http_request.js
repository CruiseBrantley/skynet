const axios = require('axios')
const logger = require('../../logger')
const { validatePublicUrl } = require('./browse_page')

function stripHtmlToText (html) {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

module.exports = {
  name: 'http_request',
  description: 'Executes an HTTP request to REST APIs, webhooks, or public JSON endpoints. PREFER this over web_search whenever a free, keyless public API provides cleaner structured data — e.g., weather/NWS alerts (https://wttr.in/<City,State>?format=j1, https://api.weather.gov, https://api.open-meteo.com), timezones (https://timeapi.io/api/time/current/zone?timeZone=...), currency/crypto (https://open.er-api.com/v6/latest/USD, https://api.coingecko.com/api/v3/simple/price), GitHub/npm (https://api.github.com, https://registry.npmjs.org), or Wikipedia/dictionary (https://en.wikipedia.org/api/rest_v1/page/summary/..., https://api.dictionaryapi.dev/api/v2/entries/en/...). For general research/finding URLs use web_search; for JS-rendered pages, store locators, or interactive web apps use browse_page.',
  schema: {
    url: {
      type: 'string',
      description: 'The full HTTP or HTTPS URL to request.'
    },
    method: {
      type: 'string',
      description: 'HTTP method: GET, POST, PUT, PATCH, DELETE, or HEAD (default: GET).'
    },
    headers: {
      type: 'object',
      description: 'Optional key-value object of HTTP headers to include in the request.'
    },
    body: {
      type: 'string',
      description: 'Optional request body data (JSON object or string payload).'
    },
    timeout_ms: {
      type: 'number',
      description: 'Request timeout in milliseconds (default: 15000, max: 60000).'
    },
    response_type: {
      type: 'string',
      description: 'Response type format: "json" or "text" (default: "json").'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const rawUrl = params.url || params.uri || ''
    if (!rawUrl || typeof rawUrl !== 'string') {
      return { success: false, error: 'Parameter "url" is required and must be a valid URL string.' }
    }

    // SSRF protection: block private/local network URLs for non-owner callers
    const isOwner = Boolean(context?.isOwner || context?.interaction?.isOwner || (process.env.OWNER_ID && context?.userId === process.env.OWNER_ID))
    if (!isOwner) {
      const check = validatePublicUrl(rawUrl)
      if (!check.ok) {
        return { success: false, error: check.error }
      }
    }

    const method = (params.method || 'GET').toUpperCase()
    const timeout = Math.min(Math.max(parseInt(params.timeout_ms) || 15000, 1000), 60000)
    const responseType = (params.response_type || 'json').toLowerCase() === 'text' ? 'text' : 'json'

    let requestData = params.body !== undefined ? params.body : params.data
    if (typeof requestData === 'string' && responseType === 'json') {
      try {
        requestData = JSON.parse(requestData)
      } catch (_) {
        // Leave as string if not valid JSON
      }
    }

    const headers = { ...(params.headers || {}) }
    if (!headers['User-Agent'] && !headers['user-agent']) {
      headers['User-Agent'] = 'SkynetBot/1.0 (Discord Assistant)'
    }
    if (typeof requestData === 'object' && requestData !== null && !headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/json'
    }

    const startTime = Date.now()
    try {
      logger.info(`http_request: ${method} ${rawUrl}`)
      const response = await axios({
        url: rawUrl,
        method,
        headers,
        data: ['GET', 'HEAD'].includes(method) ? undefined : requestData,
        timeout,
        responseType: responseType === 'text' ? 'text' : 'json',
        validateStatus: () => true // Allow handling non-2xx status codes without throwing
      })

      const durationMs = Date.now() - startTime
      const isSuccess = response.status >= 200 && response.status < 400
      let responseData = response.data
      const contentType = String(response.headers?.['content-type'] || '').toLowerCase()
      if (typeof responseData === 'string' && contentType.includes('text/html')) {
        responseData = stripHtmlToText(responseData)
      }
      const MAX_RESPONSE_CHARS = 12000
      if (typeof responseData === 'string' && responseData.length > MAX_RESPONSE_CHARS) {
        responseData = responseData.slice(0, MAX_RESPONSE_CHARS) + '\n...(truncated)'
      } else if (responseData && typeof responseData === 'object') {
        try {
          const serialized = JSON.stringify(responseData)
          if (serialized.length > MAX_RESPONSE_CHARS) {
            responseData = serialized.slice(0, MAX_RESPONSE_CHARS) + '...(truncated)'
          }
        } catch (_) {}
      }
      const compactHeaders = response.headers?.['content-type']
        ? { 'content-type': response.headers['content-type'] }
        : {}

      return {
        success: isSuccess,
        status: response.status,
        statusText: response.statusText,
        error: isSuccess ? undefined : `HTTP ${response.status} ${response.statusText || 'Error'}`.trim(),
        headers: compactHeaders,
        data: responseData,
        duration_ms: durationMs
      }
    } catch (err) {
      const durationMs = Date.now() - startTime
      logger.error(`http_request failed: ${err.message}`)
      return {
        success: false,
        status: err.response?.status || null,
        error: err.message,
        data: err.response?.data || null,
        duration_ms: durationMs
      }
    }
  }
}
