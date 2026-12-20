const axios = require('axios')
const logger = require('../../logger')

const URL_REGEX = /https?:\/\/[^\s<>[\]"'`]+/gi
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const UNGROUNDED_PRODUCT_ID_RE = /\/(?:dp|gp\/product|itm|ip)\/([A-Z0-9]{6,})/i
const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'ref', 'ref_', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'tag', 'sr', 'qid',
  'keywords', 'dib', 'dib_tag', 'psc', 'sprefix', 'crid', 'th'
])
const ERROR_PATH_RE = /\/(?:404|not-found|page-not-found|error|errors\/404)(?:\/|$|\.)/i
const SOFT_404_TITLE_RE = /\b(?:404\b|page not found|not found|doesn'?t exist|error 404|we couldn'?t find)\b/i

/**
 * Strips trailing sentence/markdown punctuation from a matched URL.
 */
function cleanMatchedUrl (raw) {
  let u = String(raw || '').trim()
  while (u.length > 0 && /[.,;:!?*)\]}>'"]$/.test(u)) {
    // Keep balanced closing parens (e.g. Wikipedia URLs)
    if (u.endsWith(')')) {
      const opens = (u.match(/\(/g) || []).length
      const closes = (u.match(/\)/g) || []).length
      if (closes <= opens) break
    }
    u = u.slice(0, -1)
  }
  return u
}

/**
 * Extracts unique external HTTP(S) URLs from text.
 */
function extractUrls (text) {
  if (!text || typeof text !== 'string') return []
  const matches = text.match(URL_REGEX) || []
  const unique = []
  const seen = new Set()
  for (const raw of matches) {
    const cleaned = cleanMatchedUrl(raw)
    try {
      const parsed = new URL(cleaned)
      if (!['http:', 'https:'].includes(parsed.protocol)) continue
      const host = parsed.hostname.toLowerCase()
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('192.168.') || host.startsWith('10.')) {
        continue
      }
      if (!seen.has(cleaned)) {
        seen.add(cleaned)
        unique.push(cleaned)
      }
    } catch (_) {}
  }
  return unique
}

/**
 * Normalizes a URL for groundedness comparison (case-insensitive host, no www., no trailing slash, no tracking params or hash).
 */
function normalizeUrl (rawUrl) {
  try {
    const u = new URL(rawUrl)
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const pathname = u.pathname.replace(/\/+$/, '')
    const keptParams = new URLSearchParams()
    for (const [k, v] of u.searchParams.entries()) {
      if (!TRACKING_PARAMS.has(k.toLowerCase())) {
        keptParams.append(k, v)
      }
    }
    const qs = keptParams.toString()
    return `${host}${pathname}${qs ? `?${qs}` : ''}`
  } catch (_) {
    return String(rawUrl || '').trim().toLowerCase()
  }
}

/**
 * Extracts a canonical product/listing ID (e.g. Amazon ASIN "B0CP29LZWF") from a URL if present.
 */
function extractProductId (rawUrl) {
  const m = String(rawUrl || '').match(UNGROUNDED_PRODUCT_ID_RE)
  return m ? m[1].toUpperCase() : null
}

/**
 * Collects all URLs and product IDs that appeared in real user messages or tool observations.
 */
function collectGroundedUrls (messages = []) {
  const grounded = new Set()
  if (!Array.isArray(messages)) return grounded

  for (const m of messages) {
    if (!m || typeof m.content !== 'string') continue
    // Trust URLs from tool observations and real user messages (never prior assistant hallucinations or [SYSTEM ...] feedback messages)
    if (m.role === 'user' && /^\s*\[SYSTEM\b/i.test(m.content)) continue
    const isToolOrUser = m.role === 'tool' || m.role === 'user'
    if (!isToolOrUser) continue
    for (const u of extractUrls(m.content)) {
      grounded.add(normalizeUrl(u))
      const pid = extractProductId(u)
      if (pid) grounded.add(`pid:${pid}`)
    }
  }
  return grounded
}

/**
 * Returns true if the URL is just a bare domain homepage (e.g. https://store.epicgames.com/).
 */
function isBareHomepage (rawUrl) {
  try {
    const u = new URL(rawUrl)
    return (!u.pathname || u.pathname === '/') && !u.search
  } catch (_) {
    return false
  }
}

/**
 * Probes a single URL with a fast HEAD (falling back to GET on 405/403/501/400).
 * Only returns ok: true when the server confirms a 2xx response that did not redirect to a homepage/error page or return a soft-404 title.
 */
async function probeUrl (url, timeoutMs = 4000) {
  const opts = {
    timeout: timeoutMs,
    maxRedirects: 5,
    validateStatus: () => true,
    headers: {
      'User-Agent': BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  }

  try {
    let res = await axios.head(url, opts)
    if ([405, 403, 501, 400].includes(res.status)) {
      res = await axios.get(url, { ...opts, maxContentLength: 512 * 1024 })
    }
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, status: res.status, reason: `HTTP ${res.status} (unverified)` }
    }

    // Detect silent redirects from a deep URL to a bare homepage or error/404 page
    const finalUrl = res.request?.res?.responseUrl || ''
    if (finalUrl && !isBareHomepage(url)) {
      try {
        const finalParsed = new URL(finalUrl)
        if (ERROR_PATH_RE.test(finalParsed.pathname)) {
          return { ok: false, status: res.status, reason: `redirected to error page (${finalParsed.pathname})` }
        }
        if (isBareHomepage(finalUrl)) {
          return { ok: false, status: res.status, reason: 'redirected to bare homepage' }
        }
      } catch (_) {}
    }

    // Detect soft-404 HTML pages when GET body is present
    if (typeof res.data === 'string' && res.data.length > 0) {
      const titleMatch = res.data.slice(0, 16384).match(/<title[^>]*>([^<]{1,200})<\/title>/i)
      if (titleMatch && SOFT_404_TITLE_RE.test(titleMatch[1])) {
        return { ok: false, status: res.status, reason: `soft 404 ("${titleMatch[1].trim()}")` }
      }
    }

    return { ok: true, status: res.status }
  } catch (err) {
    const code = err?.code || 'NETWORK_ERROR'
    return { ok: false, status: 0, reason: `${code} (unverified)` }
  }
}

/**
 * Verifies any ungrounded URLs in a draft assistant reply.
 * - Grounded URLs (seen in tool outputs or real user messages, including canonicalized product IDs and stripped tracking params) pass in 0ms.
 * - Bare domain homepages pass in 0ms.
 * - Any ungrounded deep URL must return a live 2xx response without soft-404/homepage redirect; 404/403/503/errors are rejected as unverified.
 */
async function verifyDraftUrls (draftText, messages = [], options = {}) {
  const urls = extractUrls(draftText)
  if (urls.length === 0) return { broken: [], checked: 0 }

  const grounded = collectGroundedUrls(messages)
  const ungrounded = urls.filter(u => {
    if (isBareHomepage(u)) return false
    if (grounded.has(normalizeUrl(u))) return false
    const pid = extractProductId(u)
    if (pid && grounded.has(`pid:${pid}`)) return false
    return true
  }).slice(0, 6)
  if (ungrounded.length === 0) return { broken: [], checked: 0 }

  const checker = options.probeFn || probeUrl
  const results = await Promise.all(
    ungrounded.map(async (url) => {
      if (!options.probeFn && UNGROUNDED_PRODUCT_ID_RE.test(url)) {
        return { url, ok: false, status: 0, reason: 'ungrounded product ID (not returned by any tool)' }
      }
      const res = await checker(url, options.timeoutMs || 4000)
      return { url, ...res }
    })
  )

  const broken = results.filter(r => !r.ok)
  if (broken.length > 0) {
    logger.warn(`UrlVerifier: Detected ${broken.length} broken/hallucinated ungrounded URL(s): ${broken.map(b => `${b.url} (${b.reason})`).join(', ')}`)
  }
  return { broken, checked: ungrounded.length }
}

/**
 * Cleanly removes broken URLs from markdown links, angle-bracketed links, and bare text.
 */
function scrubBrokenUrls (text, broken = []) {
  if (!text || !Array.isArray(broken) || broken.length === 0) return text
  let out = String(text)
  for (const item of broken) {
    const url = typeof item === 'string' ? item : item?.url
    if (!url) continue
    const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // 1. Markdown link: [Label](url) -> Label *(unverified link removed)*
    out = out.replace(new RegExp(`\\[([^\\]]+)\\]\\(${escaped}\\)`, 'g'), '$1 *(unverified link removed)*')
    // 2. Angle-bracketed link: <url> -> *(unverified link removed)*
    out = out.replace(new RegExp(`<${escaped}>`, 'g'), '*(unverified link removed)*')
    // 3. Bare URL
    out = out.split(url).join('*(unverified link removed)*')
  }
  return out
}

/**
 * Extracts (url, price) pairs that appear on the same line OR on an immediately following sub-bullet/line.
 */
function extractPriceLinkPairs (text) {
  if (!text || typeof text !== 'string') return []
  const pairs = []
  const seen = new Set()
  const lines = text.split('\n')

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const urls = extractUrls(line)
    if (urls.length === 0) continue

    // Check price on the same line first; if absent, check the immediately preceding non-empty line
    // (handles "- **Item — $279.99**\n  - https://..." bullet layouts)
    let priceMatch = line.match(/\$\s?(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)/)
    let contextLine = line
    if (!priceMatch && i > 0) {
      const prevLine = lines[i - 1]
      if (prevLine && extractUrls(prevLine).length === 0) {
        priceMatch = prevLine.match(/\$\s?(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)/)
        contextLine = `${prevLine}\n${line}`
      }
    }
    if (!priceMatch) continue
    const priceNum = parseFloat(priceMatch[1].replace(/,/g, ''))
    if (!Number.isFinite(priceNum) || priceNum <= 0) continue

    const url = urls[0]
    if (isBareHomepage(url)) continue
    const key = `${normalizeUrl(url)}|${priceNum}`
    if (!seen.has(key)) {
      seen.add(key)
      pairs.push({ url, rawPrice: priceMatch[0].replace(/\s+/g, ''), priceNum, contextLine })
    }
  }
  return pairs
}

/**
 * Checks whether a quoted dollar amount appears (exact or within $1 rounding) in text.
 */
function textContainsMatchingPrice (text, targetPrice) {
  if (!text || typeof text !== 'string') return false
  const matches = text.matchAll(/(?:\$\s?|["']price["']\s*:\s*["']?)(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)/gi)
  for (const m of matches) {
    const val = parseFloat(m[1].replace(/,/g, ''))
    if (Number.isFinite(val) && Math.abs(val - targetPrice) <= 1.01) {
      return true
    }
  }
  return false
}

/**
 * Finds the tool observation text associated with a specific URL (if any).
 */
function findToolTextForUrl (url, messages = []) {
  const normTarget = normalizeUrl(url)
  const targetPid = extractProductId(url)
  const chunks = []

  for (const m of messages) {
    if (!m || typeof m.content !== 'string') continue
    if (m.role === 'user' && /^\s*\[SYSTEM\b/i.test(m.content)) continue
    if (m.role !== 'tool' && !(m.role === 'user' && m.content.includes('[TOOL OBSERVATION'))) continue

    // Split multi-source web_search observations into per-source blocks so we don't cross-match a price from Source A onto URL B
    const blocks = m.content.split(/\n---\n/)
    for (const block of blocks) {
      const blockUrls = extractUrls(block)
      const matched = blockUrls.some(u =>
        normalizeUrl(u) === normTarget ||
        (targetPid && extractProductId(u) === targetPid)
      )
      if (matched) chunks.push(block)
    }
  }
  return chunks.join('\n')
}

/**
 * Extracts structured JSON-LD / meta product prices from HTML when available.
 */
function extractPagePrices (html) {
  if (!html || typeof html !== 'string') return []
  const prices = []
  const patterns = [
    /"price"\s*:\s*"?(\d{1,5}(?:\.\d{1,2})?)"?/gi,
    /property=["']product:price:amount["'][^>]*content=["'](\d{1,5}(?:\.\d{1,2})?)["']/gi,
    /content=["'](\d{1,5}(?:\.\d{1,2})?)["'][^>]*property=["']product:price:amount["']/gi
  ]
  for (const re of patterns) {
    for (const m of html.matchAll(re)) {
      const n = parseFloat(m[1])
      if (Number.isFinite(n) && n > 0 && !prices.includes(n)) prices.push(n)
    }
  }
  return prices.slice(0, 5)
}

/**
 * Verifies that quoted prices paired with URLs actually match the tool observation or live page at that URL.
 */
async function verifyPriceMatchesLinks (draftText, messages = [], options = {}) {
  const pairs = extractPriceLinkPairs(draftText).slice(0, 4)
  if (pairs.length === 0) return { mismatches: [], checked: 0 }

  const fetchHtmlFn = options.fetchHtmlFn || (async (url, timeoutMs = 4000) => {
    const res = await axios.get(url, {
      timeout: timeoutMs,
      maxRedirects: 5,
      maxContentLength: 512 * 1024,
      validateStatus: () => true,
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    })
    return { status: res.status, html: typeof res.data === 'string' ? res.data : '' }
  })

  const mismatches = []
  let checked = 0

  await Promise.all(pairs.map(async (pair) => {
    // 1. Fast path: price already grounded in the tool observation for THIS exact URL
    const groundedBlock = findToolTextForUrl(pair.url, messages)
    if (groundedBlock && textContainsMatchingPrice(groundedBlock, pair.priceNum)) {
      return
    }

    // 2. Live verification on the URL itself
    checked++
    try {
      const { status, html } = await fetchHtmlFn(pair.url, options.timeoutMs || 4000)
      if (status >= 200 && status < 300 && html) {
        if (textContainsMatchingPrice(html, pair.priceNum)) return
        const foundPrices = extractPagePrices(html)
        if (foundPrices.length > 0) {
          mismatches.push({
            url: pair.url,
            quotedPrice: pair.rawPrice,
            pagePrices: foundPrices.map(p => `$${p}`),
            reason: `quoted ${pair.rawPrice}, but live page shows ${foundPrices.map(p => `$${p}`).join(' / ')}`
          })
          return
        }
        mismatches.push({
          url: pair.url,
          quotedPrice: pair.rawPrice,
          pagePrices: [],
          reason: `quoted ${pair.rawPrice}, which was not found on the linked page`
        })
      } else if ([403, 429, 503].includes(status)) {
        // Live page is bot-walled AND the quoted price did NOT appear in any tool observation for this URL.
        // Flag unless the assistant already explicitly caveated that the price is unverified / from another source.
        const alreadyCaveated = /\b(?:unverified|could not verify|bot[- ]?wall|blocked|reported|may vary|check (?:the )?price|priced differently)\b/i.test(pair.contextLine || '')
        if (!alreadyCaveated) {
          mismatches.push({
            url: pair.url,
            quotedPrice: pair.rawPrice,
            pagePrices: [],
            reason: `quoted ${pair.rawPrice} was not grounded in any tool observation for this URL and live verification was blocked (HTTP ${status}); either verify the live price via browse_page or clearly note it is unverified`
          })
        }
      }
    } catch (_) {
      // Transient network timeout: do not falsely block
    }
  }))

  if (mismatches.length > 0) {
    logger.warn(`UrlVerifier: Detected ${mismatches.length} price-to-link mismatch(es): ${mismatches.map(m => `${m.url} (${m.reason})`).join(', ')}`)
  }
  return { mismatches, checked }
}

/**
 * Detects when a web-researched shopping/pricing reply quoted concrete product prices
 * but omitted ALL links (0 URLs in the draft).
 */
function isMissingProductLinks (draftText, executedTools = []) {
  if (!draftText || typeof draftText !== 'string') return false
  if (extractUrls(draftText).length > 0) return false

  const usedWebTools = Array.isArray(executedTools) && executedTools.some(t => {
    const name = typeof t === 'string' ? t : t?.name
    return name === 'web_search' || name === 'browse_page'
  })
  if (!usedWebTools) return false

  const hasConcretePrice = /\$\s?\d{2,5}(?:,\d{3})*(?:\.\d{2})?/.test(draftText)
  const hasShoppingContext = /\b(?:deal|deals|sale|sales|price|prices|amazon|walmart|target|best buy|buy|retailer|store|cheapest|lowest|discount|off)\b/i.test(draftText)
  return hasConcretePrice && hasShoppingContext
}

module.exports = {
  extractUrls,
  normalizeUrl,
  extractProductId,
  collectGroundedUrls,
  isBareHomepage,
  probeUrl,
  verifyDraftUrls,
  scrubBrokenUrls,
  extractPriceLinkPairs,
  verifyPriceMatchesLinks,
  isMissingProductLinks
}
