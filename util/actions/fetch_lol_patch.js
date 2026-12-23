const axios = require('axios')
const { queryOllama } = require('../ollama')
const stateStore = require('../StateStore')
const logger = require('../../logger')

const RIOT_PATCH_INDEX_URL = 'https://www.leagueoflegends.com/en-us/news/tags/patch-notes/'
const RIOT_BASE_URL = 'https://www.leagueoflegends.com'
const HTTP_TIMEOUT_MS = 12000
const MAX_NOTES_CHARS = 18000

const HTTP_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9'
}

function decodeHtmlEntities (str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(parseInt(num, 10)))
}

function htmlToStructuredText (html) {
  if (!html) return ''
  const text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/gi, '\n## $1\n')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<(?:p|div|br|tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')

  return decodeHtmlEntities(text)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function parseLatestPatchFromIndex (indexHtml) {
  if (!indexHtml || typeof indexHtml !== 'string') return null
  const regex = /\/en-us\/news\/game-updates\/(?:league-of-legends-)?patch-(\d{1,2})-(\d{1,2})-notes(?:\/)?/gi
  let match
  while ((match = regex.exec(indexHtml)) !== null) {
    const rawPath = match[0].replace(/\/+$/, '')
    const major = parseInt(match[1], 10)
    const minor = parseInt(match[2], 10)
    if (Number.isNaN(major) || Number.isNaN(minor)) continue
    return {
      patch: `${major}.${minor}`,
      url: `${RIOT_BASE_URL}${rawPath}/`
    }
  }
  return null
}

function extractPatchPageData (pageHtml, fallbackPatch) {
  let title = `League of Legends Patch ${fallbackPatch} Notes`
  let publishedDate = ''
  let image = ''
  let bodyText = ''

  const nextDataMatch = String(pageHtml || '').match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i)
  if (nextDataMatch) {
    try {
      const parsed = JSON.parse(nextDataMatch[1])
      const page = parsed?.props?.pageProps?.page
      if (page) {
        if (page.title) title = String(page.title).trim()
        if (page.displayedPublishDate) publishedDate = String(page.displayedPublishDate).trim()
        const metaImg = typeof page.metaImage === 'string' ? page.metaImage : page.metaImage?.url
        if (metaImg && /^https?:\/\//i.test(metaImg)) image = metaImg

        const blades = Array.isArray(page.blades) ? page.blades : []
        const richBlade = blades.find(b => b?.type === 'patchNotesRichText') ||
          blades.find(b => b?.richText?.body)
        if (richBlade?.richText?.body) {
          bodyText = htmlToStructuredText(richBlade.richText.body)
        }
      }
    } catch (err) {
      logger.warn(`fetch_lol_patch: Failed to parse __NEXT_DATA__: ${err.message}`)
    }
  }

  if (!bodyText) {
    bodyText = htmlToStructuredText(pageHtml)
  }

  let liveDate = ''
  const liveMatch = bodyText.slice(0, 2500).match(/(?:will be available|goes live|launches|releases?)\s+(?:on\s+)?((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4})/i)
  if (liveMatch) {
    liveDate = formatPublishDate(liveMatch[1])
  }

  return { title, publishedDate, liveDate, image, bodyText }
}

function formatPublishDate (isoDate) {
  if (!isoDate) return ''
  const d = new Date(isoDate)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC'
  })
}

async function summarizeOfficialPatchNotes ({ patch, title, url, publishedDate, liveDate, bodyText }) {
  const truncatedNotes = bodyText.slice(0, MAX_NOTES_CHARS)
  const systemPrompt = 'You are an expert League of Legends patch notes editor writing a clean, scannable Discord embed digest. Output ONLY clean Discord Markdown (no preamble, no meta-commentary, no raw HTML).'
  const userPrompt = [
    `Summarize the official **${title}** (Patch ${patch}) below into a tight, well-structured Discord digest.`,
    '',
    'Requirements:',
    '- Use ONLY facts present in the official patch notes below. Never invent changes or reference other patches.',
    '- Keep the total length between 900 and 1,800 characters so it reads cleanly in a Discord embed.',
    '- Use these sections (omit any section that has no changes in this patch):',
    '  **Highlights** (2–4 short bullets for major system, map, mode, or ranked changes)',
    '  **Champion Buffs** (concise bullets: `• **Champion** — key change`)',
    '  **Champion Nerfs** (concise bullets: `• **Champion** — key change`)',
    '  **Adjustments & Items** (concise bullets for midscopes, adjustments, items, or ARAM/Arena)',
    '- Do NOT include intro greetings, author signatures, or skin release dates unless major.',
    '',
    'OFFICIAL PATCH NOTES:',
    truncatedNotes
  ].join('\n')

  const postedLabel = formatPublishDate(publishedDate)
  const dateHeader = liveDate
    ? `📅 **Patch Live:** ${liveDate}\n\n`
    : (postedLabel ? `📅 **Patch Notes Posted:** ${postedLabel}\n\n` : '')

  try {
    const res = await queryOllama('/api/chat', {
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      think: false,
      options: {
        temperature: 0.2,
        num_predict: 900
      }
    })
    const content = (res?.message?.content || res?.response || '').trim()
    if (content.length >= 80) {
      return `${dateHeader}${content}\n\n🔗 [Read Full Official Patch ${patch} Notes](${url})`
    }
  } catch (err) {
    logger.warn(`fetch_lol_patch: LLM summarization failed (${err.message}); using structured fallback`)
  }

  // Structured fallback if LLM is unavailable
  const fallbackLines = bodyText
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0)
    .slice(0, 18)
    .join('\n')
    .slice(0, 1400)

  return `${dateHeader}${fallbackLines}\n\n🔗 [Read Full Official Patch ${patch} Notes](${url})`
}

module.exports = {
  name: 'fetch_lol_patch',
  description: 'Fetches the latest official League of Legends patch notes directly from leagueoflegends.com, compares against an optional baseline state key, and produces a clean Discord-ready summary when a new patch is live.',
  schema: {
    baseline_key: 'string (optional) — operational state key storing the last announced patch (e.g. "lol_patch_baseline")',
    baseline: 'string (optional) — explicit baseline patch string to compare against (e.g. "26.24")',
    force: 'boolean (optional) — if true, always fetch and summarize even if the patch matches baseline'
  },
  execute: async (bot, channel, params = {}) => {
    const indexRes = await axios.get(RIOT_PATCH_INDEX_URL, {
      headers: HTTP_HEADERS,
      timeout: HTTP_TIMEOUT_MS
    })

    const latest = parseLatestPatchFromIndex(indexRes?.data)
    if (!latest) {
      throw new Error('Could not locate any official League of Legends patch notes on Riot index page.')
    }

    let baseline = params.baseline ? String(params.baseline).trim() : null
    if (!baseline && params.baseline_key) {
      const stored = stateStore.get(String(params.baseline_key).trim())
      if (stored !== null && stored !== undefined) baseline = String(stored).trim()
    }

    const hasChanged = Boolean(params.force) || !baseline || baseline !== latest.patch
    if (!hasChanged) {
      logger.info(`fetch_lol_patch: Official live patch is still ${latest.patch} (matches baseline); skipping summarization.`)
      return {
        success: true,
        patch: latest.patch,
        url: latest.url,
        baseline,
        hasChanged: false,
        title: `League of Legends Patch ${latest.patch} Notes`,
        summary: '',
        image: ''
      }
    }

    logger.info(`fetch_lol_patch: New official LoL patch detected (${baseline || 'none'} -> ${latest.patch}); fetching ${latest.url}`)
    const pageRes = await axios.get(latest.url, {
      headers: HTTP_HEADERS,
      timeout: HTTP_TIMEOUT_MS
    })

    const { title, publishedDate, liveDate, image, bodyText } = extractPatchPageData(pageRes?.data, latest.patch)
    if (!bodyText || bodyText.length < 100) {
      throw new Error(`Official patch page ${latest.url} returned insufficient content (${bodyText.length} chars).`)
    }

    const summary = await summarizeOfficialPatchNotes({
      patch: latest.patch,
      title,
      url: latest.url,
      publishedDate,
      liveDate,
      bodyText
    })

    return {
      success: true,
      patch: latest.patch,
      title,
      url: latest.url,
      image,
      publishedDate,
      baseline,
      hasChanged: true,
      summary
    }
  },
  parseLatestPatchFromIndex,
  extractPatchPageData,
  htmlToStructuredText
}
