const axios = require('axios')
const wiki = require('wikipedia')
const { fetchPageText, extractUrls } = require('../summarize')
const { queryOllama } = require('../ollama')
const nodeHealth = require('../nodeHealth')
const logger = require('../../logger')

const SEARXNG_TIMEOUT_MS = 3500
const PAGE_FETCH_TIMEOUT_MS = 1800
const WIKI_TIMEOUT_MS = 1500
const DISTILL_THRESHOLD_CHARS = 12000

function isValidHttpUrl (raw) {
  if (!raw || typeof raw !== 'string') return false
  try {
    const u = new URL(raw.trim())
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname && u.hostname.includes('.'))
  } catch (_) {
    return false
  }
}

function urlToSearchQuery (rawUrl) {
  try {
    const u = new URL(rawUrl)
    for (const param of ['sq', 'q', 'k', 's', 'query', 'search', 'keyword', 'term']) {
      const val = (u.searchParams.get(param) || '').trim()
      if (val.length >= 3) return val.slice(0, 120)
    }
    const slug = decodeURIComponent(u.pathname || '')
      .replace(/\.(html?|php|aspx?|jsp)$/i, '')
      .replace(/^\/(p|dp|gp\/product|product|products|shop|item)\//i, '')
      .replace(/[-_/]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (slug.length >= 4 && !/^(search|browse|index|home|results)$/i.test(slug)) return slug.slice(0, 120)
    return u.hostname.replace(/^www\./i, '')
  } catch (_) {
    return rawUrl
  }
}

/**
 * Primary fast local meta-search via self-hosted SearXNG JSON API.
 * Returns { results, answers, infoboxes } or null if unconfigured/unavailable.
 */
const VALID_TIME_RANGES = new Set(['day', 'week', 'month', 'year'])

function getSearxCandidates () {
  const candidates = []
  const primary = (process.env.SEARXNG_URL || '').trim().replace(/\/+$/, '')
  const fallback = (process.env.SEARXNG_FALLBACK_URL || '').trim().replace(/\/+$/, '')
  if (primary) candidates.push({ id: 'search', label: 'primary', url: primary })
  if (fallback && fallback !== primary) candidates.push({ id: 'search_backup', label: 'backup', url: fallback })
  return candidates
}

async function searchViaSearXNG (query, { category = 'general', timeRange = '' } = {}) {
  const candidates = getSearxCandidates()
  if (candidates.length === 0) return null

  const isImages = category === 'images'
  const isNews = category === 'news'
  const cleanTimeRange = VALID_TIME_RANGES.has(String(timeRange || '').toLowerCase().trim())
    ? String(timeRange).toLowerCase().trim()
    : ''

  for (const candidate of candidates) {
    const cachedOnline = nodeHealth.isOnline(candidate.id)
    if (cachedOnline === false) {
      logger.info(`web_search: Skipping offline SearXNG ${candidate.label} (${candidate.url}) in 0ms`)
      continue
    }

    try {
      const start = Date.now()
      const res = await axios.get(`${candidate.url}/search`, {
        params: {
          q: query,
          format: 'json',
          language: 'en',
          ...(isImages ? { categories: 'images' } : {}),
          ...(isNews ? { categories: 'news' } : {}),
          ...(cleanTimeRange ? { time_range: cleanTimeRange } : {})
        },
        timeout: SEARXNG_TIMEOUT_MS
      })

      const data = res?.data
      if (!data || !Array.isArray(data.results)) continue

      nodeHealth.markStatus(candidate.id, true)

      if (isImages) {
        const seenImg = new Set()
        const images = []
        for (const r of data.results) {
          const imgUrl = (r.img_src || '').trim()
          if (!imgUrl || !/^https?:\/\//i.test(imgUrl) || seenImg.has(imgUrl)) continue
          seenImg.add(imgUrl)
          images.push({
            title: (r.title || 'Image').trim(),
            imageUrl: imgUrl,
            pageUrl: (r.url || '').trim(),
            resolution: r.resolution || ''
          })
          if (images.length >= 8) break
        }
        logger.info(`web_search: SearXNG (${candidate.label}) returned ${images.length} image result(s) in ${Date.now() - start}ms`)
        return { results: [], answers: [], infoboxes: [], images }
      }

      const seen = new Set()
      const results = []
      for (const r of data.results) {
        const link = (r.url || '').trim()
        if (!isValidHttpUrl(link) || seen.has(link)) continue
        seen.add(link)
        results.push({
          title: (r.title || '').trim(),
          link,
          snippet: (r.content || '').trim()
        })
        if (results.length >= 6) break
      }

      const answers = Array.isArray(data.answers) ? data.answers.filter(Boolean).slice(0, 3) : []
      const infoboxes = Array.isArray(data.infoboxes) ? data.infoboxes.slice(0, 2) : []

      if (results.length === 0 && answers.length === 0 && infoboxes.length === 0) {
        continue
      }

      logger.info(`web_search: SearXNG (${candidate.label}) returned ${results.length} results in ${Date.now() - start}ms`)
      return { results, answers, infoboxes }
    } catch (err) {
      nodeHealth.markStatus(candidate.id, false)
      logger.info(`web_search: SearXNG ${candidate.label} unavailable (${err.message}); trying next fallback`)
    }
  }

  return null
}

/**
 * Time-bounded Wikipedia lookup that never stalls the main search path.
 */
async function lookupWikipedia (query) {
  const cleanSearchTerm = query.replace(/https?:\/\/[^\s]+/gi, '').trim()
  if (cleanSearchTerm.length <= 2) return []

  const fetchWiki = async () => {
    const searchRes = await wiki.search(cleanSearchTerm, { limit: 2 }).catch(() => null)
    if (!searchRes || !searchRes.results || searchRes.results.length === 0) return []

    const summaries = await Promise.all(
      searchRes.results.slice(0, 2).map(async (item) => {
        try {
          const page = await wiki.summary(item.title).catch(() => null)
          if (page && page.extract) {
            return {
              source: `Wikipedia: ${page.title} (${page.content_urls?.desktop?.page || item.title})`,
              content: page.extract.substring(0, 1200)
            }
          }
        } catch (e) {}
        return null
      })
    )
    return summaries.filter(Boolean)
  }

  let timer
  try {
    return await Promise.race([
      fetchWiki(),
      new Promise(resolve => {
        timer = setTimeout(() => resolve([]), WIKI_TIMEOUT_MS)
        if (timer.unref) timer.unref()
      })
    ])
  } catch (wikiErr) {
    logger.info(`web_search: Wikipedia lookup skipped: ${wikiErr.message}`)
    return []
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Secondary fallback to Google Search Grounding (Gemini API v1beta) when local URL/Wiki data is insufficient.
 */
async function searchViaGoogleGrounding (query) {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return null

  const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash'
  try {
    logger.info(`web_search: Attempting Google Search Grounding fallback via ${model}...`)
    const res = await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        contents: [{ parts: [{ text: `Search the web for real-time information: ${query}\nProvide a factual breakdown and include specific details, dates, and sources.` }] }],
        tools: [{ googleSearch: {} }]
      },
      { timeout: 15000 }
    )

    const candidate = res.data.candidates?.[0]
    const text = candidate?.content?.parts?.[0]?.text
    if (text && text.trim().length > 0) {
      const chunks = candidate.groundingMetadata?.groundingChunks || []
      const sources = chunks
        .filter(c => c.web?.uri)
        .map(c => `- [${c.web.title || 'Source'}](${c.web.uri})`)
        .slice(0, 5)

      let result = text
      if (sources.length > 0) {
        result += '\n\n**Sources:**\n' + sources.join('\n')
      }
      logger.info(`web_search: Successfully retrieved grounded results via ${model}`)
      return result
    }
  } catch (err) {
    logger.info(`web_search: Google Grounding fallback skipped: ${err.message}`)
  }
  return null
}

module.exports = {
  name: 'web_search',
  description: 'Searches the web (general pages, recent news via type="news", or direct image URLs via type="images") with optional freshness filtering (time_range: "day"|"week"|"month"|"year") and fetches static page text/Wikipedia. For structured live data with keyless public APIs (weather, timezones, exchange rates, crypto, GitHub/npm), prefer http_request first. For JavaScript-rendered SPAs, store locators, dynamic menus, or pages requiring clicks/typing/geolocation, use browse_page instead.',
  schema: {
    query: 'The search query or target URL to investigate.',
    type: {
      type: 'string',
      description: 'Optional search type: "general" (default), "news" (recent news articles), or "images" (returns verified direct image URLs and source links).'
    },
    time_range: {
      type: 'string',
      description: 'Optional freshness filter: "day", "week", "month", or "year" (great for recent news, patches, or releases).'
    }
  },
  execute: async (bot, channel, params, context) => {
    const query = params.query || params.message || params.url || ''
    if (!query) return '[SYSTEM: Error - No search query or URL provided.]'

    const searchType = String(params.type || 'general').toLowerCase().trim()
    const timeRange = String(params.time_range || '').toLowerCase().trim()
    const startTime = Date.now()
    logger.info(`Action: web_search (${searchType}${timeRange ? `, ${timeRange}` : ''}) executing for: "${query}"`)

    if (searchType === 'images') {
      const imgRes = await searchViaSearXNG(query, { category: 'images', timeRange })
      if (imgRes && Array.isArray(imgRes.images) && imgRes.images.length > 0) {
        const formatted = imgRes.images
          .map((img, i) => `${i + 1}. **${img.title}**${img.resolution ? ` (${img.resolution})` : ''}\n   - Image URL: ${img.imageUrl}${img.pageUrl ? `\n   - Source: ${img.pageUrl}` : ''}`)
          .join('\n')
        return `[SYSTEM: Image Search Results for "${query}" (${imgRes.images.length} images found in ${Date.now() - startTime}ms)]:\n\n${formatted}\n\nShare the relevant direct image URLs cleanly with the user.`
      }
      return `[SYSTEM: No direct image results found for "${query}". Try a broader query or use type="general".]`
    }

    const extractedUrls = extractUrls(query)
    const contentSources = []

    // 1. Direct Page Fetching for any explicit URLs (in parallel)
    if (extractedUrls.length > 0) {
      const directPages = await Promise.all(
        extractedUrls.slice(0, 3).map(async (url) => {
          try {
            logger.info(`web_search: Fetching page directly: ${url}`)
            const pageText = await fetchPageText(url, 8000)
            if (pageText && pageText.length > 100) {
              return {
                source: url,
                content: pageText.substring(0, 8000)
              }
            }
          } catch (fetchErr) {
            logger.warn(`web_search: Failed to fetch ${url}: ${fetchErr.message}`)
          }
          return null
        })
      )
      directPages.filter(Boolean).forEach(p => contentSources.push(p))
    }

    // 2. Live Web Search (SearXNG primary -> Puppeteer fallback) + Wikipedia in parallel
    if (contentSources.length === 0) {
      // If direct URL fetch failed (e.g. bot wall/403), convert tracking URLs into a clean slug query
      let effectiveQuery = query
      if (extractedUrls.length > 0) {
        const nonUrlText = extractedUrls.reduce((acc, u) => acc.replace(u, ' '), query).replace(/\s+/g, ' ').trim()
        const slugQuery = urlToSearchQuery(extractedUrls[0])
        effectiveQuery = nonUrlText ? `${nonUrlText} ${slugQuery}`.trim() : slugQuery
        logger.info(`web_search: Direct URL fetch yielded no text; falling back to clean search query: "${effectiveQuery}"`)
      }

      const webSearchPromise = (async () => {
        const localSources = []
        let searchResults = []

        const searx = await searchViaSearXNG(effectiveQuery, {
          category: searchType === 'news' ? 'news' : 'general',
          timeRange
        })
        if (searx) {
          for (const answer of searx.answers) {
            localSources.push({
              source: 'Instant Answer',
              content: typeof answer === 'string' ? answer : JSON.stringify(answer)
            })
          }
          for (const box of searx.infoboxes) {
            if (box.content) {
              localSources.push({
                source: `Infobox: ${box.infobox || effectiveQuery}`,
                content: box.content.substring(0, 1200)
              })
            }
          }
          searchResults = searx.results
        } else {
          try {
            const puppeteerSearch = require('../puppeteerSearch')
            logger.info(`web_search: Launching headless browser search for "${effectiveQuery}"...`)
            searchResults = await puppeteerSearch.performSearch(effectiveQuery) || []
          } catch (pupErr) {
            logger.info(`web_search: Headless browser search skipped: ${pupErr.message}`)
          }
        }

        if (searchResults.length > 0) {
          for (const item of searchResults.slice(0, 6)) {
            if (item.snippet) {
              localSources.push({
                source: `Web Result: ${item.title} (${item.link})`,
                content: item.snippet
              })
            }
          }

          // Fetch full page text for top 2 non-Wikipedia links with a tight timeout
          const pageCandidates = searchResults
            .filter(item => isValidHttpUrl(item.link) && !item.link.includes('wikipedia.org'))
            .slice(0, 2)

          const fetchedPages = await Promise.all(
            pageCandidates.map(async (item) => {
              try {
                const text = await fetchPageText(item.link, PAGE_FETCH_TIMEOUT_MS, false)
                if (text && text.length > 200) {
                  return {
                    source: `Article: ${item.title} (${item.link})`,
                    content: text.substring(0, 2000)
                  }
                }
              } catch (e) {}
              return null
            })
          )
          fetchedPages.filter(Boolean).forEach(p => localSources.push(p))
        }

        return localSources
      })()

      const [webSources, wikiSources] = await Promise.all([
        webSearchPromise,
        lookupWikipedia(query)
      ])

      contentSources.push(...webSources, ...wikiSources)
    }

    // 3. Fallback to Google Grounding if local sources were insufficient
    if (contentSources.length === 0) {
      const grounded = await searchViaGoogleGrounding(query)
      if (grounded) {
        logger.info(`web_search: Completed via Google Grounding in ${Date.now() - startTime}ms`)
        return `[SYSTEM: WEB SEARCH RESULTS (Google Grounding)]\n${grounded}\n\n[INSTRUCTIONS]: Use this real-time information to formulate your answer.`
      }

      return `[SYSTEM: WEB RESEARCH FINDINGS FOR "${query}"]\nNo direct external web pages or articles were retrieved. Rely on deep internal model reasoning to answer the query thoroughly.`
    }

    // 4. Return structured results directly when compact; only distill huge payloads or when requested
    const combinedRaw = contentSources.map(s => `[SOURCE: ${s.source}]\n${s.content}`).join('\n\n---\n\n')
    const needsDistillation = Boolean(params.distill) || combinedRaw.length > DISTILL_THRESHOLD_CHARS

    if (needsDistillation) {
      try {
        logger.info(`web_search: Distilling ${contentSources.length} sources (${combinedRaw.length} chars) via local model...`)
        const distillationPrompt = `Extract the key technical facts, dates, specifications, and details relevant to the query: "${query}" from the retrieved raw sources below.\n\n` +
          `Raw Sources:\n${combinedRaw.substring(0, 8000)}\n\n` +
          'Respond with a concise, factual bulleted summary citing the relevant sources. Do not include conversational filler.'

        const distillRes = await queryOllama('/api/generate', {
          prompt: distillationPrompt,
          think: false,
          options: {
            num_predict: 400,
            temperature: 0.2
          }
        })

        const distilledText = (distillRes?.response || distillRes?.message?.content || '').trim()
        if (distilledText && distilledText.length > 50) {
          logger.info(`web_search: Completed with distillation in ${Date.now() - startTime}ms`)
          const sourceLinks = contentSources.map(s => `- ${s.source}`).join('\n')
          return `[SYSTEM: WEB SEARCH RESULTS (Distilled Knowledge)]\n${distilledText}\n\n[VERIFIED SOURCE URLS]\n${sourceLinks}\n\n[INSTRUCTIONS]: Use this real-time distilled information and the verified source URLs above to formulate your answer.`
        }
      } catch (distillErr) {
        logger.warn(`web_search: Local distillation failed: ${distillErr.message}; using raw extracts`)
      }
    }

    logger.info(`web_search: Completed with ${contentSources.length} sources in ${Date.now() - startTime}ms`)
    return `[SYSTEM: WEB SEARCH RESULTS]\n${combinedRaw.substring(0, 10000)}\n\n[INSTRUCTIONS]: Use this real-time information to formulate your answer.`
  },
  searchViaSearXNG,
  searchViaGoogleGrounding,
  isValidHttpUrl,
  urlToSearchQuery
}
