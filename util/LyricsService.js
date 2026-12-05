const axios = require('axios')
const cheerio = require('cheerio')
const fs = require('fs')
const path = require('path')
const logger = require('../logger')

// Cache directory for lyrics
const CACHE_DIR = path.join(__dirname, '..', '.lyrics_cache')
const CACHE_TTL = 24 * 60 * 60 * 1000 // 24 hours

// Ensure cache directory exists
if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
}

/**
 * Service to fetch song lyrics from public sources.
 * Implementation: Direct API Discovery with Multi-Scraper Fallback.
 * Features: Caching to avoid repeated API calls
 */
class LyricsService {
  constructor () {
    this.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36'
    this.cache = new Map() // In-memory cache for fast access
    this._inFlight = new Map() // Deduplicate concurrent fetches for the same track
  }

  /**
     * Get cache file path for a given song
     */
  getCachePath (title, artist) {
    const key = `${this.normalizeKey(title)}-${this.normalizeKey(artist)}`
    return path.join(CACHE_DIR, `${key}.json`)
  }

  /**
     * Normalize key for cache file naming
     */
  normalizeKey (str) {
    return str.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  }

  /**
     * Check if cached lyrics are still valid
     */
  isCacheValid (cacheFile) {
    try {
      const stats = fs.statSync(cacheFile)
      const now = Date.now()
      return (now - stats.mtimeMs) < CACHE_TTL
    } catch {
      return false
    }
  }

  /**
     * Get lyrics from cache
     */
  getCachedLyrics (title, artist) {
    const cacheFile = this.getCachePath(title, artist)

    // Check in-memory cache first
    const cacheKey = `${title}-${artist}`
    if (this.cache.has(cacheKey)) {
      logger.debug(`LyricsService: Cache hit (in-memory) for ${title} by ${artist}`)
      return this.cache.get(cacheKey)
    }

    // Check file cache
    if (fs.existsSync(cacheFile) && this.isCacheValid(cacheFile)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
        if (cached.formatVersion === 2 && cached.lyrics) {
          logger.debug(`LyricsService: Cache hit (file) for ${title} by ${artist}`)
          // Update in-memory cache
          this.cache.set(cacheKey, cached.lyrics)
          return cached.lyrics
        }
      } catch (err) {
        logger.warn(`LyricsService: Failed to read cache file: ${err.message}`)
      }
    }

    return null
  }

  /**
     * Save lyrics to cache
     */
  saveToCache (title, artist, lyrics) {
    const cacheFile = this.getCachePath(title, artist)
    const cacheKey = `${title}-${artist}`

    try {
      const data = {
        lyrics,
        formatVersion: 2,
        timestamp: Date.now(),
        ttl: CACHE_TTL
      }
      fs.writeFileSync(cacheFile, JSON.stringify(data, null, 2), 'utf8')
      this.cache.set(cacheKey, lyrics)
      logger.debug(`LyricsService: Saved to cache for ${title} by ${artist}`)
    } catch (err) {
      logger.warn(`LyricsService: Failed to save to cache: ${err.message}`)
    }
  }

  /**
     * Clear cache for a specific song or all cache
     */
  clearCache (title, artist) {
    if (title && artist) {
      const cacheFile = this.getCachePath(title, artist)
      if (fs.existsSync(cacheFile)) {
        fs.unlinkSync(cacheFile)
        logger.info(`LyricsService: Cleared cache for ${title} by ${artist}`)
      }
    } else {
      // Clear all cache
      try {
        if (fs.existsSync(CACHE_DIR)) {
          fs.readdirSync(CACHE_DIR).forEach(file => {
            fs.unlinkSync(path.join(CACHE_DIR, file))
          })
          logger.info('LyricsService: Cleared all cache files')
        }
      } catch (err) {
        logger.warn(`LyricsService: Failed to clear cache: ${err.message}`)
      }
    }
    // Clear in-memory cache
    this.cache.clear()
  }

  /**
     * Fetch lyrics for a given track title and channel/artist.
     * @param {string} title
     * @param {string} artist
     * @returns {Promise<string|null>}
     */
  async fetchLyrics (title, artist) {
    if (!title) return null

    // Priority 0: Check cache first (fastest path)
    const cachedLyrics = this.getCachedLyrics(title, artist)
    if (cachedLyrics) return cachedLyrics

    const inFlightKey = `${this.normalizeKey(title)}-${this.normalizeKey(artist || '')}`
    if (this._inFlight.has(inFlightKey)) {
      return this._inFlight.get(inFlightKey)
    }

    const promise = this._fetchLyricsUncached(title, artist).finally(() => {
      this._inFlight.delete(inFlightKey)
    })
    this._inFlight.set(inFlightKey, promise)
    return promise
  }

  async _fetchLyricsUncached (title, artist) {
    // Clean query: Remove common YouTube clutter and specific punctuation
    const cleanTitle = title.replace(/\(.*?\)|\[.*?\]/g, '').replace(/[!?]/g, '').trim()
    const cleanArtist = (artist || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim()

    // Build ordered query candidates: if title already contains "Artist - Track", try cleanTitle first
    const querySet = new Set()
    if (cleanTitle.includes(' - ')) {
      querySet.add(cleanTitle)
      if (cleanArtist) querySet.add(`${cleanTitle} ${cleanArtist}`.trim())
    } else {
      if (cleanArtist) querySet.add(`${cleanTitle} ${cleanArtist}`.trim())
      querySet.add(cleanTitle)
    }
    const queries = [...querySet].filter(Boolean)

    for (const query of queries) {
      try {
        // Priority 1: LRCLIB open JSON API (fast, no bot blocking)
        let lyrics = await this.discoveryViaLRCLIB(query)
        if (lyrics) {
          this.saveToCache(title, artist, lyrics)
          return lyrics
        }

        // Priority 2: lyrics.ovh JSON API
        lyrics = await this.discoveryViaLyricsOvh(cleanTitle, cleanArtist)
        if (lyrics) {
          this.saveToCache(title, artist, lyrics)
          return lyrics
        }

        // Priority 3: Direct Genius Search API
        lyrics = await this.discoveryviaGeniusAPI(query)
        if (lyrics) {
          // Cache the lyrics before returning
          this.saveToCache(title, artist, lyrics)
          return lyrics
        }

        // Priority 4: AnimeSongLyrics (Specialized fallback for Anime)
        const animeUrl = await this.findUrlViaGoogle(query, 'animesonglyrics.com')
        if (animeUrl) {
          lyrics = await this.extractFromAnimeSongLyrics(animeUrl)
          if (lyrics) {
            this.saveToCache(title, artist, lyrics)
            return lyrics
          }
        }

        // Priority 5: Google/Bing Search Scraper (Backup Discovery for Genius)
        const geniusUrl = await this.findUrlViaGoogle(query, 'genius.com')
        if (geniusUrl) {
          lyrics = await this.extractFromGenius(geniusUrl)
          if (lyrics) {
            this.saveToCache(title, artist, lyrics)
            return lyrics
          }
        }

        // Priority 6: AZLyrics Fallback
        const azUrl = await this.findUrlViaGoogle(query, 'azlyrics.com')
        if (azUrl) {
          lyrics = await this.extractFromAZLyrics(azUrl)
          if (lyrics) {
            this.saveToCache(title, artist, lyrics)
            return lyrics
          }
        }
      } catch (err) {
        logger.warn(`LyricsService: Sub-query attempt failed for "${query}": ${err.message}`)
        continue
      }
    }

    logger.warn(`LyricsService: All sources failed for "${cleanTitle}"`)
    return null
  }

  /**
     * Use LRCLIB's open JSON API for fast, clean lyrics without scraping blocks.
     */
  async discoveryViaLRCLIB (query) {
    try {
      const response = await axios.get('https://lrclib.net/api/search', {
        params: { q: query },
        headers: { 'User-Agent': 'SkynetBot/1.0' },
        timeout: 5000
      })

      const results = Array.isArray(response.data) ? response.data : []
      const candidates = results
        .filter(r => (r.plainLyrics && r.plainLyrics.trim()) || (r.syncedLyrics && r.syncedLyrics.trim()))
        .slice(0, 5)

      if (candidates.length === 0) return null

      let hit = candidates[0]
      if (candidates.length > 1) {
        try {
          const gatekeeper = require('./System1Gatekeeper')
          const state = `Requested song lyrics: "${query}"\n\nCandidates:\n` +
            candidates.map((c, i) => `[${i}] ${c.artistName || 'Unknown'} - ${c.trackName || 'Unknown'} (Album: ${c.albumName || 'Unknown'})`).join('\n')
          const criteria = {}
          candidates.forEach((c, i) => {
            criteria[String(i)] = `Candidate ${i} (${c.artistName} - ${c.trackName}) is the exact original song requested.`
          })
          const s1 = await gatekeeper.client.systemOne({
            state,
            timeout: 10000,
            questions: {
              best: {
                type: 'choice',
                instructions: 'Which candidate is the exact original song requested (not a cover, instrumental, karaoke, or remix unless requested)?',
                criteria
              }
            }
          })
          const idx = parseInt(s1?.answers?.best?.choice, 10)
          if (!Number.isNaN(idx) && candidates[idx]) {
            hit = candidates[idx]
          }
        } catch (_) {}
      }

      logger.info(`LyricsService: Found LRCLIB hit: ${hit.artistName} - ${hit.trackName}`)
      const raw = (hit.plainLyrics && hit.plainLyrics.trim())
        ? hit.plainLyrics.trim()
        : hit.syncedLyrics.replace(/\[\d{2}:\d{2}(?:\.\d{2,3})?\]\s*/g, '').trim()

      return await this.sanitizeLyrics(raw)
    } catch (err) {
      logger.warn(`LyricsService: LRCLIB search failed: ${err.message}`)
      return null
    }
  }

  /**
     * Use lyrics.ovh JSON API as a secondary structured fallback.
     */
  async discoveryViaLyricsOvh (cleanTitle, cleanArtist) {
    let artistName = cleanArtist
    let trackName = cleanTitle

    if (cleanTitle.includes(' - ')) {
      const parts = cleanTitle.split(' - ')
      artistName = parts[0].trim()
      trackName = parts.slice(1).join(' - ').trim()
    }

    if (!artistName || !trackName) return null

    try {
      const url = `https://api.lyrics.ovh/v1/${encodeURIComponent(artistName)}/${encodeURIComponent(trackName)}`
      const response = await axios.get(url, { timeout: 5000 })
      const lyrics = response.data?.lyrics?.trim()
      if (lyrics) {
        logger.info(`LyricsService: Found lyrics.ovh hit: ${artistName} - ${trackName}`)
        return await this.sanitizeLyrics(lyrics)
      }
      return null
    } catch (_) {
      return null
    }
  }

  /**
     * Use Genius's internal search API for reliable discovery.
     */
  async discoveryviaGeniusAPI (query) {
    try {
      const searchUrl = `https://genius.com/api/search/multi?q=${encodeURIComponent(query)}`
      const response = await axios.get(searchUrl, {
        headers: { 'User-Agent': this.userAgent, Accept: 'application/json' },
        timeout: 5000
      })

      const sections = response.data?.response?.sections || []
      const topHit = sections.find(s => s.type === 'top_hit')?.hits?.[0]?.result
      const songHit = sections.find(s => s.type === 'song')?.hits?.[0]?.result

      const bestHit = topHit?.url?.includes('/lyrics') ? topHit : songHit

      if (bestHit && bestHit.url) {
        logger.info(`LyricsService: Found Genius API hit: ${bestHit.full_title}`)
        return await this.extractFromGenius(bestHit.url)
      }
      return null
    } catch (err) {
      logger.warn(`LyricsService: Genius API search failed: ${err.message}`)
      return null
    }
  }

  /**
     * Fallback: Search DuckDuckGo / Bing to find a specific website's URL.
     */
  async findUrlViaGoogle (query, domain) {
    const regex = new RegExp(`https://(?:www\\.)?${domain.replace(/\./g, '\\.')}/[^"\\s<>]{5,100}`, 'g')
    const searchEngines = [
      `https://duckduckgo.com/html/?q=${encodeURIComponent(`${query} site:${domain}`)}`,
      `https://www.bing.com/search?q=${encodeURIComponent(`${query} site:${domain}`)}`
    ]

    for (const searchUrl of searchEngines) {
      try {
        const response = await axios.get(searchUrl, {
          headers: { 'User-Agent': this.userAgent },
          timeout: 5000
        })
        if (response.status === 200 && typeof response.data === 'string') {
          const matches = response.data.match(regex)
          if (matches && matches.length > 0) {
            return matches[0].split(/[">]/)[0]
          }
        }
      } catch (_) {}
    }

    return null
  }

  /**
     * Extract lyrics from Genius.com.
     */
  async extractFromGenius (url) {
    try {
      const response = await axios.get(url, { headers: { 'User-Agent': this.userAgent } })
      const $ = cheerio.load(response.data)

      let lyrics = ''

      // Container 1: Modern dynamic layout
      $('[data-lyrics-container="true"]').each((i, el) => {
        $(el).find('br').replaceWith('\n')
        lyrics += $(el).text() + '\n\n'
      })

      // Container 2: Legacy layout
      if (!lyrics.trim()) {
        lyrics = $('.lyrics').text()
      }

      return await this.sanitizeLyrics(lyrics)
    } catch (err) {
      return null
    }
  }

  /**
     * Extract lyrics from AZLyrics.com.
     */
  async extractFromAZLyrics (url) {
    try {
      const response = await axios.get(url, { headers: { 'User-Agent': this.userAgent } })
      const $ = cheerio.load(response.data)

      // AZLyrics puts lyrics in a div with no class/id, usually preceded by a certain comment
      let lyrics = ''
      $('div.col-xs-12.col-lg-8 div').each((i, el) => {
        const text = $(el).text().trim()
        // Check if this looks like the lyrics block (long text, no class)
        if (text.length > 100 && !$(el).attr('class') && !$(el).attr('id')) {
          lyrics = $(el).html().replace(/<br>/g, '\n').replace(/<[^>]*>/g, '').trim()
        }
      })

      return await this.sanitizeLyrics(lyrics)
    } catch (err) {
      return null
    }
  }

  /**
     * Extract lyrics from AnimeSongLyrics.com (Romaji focus).
     */
  async extractFromAnimeSongLyrics (url) {
    try {
      const response = await axios.get(url, { headers: { 'User-Agent': this.userAgent } })
      const $ = cheerio.load(response.data)

      // Prefer Romaji column if it exists, otherwise the main lyrics body
      let lyrics = $('.romaji').text()
      if (!lyrics.trim()) {
        lyrics = $('#lyrics-body').text()
      }
      if (!lyrics.trim()) {
        lyrics = $('.lyrics').text()
      }

      return await this.sanitizeLyrics(lyrics)
    } catch (err) {
      return null
    }
  }

  /**
     * Clean up formatting and remove technical tags.
     */
  async sanitizeLyrics (text) {
    if (!text || !text.trim()) return null

    // Stage 1: Fast Regex Pre-Filter (Genius Specific Metadata)
    let cleaned = text
      .replace(/\d+\s+Contributors.*?Lyrics/is, '') // Strip "XX Contributors... Lyrics" header
      .replace(/\n{3,}/g, '\n\n') // Normalize repeats
      .replace(/^\n+|\n+$/g, '')
      .trim()

    // Stage 2: AI Refinement & Formatting Pass
    try {
      const aiCleaned = await this.cleanLyricsWithAI(cleaned)
      if (aiCleaned && aiCleaned.length > 50) {
        cleaned = aiCleaned
      }
    } catch (err) {
      logger.warn(`LyricsService: AI cleaning failed, using regex fallback: ${err.message}`)
    }

    return cleaned
  }

  /**
     * Use LLM (via ollama.js) to strip metadata and format lyrics cleanly into stanzas.
     */
  async cleanLyricsWithAI (text) {
    try {
      const { queryOllama } = require('./ollama')

      const prompt = `Below is raw song lyrics text (which may lack stanza breaks, have messy line wraps, or contain website metadata).

CLEANING & FORMATTING RULES:
1. Return ONLY the formatted song lyrics — no intro, no outro, no commentary.
2. Strip all platform metadata, contributor credits, "Read More", and song descriptions/trivia.
3. Group lines into natural stanzas (verses, choruses, bridges, outros) separated by a single blank line.
4. Use clean bold section headers like **Chorus**, **Verse 1**, **Bridge** where appropriate so it reads clearly in Discord.
5. Fix obvious capitalization/line-break/punctuation glitches while faithfully preserving the original words, slang, and meaning.
6. If the text appears to be entirely metadata/description with no lyrics, return an empty string.

RAW TEXT:
${text.substring(0, 8000)}`

      let timeoutId
      const timeoutPromise = new Promise((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(new Error('AI formatting timed out after 8000ms')), 8000)
        if (timeoutId.unref) timeoutId.unref()
      })

      try {
        const result = await Promise.race([
          queryOllama('/api/generate', { prompt, think: false }, 0),
          timeoutPromise
        ])
        return result?.response?.trim() || null
      } finally {
        clearTimeout(timeoutId)
      }
    } catch (err) {
      logger.warn(`LyricsService: AI cleaning failed: ${err.message}`)
      return text // Return regex-cleaned text as fallback
    }
  }
}

module.exports = new LyricsService()
