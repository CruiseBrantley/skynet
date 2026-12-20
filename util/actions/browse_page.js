const puppeteer = require('puppeteer')
const logger = require('../../logger')

const MAX_STEPS = 15
const MAX_WAIT_MS = 2500
const MAX_TOTAL_WAIT_MS = 4000
const DEFAULT_TIMEOUT_MS = 25000
const MAX_TIMEOUT_MS = 45000
const MAX_TEXT_CHARS = 12000
const MAX_CAPTURED_JSON_CHARS = 10000
const MAX_CAPTURED_JSON_RESPONSES = 8
const MAX_DISCOVERED_APIS = 5
const MAX_SESSIONS = 3
const SESSION_TTL_MS = 120000
const BROWSER_IDLE_CLOSE_MS = 120000

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const BLOCKED_TRACKER_PATTERNS = [
  'googletagmanager.com',
  'google-analytics.com',
  'doubleclick.net',
  'facebook.net',
  'connect.facebook.net',
  'analytics.tiktok.com',
  'api2.branch.io',
  'segment.io',
  'hotjar.com',
  'clarity.ms',
  'newrelic.com',
  'nr-data.net',
  'datadoghq.com',
  'sentry.io'
]

const IGNORED_API_DISCOVERY_PATTERNS = [
  ...BLOCKED_TRACKER_PATTERNS,
  'cookielaw.org',
  'onetrust.com',
  'maps.googleapis.com',
  'fonts.googleapis.com',
  'gstatic.com',
  'recaptcha',
  'hcaptcha',
  'cloudflareinsights.com'
]

function isNoiseApiUrl (url) {
  const lower = String(url || '').toLowerCase()
  return IGNORED_API_DISCOVERY_PATTERNS.some(p => lower.includes(p))
}

async function settleAfterInteraction (page, timeoutMs = 1800) {
  await new Promise(resolve => setTimeout(resolve, 250))
  if (typeof page.waitForNetworkIdle === 'function') {
    await page.waitForNetworkIdle({ idleTime: 350, timeout: timeoutMs }).catch(() => {})
  }
}

let sharedBrowser = null
let browserIdleTimer = null
const activeSessions = new Map() // sessionId -> { page, timer, createdAt }

function validatePublicUrl (rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch (_) {
    return { ok: false, error: 'Invalid URL format.' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Unsupported protocol "${parsed.protocol}". Only http and https are allowed.` }
  }

  const host = (parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (
    !host ||
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^fc00:|^fd[0-9a-f]{2}:|^fe80:/i.test(host)
  ) {
    return { ok: false, error: 'Blocked private or local network URL.' }
  }

  return { ok: true, url: parsed.toString() }
}

function detectAntiBotBlock (title = '', text = '') {
  const combined = `${title}\n${text.slice(0, 1500)}`.toLowerCase()
  const patterns = [
    'verify you are human',
    'just a moment...',
    'checking your browser before accessing',
    'attention required! | cloudflare',
    'cf-turnstile',
    'perimeterx',
    'press & hold',
    'access to this page has been denied',
    'pardon our interruption',
    'enable javascript and cookies to continue',
    'captcha'
  ]
  for (const p of patterns) {
    if (combined.includes(p)) {
      return p
    }
  }
  return null
}

function scheduleBrowserIdleClose () {
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer)
    browserIdleTimer = null
  }
  if (activeSessions.size > 0 || !sharedBrowser) return
  browserIdleTimer = setTimeout(async () => {
    browserIdleTimer = null
    if (activeSessions.size === 0 && sharedBrowser) {
      try {
        await sharedBrowser.close()
        logger.info('browse_page: Closed idle headless Chromium browser.')
      } catch (_) {}
      sharedBrowser = null
    }
  }, BROWSER_IDLE_CLOSE_MS)
  if (browserIdleTimer.unref) browserIdleTimer.unref()
}

async function getBrowser () {
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer)
    browserIdleTimer = null
  }
  if (sharedBrowser && sharedBrowser.connected) {
    return sharedBrowser
  }
  sharedBrowser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled'
    ]
  })
  sharedBrowser.on('disconnected', () => {
    sharedBrowser = null
    for (const [id, entry] of activeSessions.entries()) {
      clearTimeout(entry.timer)
      activeSessions.delete(id)
    }
  })
  return sharedBrowser
}

async function closeSession (sessionId) {
  const entry = activeSessions.get(sessionId)
  if (!entry) return
  clearTimeout(entry.timer)
  activeSessions.delete(sessionId)
  try {
    if (entry.page && !entry.page.isClosed()) {
      await entry.page.close()
    }
  } catch (_) {}
  scheduleBrowserIdleClose()
}

async function closeAllSessions () {
  for (const id of [...activeSessions.keys()]) {
    await closeSession(id)
  }
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer)
    browserIdleTimer = null
  }
  if (sharedBrowser) {
    try {
      await sharedBrowser.close()
    } catch (_) {}
    sharedBrowser = null
  }
}

function touchSession (sessionId, page) {
  const existing = activeSessions.get(sessionId)
  if (existing) {
    clearTimeout(existing.timer)
  } else if (activeSessions.size >= MAX_SESSIONS) {
    const oldestKey = activeSessions.keys().next().value
    if (oldestKey) closeSession(oldestKey).catch(() => {})
  }

  const timer = setTimeout(() => {
    closeSession(sessionId).catch(() => {})
  }, SESSION_TTL_MS)
  if (timer.unref) timer.unref()

  activeSessions.set(sessionId, { page, timer, createdAt: Date.now() })
}

async function dismissCookieBanners (page) {
  try {
    const dismissed = await page.evaluate(() => {
      const knownSelectors = [
        '#onetrust-accept-btn-handler',
        '#onetrust-reject-all-handler',
        'button[id*="accept-all" i]',
        'button[id*="cookie" i][id*="accept" i]',
        'button[data-testid*="accept" i]',
        '.onetrust-close-btn-handler'
      ]
      const isVisible = (el) => {
        if (!el) return false
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        const style = window.getComputedStyle(el)
        return style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity || '1') > 0
      }

      for (const sel of knownSelectors) {
        const btn = document.querySelector(sel)
        if (isVisible(btn)) {
          btn.click()
          return (btn.innerText || btn.getAttribute('aria-label') || sel).trim().slice(0, 60)
        }
      }

      // Heuristic: look for visible cookie/consent buttons by exact label
      const consentLabels = new Set([
        'accept all',
        'accept all cookies',
        'accept cookies',
        'accept',
        'reject all',
        'i agree',
        'got it',
        'allow all'
      ])
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]'))
      for (const btn of buttons) {
        if (!isVisible(btn)) continue
        const label = (btn.innerText || btn.getAttribute('aria-label') || '').trim().toLowerCase().replace(/\s+/g, ' ')
        if (!consentLabels.has(label)) continue
        // Ensure it looks like a banner/dialog/overlay button, not a main form button
        const ancestor = btn.closest('[role="dialog"], [aria-modal="true"], [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [id*="onetrust" i], [class*="banner" i], [class*="privacy" i]')
        if (ancestor) {
          btn.click()
          return label
        }
      }
      return null
    })
    if (dismissed) {
      await new Promise(resolve => setTimeout(resolve, 400))
    }
    return dismissed
  } catch (_) {
    return null
  }
}

async function executeStep (page, step, navTimeoutMs, budget = { waitRemainingMs: MAX_TOTAL_WAIT_MS }) {
  const action = String(step?.action || '').toLowerCase().trim()
  if (!action) return { action: 'unknown', ok: false, error: 'Missing step.action' }

  try {
    if (action === 'dismiss_banners') {
      const dismissed = await dismissCookieBanners(page)
      return { action, ok: true, dismissed: dismissed || false }
    }

    if (action === 'wait') {
      if (budget.waitRemainingMs <= 0) {
        return { action, ok: true, ms: 0, note: 'wait budget capped' }
      }
      const requested = Math.min(MAX_WAIT_MS, Math.max(100, parseInt(step.ms, 10) || 800))
      const ms = Math.min(requested, budget.waitRemainingMs)
      budget.waitRemainingMs -= ms
      await new Promise(resolve => setTimeout(resolve, ms))
      return { action, ok: true, ms }
    }

    if (action === 'wait_for_network') {
      const ms = Math.min(MAX_WAIT_MS, Math.max(500, parseInt(step.ms, 10) || 3000))
      if (typeof page.waitForNetworkIdle === 'function') {
        await page.waitForNetworkIdle({ idleTime: 500, timeout: ms }).catch(() => {})
      } else {
        await new Promise(resolve => setTimeout(resolve, Math.min(ms, 1500)))
      }
      return { action, ok: true }
    }

    if (action === 'wait_for_selector') {
      if (!step.selector) return { action, ok: false, error: 'Missing selector' }
      await page.waitForSelector(step.selector, { visible: true, timeout: Math.min(navTimeoutMs, 10000) })
      return { action, ok: true, selector: step.selector }
    }

    if (action === 'wait_for_text') {
      const target = String(step.text ?? step.matched ?? step.value ?? '').trim().toLowerCase()
      if (!target) return { action, ok: false, error: 'Missing text' }
      await page.waitForFunction(
        (needle) => document.body && document.body.innerText.toLowerCase().includes(needle),
        { timeout: Math.min(navTimeoutMs, 10000) },
        target
      )
      return { action, ok: true, text: step.text }
    }

    if (action === 'press_key') {
      const allowedKeys = new Set(['Enter', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Tab', 'Escape', 'Backspace', 'Space'])
      const key = String(step.key || '').trim()
      if (!allowedKeys.has(key)) {
        return { action, ok: false, error: `Unsupported key "${key}". Allowed: ${[...allowedKeys].join(', ')}` }
      }
      await page.keyboard.press(key)
      await new Promise(resolve => setTimeout(resolve, 400))
      return { action, ok: true, key }
    }

    if (action === 'select') {
      if (!step.selector) return { action, ok: false, error: 'Missing selector' }
      const val = String(step.value ?? step.text ?? '')
      await page.waitForSelector(step.selector, { visible: true, timeout: Math.min(navTimeoutMs, 8000) })
      const selected = await page.evaluate((sel, target) => {
        const el = document.querySelector(sel)
        if (!el || el.tagName.toLowerCase() !== 'select') return null
        const lower = target.toLowerCase()
        const opt = Array.from(el.options).find(o => o.value.toLowerCase() === lower || o.text.trim().toLowerCase() === lower || o.text.trim().toLowerCase().includes(lower))
        if (!opt) return null
        el.value = opt.value
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return opt.text.trim()
      }, step.selector, val)
      if (!selected) return { action, ok: false, error: `Option "${val}" not found in ${step.selector}` }
      await new Promise(resolve => setTimeout(resolve, 400))
      return { action, ok: true, selector: step.selector, selected }
    }

    if (action === 'click') {
      if (!step.selector) return { action, ok: false, error: 'Missing selector' }
      await page.waitForSelector(step.selector, { visible: true, timeout: Math.min(navTimeoutMs, 8000) })
      await page.click(step.selector)
      await settleAfterInteraction(page)
      return { action, ok: true, selector: step.selector }
    }

    if (action === 'click_text') {
      const target = String(step.text ?? step.matched ?? step.label ?? step.value ?? '').trim().toLowerCase()
      const nearText = String(step.near_text || '').trim().toLowerCase()
      const matchIndex = Number.isInteger(step.index) && step.index >= 0 ? step.index : 0
      if (!target) return { action, ok: false, error: 'Missing text' }
      const targetInfo = await page.evaluate((needle, nearNeedle, idx) => {
        const queryAllDeep = (selector, root = document) => {
          const out = Array.from(root.querySelectorAll(selector))
          const walker = document.createTreeWalker(root, window.NodeFilter ? window.NodeFilter.SHOW_ELEMENT : 1)
          let node = walker.nextNode()
          while (node) {
            if (node.shadowRoot) {
              out.push(...queryAllDeep(selector, node.shadowRoot))
            }
            node = walker.nextNode()
          }
          return out
        }
        const candidates = queryAllDeep('button, [role="option"], [role="button"], [role="menuitem"], a, label, input[type="submit"], input[type="button"], li, div[tabindex]')
        const isVisible = (el) => {
          const rect = el.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return false
          const style = window.getComputedStyle(el)
          return style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity || '1') > 0
        }
        const getLabel = (el) => (el.innerText || el.getAttribute('aria-label') || el.value || '').trim().replace(/\s+/g, ' ').toLowerCase()
        const nearDistance = (el) => {
          if (!nearNeedle) return 0
          let cur = el.parentElement
          for (let depth = 1; depth <= 6 && cur; depth++) {
            const txt = (cur.innerText || '').toLowerCase()
            if (txt.includes(nearNeedle)) {
              // Return container text length so the tightest enclosing card wins over the outer list
              return txt.length
            }
            cur = cur.parentElement
          }
          return -1
        }
        const scoreEl = (el) => {
          const label = getLabel(el)
          if (!label || !label.includes(needle)) return -1
          let score = label === needle ? 100 : 50
          if (el.closest('[role="listbox"], [role="dialog"], [aria-modal="true"]')) score += 40
          if (el.closest('main, [role="main"]')) score += 30
          if (el.closest('footer, nav, header')) score -= 25
          if (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'option') score += 15
          return score
        }

        const matched = []
        for (const el of candidates) {
          if (!isVisible(el)) continue
          const s = scoreEl(el)
          if (s < 0) continue
          const dist = nearDistance(el)
          if (dist < 0) continue
          matched.push({ el, score: s, dist })
        }
        if (matched.length === 0) return null
        // Tightest enclosing near_text container wins first, then highest element score, preserving DOM order for ties
        matched.sort((a, b) => (a.dist - b.dist) || (b.score - a.score))
        const bestDist = matched[0].dist
        const topScore = matched[0].score
        const topTier = matched.filter(m => m.dist === bestDist && m.score === topScore)
        const chosen = (topTier[idx] || matched[idx] || matched[0]).el
        chosen.scrollIntoView({ block: 'center', behavior: 'instant' })
        const rect = chosen.getBoundingClientRect()
        const cx = rect.left + rect.width / 2
        const cy = rect.top + rect.height / 2
        const topEl = document.elementFromPoint(cx, cy)
        const unobstructed = Boolean(topEl && (topEl === chosen || chosen.contains(topEl) || topEl.contains(chosen)))
        if (!unobstructed) {
          chosen.click()
        }
        return {
          matched: (chosen.innerText || chosen.getAttribute('aria-label') || chosen.value || '').trim().replace(/\s+/g, ' ').slice(0, 80),
          x: cx,
          y: cy,
          alreadyClicked: !unobstructed
        }
      }, target, nearText, matchIndex)

      if (!targetInfo) {
        return { action, ok: false, error: `No visible clickable element matching "${step.text}"` }
      }
      if (!targetInfo.alreadyClicked && page.mouse && typeof page.mouse.click === 'function') {
        await page.mouse.click(targetInfo.x, targetInfo.y)
      }
      await settleAfterInteraction(page)
      return { action, ok: true, matched: targetInfo.matched }
    }

    if (action === 'type') {
      const text = String(step.text ?? step.value ?? '')
      let selector = step.selector
      if (!selector) {
        selector = await page.evaluate(() => {
          const inputs = Array.from(document.querySelectorAll('main input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), main textarea, input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea'))
          for (const el of inputs) {
            const rect = el.getBoundingClientRect()
            if (rect.width > 0 && rect.height > 0) {
              if (el.id) return `#${window.CSS && window.CSS.escape ? window.CSS.escape(el.id) : el.id}`
              if (el.name) return `input[name="${el.name}"]`
              if (el.placeholder) return `input[placeholder="${el.placeholder.replace(/"/g, '\\"')}"]`
              return 'input:not([type="hidden"])'
            }
          }
          return null
        })
      }
      if (!selector) return { action, ok: false, error: 'No visible input element found to type into' }
      await page.waitForSelector(selector, { visible: true, timeout: Math.min(navTimeoutMs, 8000) })
      await page.click(selector, { clickCount: 3 }).catch(() => {})
      if (step.clear !== false) {
        await page.keyboard.press('Backspace').catch(() => {})
      }
      await page.type(selector, text, { delay: 25 })
      if (step.press_enter || step.pressEnter) {
        await page.keyboard.press('Enter')
        await settleAfterInteraction(page)
      }
      return { action, ok: true, selector, typed: text.slice(0, 60) }
    }

    if (action === 'scroll') {
      const dir = String(step.direction || 'down').toLowerCase()
      if (dir === 'to_text' && step.text) {
        const found = await page.evaluate((needle) => {
          const lower = needle.toLowerCase()
          const els = Array.from(document.querySelectorAll('h1, h2, h3, h4, p, div, span, li, section, a, button'))
          const match = els.find(el => (el.innerText || '').toLowerCase().includes(lower) && el.children.length <= 3)
          if (match) {
            match.scrollIntoView({ block: 'center' })
            return true
          }
          return false
        }, String(step.text))
        await new Promise(resolve => setTimeout(resolve, 400))
        return { action, ok: found, direction: dir, text: step.text }
      }
      const amount = Math.min(3000, Math.max(100, parseInt(step.amount, 10) || 800))
      await page.evaluate((direction, px) => {
        if (direction === 'bottom') window.scrollTo(0, document.body.scrollHeight)
        else if (direction === 'top') window.scrollTo(0, 0)
        else if (direction === 'up') window.scrollBy(0, -px)
        else window.scrollBy(0, px)
      }, dir, amount)
      await new Promise(resolve => setTimeout(resolve, 500))
      return { action, ok: true, direction: dir }
    }

    return { action, ok: false, error: `Unsupported step action "${action}"` }
  } catch (err) {
    return { action, ok: false, error: err.message }
  }
}

function searchLinesWithContext (fullText, needleInput) {
  if (!fullText || !needleInput) return null
  const needles = (Array.isArray(needleInput) ? needleInput : [needleInput])
    .map(n => String(n || '').trim().toLowerCase())
    .filter(Boolean)
  if (needles.length === 0) return null

  const lines = fullText.split('\n').map(l => l.trim()).filter(Boolean)
  const matches = []
  const seen = new Set()
  for (let i = 0; i < lines.length; i++) {
    const lowerLine = lines[i].toLowerCase()
    if (needles.some(n => lowerLine.includes(n))) {
      const start = Math.max(0, i - 2)
      const end = Math.min(lines.length, i + 3)
      const snippet = lines.slice(start, end).join(' | ')
      if (!seen.has(snippet)) {
        seen.add(snippet)
        matches.push(snippet)
      }
      if (matches.length >= 25) break
    }
  }
  return matches
}

module.exports = {
  name: 'browse_page',
  description: 'Opens and interacts with live web pages in headless Chromium (full JS/SPA rendering). Use whenever web_search or http_request cannot see dynamically loaded content — store locators, location-specific restaurant menus, live prices, interactive apps, or XHR JSON feeds. Supports auto-dismissing cookie banners, clicking, typing, autocomplete keys (ArrowDown/Enter), dropdowns, geolocation, link extraction, XHR JSON capture, and multi-step sessions via session_id.',
  schema: {
    url: {
      type: 'string',
      description: 'Public http/https URL to open (required unless continuing an existing session_id).'
    },
    session_id: {
      type: 'string',
      description: 'IMPORTANT: When continuing on a tab opened with keep_open=true, pass ONLY session_id + steps (omit url) to avoid reloading from scratch.'
    },
    keep_open: {
      type: 'boolean',
      description: 'Set true to keep the tab open for follow-up browse_page steps using the returned session_id (auto-closes after 120s). Default: false.'
    },
    dismiss_banners: {
      type: 'boolean',
      description: 'Auto-dismiss common cookie/consent overlays after page load (default: true on initial navigation).'
    },
    geolocation: {
      type: 'object',
      properties: {
        latitude: { type: 'number' },
        longitude: { type: 'number' }
      },
      description: 'Optional browser geolocation coordinates for store locators or "Use Current Location" buttons.'
    },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'One of: click, click_text, type, press_key, select, wait, wait_for_selector, wait_for_text, wait_for_network, scroll, dismiss_banners' },
          selector: { type: 'string', description: 'CSS selector for click, type, select, or wait_for_selector' },
          text: { type: 'string', description: 'Visible text for click_text/wait_for_text/scroll(to_text), or text for type/select' },
          near_text: { type: 'string', description: 'Optional nearby card/container text for click_text when multiple buttons share the same label (e.g. text="Order Here", near_text="East Mission")' },
          index: { type: 'number', description: 'Optional 0-based index for click_text when multiple identical buttons exist' },
          key: { type: 'string', description: 'Key name for press_key: Enter, ArrowDown, ArrowUp, Tab, Escape, Backspace' },
          value: { type: 'string', description: 'Option value or label for select' },
          press_enter: { type: 'boolean', description: 'Press Enter after typing (for action="type")' },
          ms: { type: 'number', description: 'Milliseconds to wait (for action="wait" or "wait_for_network", max 5000)' },
          direction: { type: 'string', description: 'down, up, top, bottom, or to_text (for action="scroll")' },
          amount: { type: 'number', description: 'Pixels to scroll (for action="scroll")' }
        }
      },
      description: 'Optional sequence of up to 15 interactive steps. Clicks and typing auto-settle on network/DOM activity — avoid adding manual wait steps (total wait budget is capped at 4s).'
    },
    extract_selector: {
      type: 'string',
      description: 'Optional CSS selector to scope extracted text to a specific container (e.g. "main" or ".menu").'
    },
    search_text: {
      type: 'string',
      description: 'Optional keyword/phrase (or comma-separated terms) to search for in rendered page text; returns matching lines with surrounding context.'
    },
    extract_links: {
      type: 'boolean',
      description: 'Return up to 40 visible links ({ text, href }) prioritizing <main> content (useful for store locators and directories).'
    },
    links_matching: {
      type: 'string',
      description: 'Optional substring to filter extracted links by href or text (implies extract_links=true).'
    },
    capture_json_matching: {
      type: 'string',
      description: 'Optional URL substring to capture matching XHR/fetch JSON responses, or "*" to list all JSON endpoints that fired with their top-level keys.'
    },
    include_elements: {
      type: 'boolean',
      description: 'Include up to 50 visible buttons, inputs, selects, and options (prioritizing <main>/dialogs/listboxes) so you can interact in follow-up steps (defaults to true when keep_open=true).'
    },
    screenshot: {
      type: 'boolean',
      description: 'Capture a JPEG screenshot of the rendered page (loads images/fonts) so your vision model can visually inspect charts, layouts, maps, or canvas content (default: false).'
    },
    send_screenshot: {
      type: 'boolean',
      description: 'Capture a screenshot AND upload it directly to the Discord channel so the user can see it (implies screenshot=true).'
    },
    full_page: {
      type: 'boolean',
      description: 'When screenshot=true, capture the full scrollable page instead of just the 1280x900 viewport (default: false).'
    },
    timeout_ms: {
      type: 'number',
      description: 'Navigation/operation timeout in ms (default: 25000, max: 45000).'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const rawUrl = typeof params.url === 'string' ? params.url.trim() : ''
    const existingSessionId = typeof params.session_id === 'string' ? params.session_id.trim() : ''
    const keepOpen = Boolean(params.keep_open)
    const wantScreenshot = Boolean(params.screenshot || params.send_screenshot)
    const sendScreenshot = Boolean(params.send_screenshot)
    const fullPageScreenshot = Boolean(params.full_page)
    const includeElements = params.include_elements !== undefined ? Boolean(params.include_elements) : keepOpen
    const dismissBanners = params.dismiss_banners !== undefined ? Boolean(params.dismiss_banners) : Boolean(rawUrl)
    const linksFilter = typeof params.links_matching === 'string' ? params.links_matching.trim().toLowerCase() : ''
    const wantLinks = Boolean(params.extract_links) || Boolean(linksFilter)
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(5000, parseInt(params.timeout_ms, 10) || DEFAULT_TIMEOUT_MS))
    const captureFilter = typeof params.capture_json_matching === 'string' ? params.capture_json_matching.trim().toLowerCase() : ''
    const steps = Array.isArray(params.steps) ? params.steps.slice(0, MAX_STEPS) : []

    if (!rawUrl && !existingSessionId) {
      return { success: false, error: 'Either "url" or an existing "session_id" is required.' }
    }

    let validatedUrl = null
    if (rawUrl) {
      const check = validatePublicUrl(rawUrl)
      if (!check.ok) {
        return { success: false, error: check.error }
      }
      validatedUrl = check.url
    }

    const startTime = Date.now()
    let page = null
    const sessionId = existingSessionId || `bp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    let createdFreshPage = false
    const capturedJson = []
    let capturedBytes = 0
    let responseListener = null

    try {
      if (existingSessionId && activeSessions.has(existingSessionId)) {
        const entry = activeSessions.get(existingSessionId)
        if (entry.page && !entry.page.isClosed()) {
          page = entry.page
        } else {
          await closeSession(existingSessionId)
        }
      }

      if (!page) {
        if (!validatedUrl) {
          return { success: false, error: `Session "${existingSessionId}" has expired or closed. Pass a "url" to open a new page.` }
        }
        const browser = await getBrowser()
        page = await browser.newPage()
        createdFreshPage = true
        await page.setUserAgent(USER_AGENT)
        await page.setViewport({ width: 1280, height: 900 })
        await page.setRequestInterception(true)
        page.on('request', (req) => {
          const type = req.resourceType()
          const reqUrl = (req.url() || '').toLowerCase()
          const blockVisualAssets = !wantScreenshot && (type === 'image' || type === 'font')
          if (blockVisualAssets || type === 'media' || BLOCKED_TRACKER_PATTERNS.some(p => reqUrl.includes(p))) {
            req.abort().catch(() => {})
          } else {
            req.continue().catch(() => {})
          }
        })
      }

      if (params.geolocation && Number.isFinite(params.geolocation.latitude) && Number.isFinite(params.geolocation.longitude)) {
        try {
          const origin = validatedUrl ? new URL(validatedUrl).origin : new URL(page.url()).origin
          const ctx = typeof page.browserContext === 'function' ? page.browserContext() : null
          if (ctx && typeof ctx.overridePermissions === 'function') {
            await ctx.overridePermissions(origin, ['geolocation']).catch(() => {})
          }
          if (typeof page.setGeolocation === 'function') {
            await page.setGeolocation({
              latitude: params.geolocation.latitude,
              longitude: params.geolocation.longitude
            })
          }
        } catch (_) {}
      }

      const discoveredApisMap = new Map()
      const isWildcard = captureFilter === '*'
      responseListener = async (res) => {
        try {
          const resUrl = res.url() || ''
          const ct = (res.headers()?.['content-type'] || '').toLowerCase()
          if (!ct.includes('json')) return

          const wantsExplicitCapture = Boolean(captureFilter) && (isWildcard || resUrl.toLowerCase().includes(captureFilter))
          const wantsPassiveDiscovery = !isNoiseApiUrl(resUrl) && res.status() >= 200 && res.status() < 400
          if (!wantsExplicitCapture && !wantsPassiveDiscovery) return

          const text = await res.text().catch(() => '')
          if (!text) return

          let topKeys = []
          if (wantsPassiveDiscovery || isWildcard) {
            try {
              const parsed = JSON.parse(text)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                topKeys = Object.keys(parsed).slice(0, 10)
              } else if (Array.isArray(parsed)) {
                topKeys = [`Array(${parsed.length})`]
              }
            } catch (_) {}
          }

          if (wantsPassiveDiscovery && text.length >= 40) {
            discoveredApisMap.set(resUrl, {
              url: resUrl.slice(0, 220),
              status: res.status(),
              size: text.length,
              top_keys: topKeys
            })
          }

          if (wantsExplicitCapture && capturedJson.length < MAX_CAPTURED_JSON_RESPONSES && capturedBytes < MAX_CAPTURED_JSON_CHARS) {
            if (isWildcard) {
              const preview = text.slice(0, 400)
              capturedBytes += preview.length
              capturedJson.push({ url: resUrl, status: res.status(), size: text.length, top_keys: topKeys, preview })
            } else {
              const remaining = MAX_CAPTURED_JSON_CHARS - capturedBytes
              const snippet = text.length > remaining ? text.slice(0, remaining) + '...(truncated)' : text
              capturedBytes += snippet.length
              capturedJson.push({ url: resUrl, status: res.status(), body: snippet })
            }
          }
        } catch (_) {}
      }
      page.on('response', responseListener)

      if (validatedUrl) {
        const currentUrl = !createdFreshPage ? page.url() : ''
        if (!createdFreshPage && currentUrl === validatedUrl) {
          logger.info(`browse_page: Reusing open session ${sessionId} already at ${validatedUrl} (skipping reload)`)
        } else {
          logger.info(`browse_page: Navigating to ${validatedUrl}`)
          await page.goto(validatedUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
          if (typeof page.waitForNetworkIdle === 'function') {
            await page.waitForNetworkIdle({ idleTime: 400, timeout: 3000 }).catch(() => {})
          }
          if (dismissBanners) {
            await dismissCookieBanners(page)
          }
        }
      }

      const stepResults = []
      const waitBudget = { waitRemainingMs: MAX_TOTAL_WAIT_MS }
      for (const step of steps) {
        const res = await executeStep(page, step, timeoutMs, waitBudget)
        stepResults.push(res)
      }

      const finalUrl = page.url()
      const title = await page.title().catch(() => '')

      const extracted = await page.evaluate((selector, wantElements, collectLinks, linkSubstr) => {
        const root = selector ? document.querySelector(selector) : document.body
        const text = root ? (root.innerText || '').trim() : ''

        const isVisible = (el) => {
          const rect = el.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return false
          const style = window.getComputedStyle(el)
          return style.visibility !== 'hidden' && style.display !== 'none' && parseFloat(style.opacity || '1') > 0
        }

        let elements = null
        if (wantElements) {
          const queryAllDeep = (sel, r = document) => {
            const out = Array.from(r.querySelectorAll(sel))
            const walker = document.createTreeWalker(r, window.NodeFilter ? window.NodeFilter.SHOW_ELEMENT : 1)
            let n = walker.nextNode()
            while (n) {
              if (n.shadowRoot) out.push(...queryAllDeep(sel, n.shadowRoot))
              n = walker.nextNode()
            }
            return out
          }
          const nodes = queryAllDeep('button, input:not([type="hidden"]), select, textarea, [role="button"], [role="option"], a[href]')
          const prioritized = []
          const secondary = []
          for (const el of nodes) {
            if (!isVisible(el)) continue
            const tag = el.tagName.toLowerCase()
            const role = el.getAttribute('role') || ''
            const label = (el.innerText || el.getAttribute('aria-label') || el.placeholder || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 80)
            if (!label && tag !== 'input' && tag !== 'textarea' && tag !== 'select') continue
            const item = { tag: role === 'option' ? 'option' : tag, label }
            if (el.id) item.selector = `#${el.id}`
            else if (el.name) item.selector = `${tag}[name="${el.name}"]`
            if (tag === 'input' && el.type) item.type = el.type
            if (tag === 'a' && el.href) item.href = el.href.slice(0, 140)
            const inNoise = Boolean(el.closest('header, footer, nav')) && !el.closest('main, [role="main"], [role="dialog"], [role="listbox"]')
            if (inNoise) {
              secondary.push(item)
            } else {
              prioritized.push(item)
            }
          }
          elements = [...prioritized, ...secondary].slice(0, 50)
        }

        let links = null
        let productLinks = null
        const PRODUCT_HREF_RE = /\/(?:dp|gp\/product|ip|p|product|products|site|itm|c\/product)\/[a-z0-9_-]{3,}/i
        const anchors = Array.from(document.querySelectorAll('a[href]'))

        if (collectLinks) {
          const mainLinks = []
          const otherLinks = []
          const seenHref = new Set()
          for (const a of anchors) {
            if (!isVisible(a)) continue
            const href = a.href || ''
            if (!href || href.startsWith('javascript:') || seenHref.has(href)) continue
            const label = (a.innerText || a.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 100)
            if (linkSubstr && !href.toLowerCase().includes(linkSubstr) && !label.toLowerCase().includes(linkSubstr)) continue
            seenHref.add(href)
            const entry = { text: label, href }
            if (a.closest('main, [role="main"]') || !a.closest('header, footer, nav')) {
              mainLinks.push(entry)
            } else {
              otherLinks.push(entry)
            }
          }
          links = [...mainLinks, ...otherLinks].slice(0, 40)
        } else {
          // Automatically surface up to 10 visible product links (+ card price if present) so shopping turns always get real verbatim URLs
          const foundProducts = []
          const seenProd = new Set()
          for (const a of anchors) {
            if (!isVisible(a)) continue
            const href = a.href || ''
            if (!href || !PRODUCT_HREF_RE.test(href)) continue
            // Canonicalize Amazon /dp/ASIN links to avoid duplicate /ref=... links for the same item
            const dpMatch = href.match(/https?:\/\/[^/]*amazon\.[^/]+\/(?:[^/]+\/)?dp\/([A-Z0-9]{10})/i)
            const cleanHref = dpMatch ? `https://www.amazon.com/dp/${dpMatch[1].toUpperCase()}` : href.split('#')[0]
            if (seenProd.has(cleanHref)) continue
            const label = (a.innerText || a.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 110)
            if (!label || label.length < 4) continue
            seenProd.add(cleanHref)
            const card = a.closest('[data-asin], [data-component-type="s-search-result"], article, li, [class*="product"], [class*="card"]')
            const cardText = card ? (card.innerText || '') : ''
            const priceMatch = cardText.match(/\$\d{1,5}(?:,\d{3})*(?:\.\d{2})?/)
            foundProducts.push({
              text: label,
              ...(priceMatch ? { price: priceMatch[0] } : {}),
              href: cleanHref
            })
            if (foundProducts.length >= 10) break
          }
          if (foundProducts.length > 0) productLinks = foundProducts
        }

        return { text, elements, links, productLinks }
      }, params.extract_selector || null, includeElements, wantLinks, linksFilter)

      if (responseListener) {
        page.off('response', responseListener)
      }

      const antiBotMatch = detectAntiBotBlock(title, extracted.text)
      if (antiBotMatch) {
        if (!keepOpen && createdFreshPage) {
          await page.close().catch(() => {})
          scheduleBrowserIdleClose()
        } else {
          await closeSession(sessionId)
        }

        // Do NOT attempt to bypass CAPTCHAs/anti-bot gates; instead, automatically gather
        // public info about the same product/topic from unblocked sources via web_search.
        let fallbackQuery = ''
        let fallbackResults = null
        try {
          const webSearch = require('./web_search')
          fallbackQuery = typeof webSearch.urlToSearchQuery === 'function'
            ? webSearch.urlToSearchQuery(finalUrl || validatedUrl)
            : ''
          if (fallbackQuery && fallbackQuery.length >= 4 && !fallbackQuery.includes('example.com')) {
            logger.info(`browse_page: Page blocked ("${antiBotMatch}"); gathering public fallback info via web_search for "${fallbackQuery}"`)
            const wsOutput = await webSearch.execute(bot, channel, { query: fallbackQuery }, context)
            if (typeof wsOutput === 'string' && wsOutput.length > 0) {
              fallbackResults = wsOutput.slice(0, 5000)
            }
          }
        } catch (_) {}

        return {
          success: false,
          blocked: true,
          url: finalUrl,
          title,
          error: `Page is gated by a CAPTCHA or anti-bot challenge ("${antiBotMatch}") and cannot be browsed directly.`,
          ...(fallbackResults ? { fallback_query: fallbackQuery, fallback_search_results: fallbackResults } : {}),
          duration_ms: Date.now() - startTime
        }
      }

      let screenshotBase64 = null
      let screenshotUploaded = false
      if (wantScreenshot && typeof page.screenshot === 'function') {
        try {
          screenshotBase64 = await page.screenshot({
            type: 'jpeg',
            quality: fullPageScreenshot ? 70 : 75,
            fullPage: fullPageScreenshot,
            encoding: 'base64'
          })
          if (sendScreenshot && screenshotBase64 && channel && typeof channel.send === 'function') {
            await channel.send({
              files: [{ attachment: Buffer.from(screenshotBase64, 'base64'), name: 'screenshot.jpg' }]
            }).then(() => { screenshotUploaded = true }).catch((upErr) => {
              logger.warn(`browse_page: Failed to upload screenshot to channel: ${upErr.message}`)
            })
          }
        } catch (shotErr) {
          logger.warn(`browse_page: Screenshot failed: ${shotErr.message}`)
        }
      }

      if (keepOpen) {
        touchSession(sessionId, page)
      } else {
        if (activeSessions.has(sessionId)) {
          await closeSession(sessionId)
        } else if (page && !page.isClosed()) {
          await page.close().catch(() => {})
          scheduleBrowserIdleClose()
        }
      }

      let searchMatches = null
      if (params.search_text) {
        const terms = Array.isArray(params.search_text)
          ? params.search_text
          : String(params.search_text).split(',').map(s => s.trim()).filter(Boolean)
        searchMatches = searchLinesWithContext(extracted.text, terms)
      }

      const trimmedText = extracted.text.length > MAX_TEXT_CHARS
        ? extracted.text.slice(0, MAX_TEXT_CHARS) + '\n...(truncated)'
        : extracted.text

      const discoveredApis = [...discoveredApisMap.values()]
        .sort((a, b) => b.size - a.size)
        .slice(0, MAX_DISCOVERED_APIS)

      return {
        success: true,
        url: finalUrl,
        title,
        ...(keepOpen ? { session_id: sessionId } : {}),
        ...(stepResults.length > 0 ? { step_results: stepResults } : {}),
        ...(searchMatches !== null ? { search_matches: searchMatches, search_match_count: searchMatches.length } : {}),
        text: trimmedText,
        ...(extracted.elements ? { interactive_elements: extracted.elements } : {}),
        ...(extracted.links ? { links: extracted.links } : {}),
        ...(extracted.productLinks ? { product_links: extracted.productLinks } : {}),
        ...(capturedJson.length > 0 ? { captured_json: capturedJson } : {}),
        ...(discoveredApis.length > 0 ? { discovered_apis: discoveredApis } : {}),
        ...(screenshotBase64 ? { screenshot_captured: true, ...(screenshotUploaded ? { screenshot_sent_to_channel: true } : {}), _vision_images: [screenshotBase64] } : {}),
        duration_ms: Date.now() - startTime
      }
    } catch (err) {
      if (page && responseListener) {
        try { page.off('response', responseListener) } catch (_) {}
      }
      if (!keepOpen && page && !page.isClosed()) {
        await page.close().catch(() => {})
        scheduleBrowserIdleClose()
      }
      logger.error(`browse_page failed: ${err.message}`)
      return {
        success: false,
        error: err.message,
        duration_ms: Date.now() - startTime
      }
    }
  },
  validatePublicUrl,
  detectAntiBotBlock,
  searchLinesWithContext,
  closeAllSessions
}
