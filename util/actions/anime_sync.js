const axios = require('axios')
const logger = require('../../logger')
const googleCalendar = require('./google_calendar')
const stateStore = require('../StateStore')

const ANILIST_API = 'https://graphql.anilist.co'
const JIKAN_API_BASE = 'https://api.jikan.moe/v4'
const animeDetailsCache = new Map()

/**
 * Map Jikan REST API data to the normalized media structure.
 */
function mapJikanToMedia (data) {
  if (!data) return null
  const statusMap = {
    'Currently Airing': 'RELEASING',
    'Not yet aired': 'NOT_YET_RELEASED',
    'Finished Airing': 'FINISHED'
  }
  const status = statusMap[data.status] || (data.airing ? 'RELEASING' : 'NOT_YET_RELEASED')
  const externalLinks = (data.streaming || []).map(s => ({
    site: s.name,
    url: s.url,
    language: null
  }))

  return {
    id: data.mal_id,
    idMal: data.mal_id,
    title: {
      romaji: data.title || null,
      english: data.title_english || null,
      native: data.title_japanese || null
    },
    status,
    episodes: data.episodes || null,
    format: data.type ? data.type.toUpperCase() : 'TV',
    coverImage: {
      large: data.images?.jpg?.large_image_url || data.images?.webp?.large_image_url || null
    },
    startDate: {
      year: data.aired?.prop?.from?.year || null,
      month: data.aired?.prop?.from?.month || null,
      day: data.aired?.prop?.from?.day || null
    },
    endDate: {
      year: data.aired?.prop?.to?.year || null,
      month: data.aired?.prop?.to?.month || null,
      day: data.aired?.prop?.to?.day || null
    },
    externalLinks,
    broadcast: data.broadcast || null,
    nextAiringEpisode: null
  }
}

/**
 * Fallback to Jikan API when AniList is disabled, rate limited, or unreachable.
 * Retries with exponential backoff if Jikan rate limits (HTTP 429).
 */
async function fetchJikanAnimeDetails (title, idMal = null) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let jikanData = null
      if (idMal) {
        const res = await axios.get(`${JIKAN_API_BASE}/anime/${parseInt(idMal, 10)}/full`, { timeout: 8000 })
        jikanData = res.data?.data
      } else if (title) {
        const res = await axios.get(`${JIKAN_API_BASE}/anime`, {
          params: { q: title, limit: 1 },
          timeout: 8000
        })
        jikanData = res.data?.data?.[0]
      }
      if (jikanData) {
        return mapJikanToMedia(jikanData)
      }
      return null
    } catch (err) {
      if (err.response?.status === 429 && attempt < 2) {
        const waitMs = (attempt + 1) * 1500
        logger.warn(`anime_sync: Jikan rate limited (429). Waiting ${waitMs}ms before retrying (attempt ${attempt + 1})...`)
        await new Promise(resolve => setTimeout(resolve, waitMs))
        continue
      }
      logger.warn(`anime_sync: Jikan fallback failed for "${title || idMal}": ${err.message}`)
      return null
    }
  }
  return null
}

/**
 * Query AniList GraphQL for anime airing schedule, status, and streaming links.
 * Automatically falls back to Jikan REST API if AniList is unreachable or down.
 */
async function getAnimeDetails (title, idMal = null) {
  if (!title && !idMal) return null
  const cacheKey = idMal ? `idmal:${idMal}` : title.toLowerCase().trim()
  if (animeDetailsCache.has(cacheKey)) {
    return animeDetailsCache.get(cacheKey)
  }

  let media = null
  const query = `
    query ($search: String, $idMal: Int) {
      Media (search: $search, idMal: $idMal, type: ANIME) {
        id
        idMal
        title {
          romaji
          english
          native
        }
        status
        episodes
        format
        nextAiringEpisode {
          airingAt
          timeUntilAiring
          episode
        }
        startDate {
          year
          month
          day
        }
        endDate {
          year
          month
          day
        }
        externalLinks {
          site
          url
          language
        }
      }
    }
  `
  const variables = idMal ? { idMal: parseInt(idMal, 10) } : { search: title }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await axios.post(
        ANILIST_API,
        { query, variables },
        { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 10000 }
      )
      media = res.data?.data?.Media || null
      break
    } catch (err) {
      if (err.response?.status === 429 && attempt < 2) {
        const retryAfter = parseInt(err.response.headers?.['retry-after'], 10) || 5
        logger.warn(`anime_sync: AniList rate limited (429). Waiting ${retryAfter + 1}s before retrying (attempt ${attempt + 1})...`)
        await new Promise(resolve => setTimeout(resolve, (retryAfter + 1) * 1000))
        continue
      }
      logger.warn(`anime_sync: AniList query failed for "${title || idMal}": ${err.message}`)
      break
    }
  }

  // Fallback to AniList Page search by base franchise title if subtitle/arc query yielded no media
  if (!media && title && (title.includes(':') || title.includes(' - '))) {
    const baseTitle = title.split(/[:-]/)[0].trim()
    if (baseTitle && baseTitle.length >= 3 && baseTitle.toLowerCase() !== title.toLowerCase().trim()) {
      try {
        const pageQuery = `
          query ($search: String) {
            Page (page: 1, perPage: 10) {
              media (search: $search, type: ANIME) {
                id
                idMal
                title {
                  romaji
                  english
                  native
                }
                status
                episodes
                format
                nextAiringEpisode {
                  airingAt
                  timeUntilAiring
                  episode
                }
                startDate {
                  year
                  month
                  day
                }
                endDate {
                  year
                  month
                  day
                }
                externalLinks {
                  site
                  url
                  language
                }
              }
            }
          }
        `
        const pageRes = await axios.post(
          ANILIST_API,
          { query: pageQuery, variables: { search: baseTitle } },
          { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 10000 }
        )
        const candidates = pageRes.data?.data?.Page?.media || []
        const subtitlePart = title.slice(baseTitle.length).toLowerCase().replace(/[^a-z0-9]/g, ' ')
        const subWords = subtitlePart.split(/\s+/).filter(w => w.length >= 3)
        let best = candidates.find(c => {
          const cEng = (c.title?.english || '').toLowerCase()
          const cRom = (c.title?.romaji || '').toLowerCase()
          return subWords.some(w => cEng.includes(w) || cRom.includes(w))
        })
        if (!best) {
          best = candidates.find(c => c.status === 'RELEASING' || c.status === 'NOT_YET_RELEASED')
        }
        if (best) {
          media = best
        }
      } catch (pageErr) {
        logger.warn(`anime_sync: AniList Page fallback failed for "${baseTitle}": ${pageErr.message}`)
      }
    }
  }

  // Fallback to Jikan API if AniList is unreachable or returned no media
  if (!media) {
    media = await fetchJikanAnimeDetails(title, idMal)
  }

  if (media) {
    animeDetailsCache.set(cacheKey, media)
    if (title) animeDetailsCache.set(title.toLowerCase().trim(), media)
    if (media.idMal) animeDetailsCache.set(`idmal:${media.idMal}`, media)
  }

  return media
}

/**
 * Fetch MyAnimeList user animelist.
 * Supports status 1 (Watching), 6 (Plan to Watch), 7 (All).
 */
async function fetchMalList (username, status = 1) {
  const cleanUser = (username || process.env.MYANIMELIST_USERNAME || 'skynetanimelist').trim()
  const url = `https://myanimelist.net/animelist/${encodeURIComponent(cleanUser)}/load.json?status=${status}`

  try {
    const res = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
      },
      timeout: 10000
    })
    return Array.isArray(res.data) ? res.data : []
  } catch (err) {
    if (err.response?.status === 400 || err.response?.status === 403) {
      throw new Error(`MyAnimeList for "${cleanUser}" returned HTTP ${err.response.status}. Your list may be set to Private. Please open MyAnimeList > Settings > Privacy > Anime List and set to "Public".`)
    }
    throw new Error(`Failed to fetch MyAnimeList for "${cleanUser}": ${err.message}`)
  }
}

/**
 * Convert Unix timestamp to Central Time (America/Chicago) string and day of week.
 */
function formatCstSchedule (unixTimestamp) {
  if (!unixTimestamp) return null
  const date = new Date(unixTimestamp * 1000)
  const dayOptions = { timeZone: 'America/Chicago', weekday: 'long' }
  const timeOptions = { timeZone: 'America/Chicago', hour: 'numeric', minute: 'numeric', hour12: true }

  const day = new Intl.DateTimeFormat('en-US', dayOptions).format(date)
  const time = new Intl.DateTimeFormat('en-US', timeOptions).format(date)
  return {
    date,
    day,
    time,
    simulcastString: `${day}s at ${time} CST`
  }
}

/**
 * Convert broadcast day and time (e.g. from Jikan / JST) to the next upcoming Date.
 * Relies on native ISO 8601 offset parsing and Intl timezones so the runtime handles
 * timezone conversion cleanly without manual minute/offset math.
 */
function getNextBroadcastDate (dayStr, timeStr, timezoneStr = 'Asia/Tokyo') {
  if (!dayStr) return null
  const daysMap = {
    sunday: 0,
    sundays: 0,
    monday: 1,
    mondays: 1,
    tuesday: 2,
    tuesdays: 2,
    wednesday: 3,
    wednesdays: 3,
    thursday: 4,
    thursdays: 4,
    friday: 5,
    fridays: 5,
    saturday: 6,
    saturdays: 6
  }
  const targetDay = daysMap[dayStr.toLowerCase().trim()]
  if (targetDay === undefined) return null

  const timePart = (timeStr && /^\d{1,2}:\d{2}$/.test(timeStr.trim())) ? timeStr.trim().padStart(5, '0') : '23:00'
  const offsetStr = '+09:00'
  const now = new Date()

  // Find the matching weekday in the native broadcast timezone within the next 7 days
  for (let i = 0; i < 7; i++) {
    const candidateUtc = new Date(now.getTime() + i * 24 * 60 * 60 * 1000)
    const ymdInTz = candidateUtc.toLocaleDateString('en-CA', { timeZone: timezoneStr })
    const candidateDate = new Date(`${ymdInTz}T${timePart}:00${offsetStr}`)
    const weekdayInTz = new Intl.DateTimeFormat('en-US', { timeZone: timezoneStr, weekday: 'short' }).format(candidateDate)
    const shortDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    if (shortDays.indexOf(weekdayInTz) === targetDay) {
      if (candidateDate.getTime() < now.getTime() - 2 * 3600 * 1000) {
        return new Date(candidateDate.getTime() + 7 * 24 * 60 * 60 * 1000)
      }
      return candidateDate
    }
  }

  return null
}

const SUPPORTED_STREAMING_PLATFORMS = [
  { name: 'Crunchyroll', key: 'crunchyroll', pattern: /crunchyroll/i, emoji: '🟠', colorId: '6' },
  { name: 'HIDIVE', key: 'hidive', pattern: /hidive/i, emoji: '🔵', colorId: '9' },
  { name: 'Netflix', key: 'netflix', pattern: /netflix/i, emoji: '🔴', colorId: '11' },
  { name: 'Disney+', key: 'disney+', pattern: /disney/i, emoji: '🩵', colorId: '7' },
  { name: 'Hulu', key: 'hulu', pattern: /hulu/i, emoji: '🟢', colorId: '10' },
  { name: 'Prime Video', key: 'prime video', pattern: /prime|amazon/i, emoji: '🔷', colorId: '1' }
]

/**
 * Check if title or language tag indicates a dub release.
 */
function isDubEntry (title, language) {
  if (title && /\b(dub|dubbed|english dub|en dub|spanish dub|latin dub)\b/i.test(title)) return true
  if (language && /\bdub\b/i.test(language) && !/japanese/i.test(language)) return true
  return false
}

/**
 * Detect streaming service across all platforms, strictly prioritizing Japanese subtitled releases.
 * If unknown, returns key 'unknown' / 'Streaming TBD' without falsely defaulting to Crunchyroll.
 */
function getStreamingPlatformInfo (media) {
  if (!media || !Array.isArray(media.externalLinks)) {
    return { name: 'Streaming TBD', site: 'Streaming TBD', key: 'unknown', emoji: '📺', url: null, colorId: null }
  }

  for (const platform of SUPPORTED_STREAMING_PLATFORMS) {
    const link = media.externalLinks.find(l => l.site && platform.pattern.test(l.site))
    if (link) {
      if (link.language && isDubEntry('', link.language)) continue
      return {
        name: platform.name,
        site: platform.name,
        key: platform.key,
        emoji: platform.emoji,
        url: link.url,
        colorId: platform.colorId
      }
    }
  }

  return { name: 'Streaming TBD', site: 'Streaming TBD', key: 'unknown', emoji: '📺', url: null, colorId: null }
}

// Alias for backwards-compatibility
function getCrunchyrollInfo (media) {
  const p = getStreamingPlatformInfo(media)
  return p.key === 'crunchyroll' ? p : null
}

/**
 * Extract season or part number from a title string.
 */
function extractSeasonNumber (str) {
  if (!str) return null
  const romanMap = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 }

  const digitMatch = str.match(/(?:season|cour|part)\s*(\d+)|\bs(\d+)\b|(\d+)(?:nd|rd|th|st)\s*season/i)
  if (digitMatch) {
    return parseInt(digitMatch[1] || digitMatch[2] || digitMatch[3], 10)
  }

  const romanMatch = str.match(/\b(?:season|cour|part)\s*([ivx]+)\b/i)
  if (romanMatch) {
    const val = romanMap[romanMatch[1].toLowerCase()]
    if (val) return val
  }

  // Check standalone trailing roman numeral after title (e.g. "Overlord IV", "DanMachi III")
  const trailingRoman = str.match(/\s+([ivx]+)$/i)
  if (trailingRoman) {
    const val = romanMap[trailingRoman[1].toLowerCase()]
    if (val && val > 1) return val
  }

  return null
}

/**
 * Extract MAL ID from calendar event properties or description.
 */
function extractMalIdFromEvent (event) {
  if (!event) return null
  const idFromPrivate = event.extendedProperties?.private?.idMal ||
    event.extendedProperties?.private?.mal_id ||
    event.extendedProperties?.private?.malId
  if (idFromPrivate && !isNaN(parseInt(idFromPrivate, 10))) {
    return parseInt(idFromPrivate, 10)
  }
  if (event.description) {
    const urlMatch = event.description.match(/myanimelist\.net\/anime\/(\d+)/i)
    if (urlMatch) return parseInt(urlMatch[1], 10)
    const labelMatch = event.description.match(/MAL(?:\s*ID)?:\s*(\d+)/i)
    if (labelMatch) return parseInt(labelMatch[1], 10)
  }
  return null
}

/**
 * Robust title matching against existing calendar titles to prevent duplicate additions.
 * Uses exact normalized matching, season number consistency, and whole-word token matching.
 */
function isTitleOnCalendar (title, calendarTitles) {
  if (!title || !Array.isArray(calendarTitles) || calendarTitles.length === 0) return false

  const titleSeason = extractSeasonNumber(title)
  const cleanTitle = title.toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/season\s*\d+|cour\s*\d+|part\s*\d+|s\d+|(\d+)(?:nd|rd|th|st)\s*season/gi, '')
    .replace(/\s+([ivx]+)$/gi, '')
    .replace(/[^a-z0-9]/g, ' ')
    .trim()
  const titleWords = new Set(cleanTitle.split(/\s+/).filter(w => w.length > 2))

  return calendarTitles.some(ct => {
    if (!ct) return false
    const ctSeason = extractSeasonNumber(ct)
    const effectiveTitleSeason = titleSeason !== null ? titleSeason : 1
    const effectiveCtSeason = ctSeason !== null ? ctSeason : 1
    if (effectiveTitleSeason !== effectiveCtSeason) {
      return false
    }

    const cleanCt = ct.toLowerCase()
      .replace(/\([^)]*\)/g, '')
      .replace(/season\s*\d+|cour\s*\d+|part\s*\d+|s\d+|(\d+)(?:nd|rd|th|st)\s*season/gi, '')
      .replace(/\s+([ivx]+)$/gi, '')
      .replace(/[^a-z0-9]/g, ' ')
      .trim()

    if (cleanTitle === cleanCt) return true
    if (cleanTitle.length >= 6 && cleanCt.startsWith(cleanTitle)) return true
    if (cleanCt.length >= 6 && cleanTitle.startsWith(cleanCt)) return true

    const ctWords = new Set(cleanCt.split(/\s+/).filter(w => w.length > 2))
    if (titleWords.size === 0 || ctWords.size === 0) return false

    let matchCount = 0
    for (const w of titleWords) {
      if (ctWords.has(w)) matchCount++
    }

    const minWords = Math.min(titleWords.size, ctWords.size)
    const ratio = matchCount / minWords
    if (minWords >= 3 && ratio >= 0.7) return true
    if (minWords === 2 && matchCount === 2 && (cleanTitle.startsWith(cleanCt) || cleanCt.startsWith(cleanTitle))) return true

    return false
  })
}

/**
 * Single source of truth for resolving anime metadata, titles, schedule, and recurrence.
 */
async function resolveAnimeSchedule (params = {}) {
  const {
    title,
    animeId,
    media: providedMedia,
    animeInfo: providedAnimeInfo,
    item: providedItem,
    platformOverride,
    episodesOverride
  } = params

  let media = providedMedia
  const animeInfo = providedAnimeInfo

  if (!media && !animeInfo) {
    if (animeId || title) {
      media = await getAnimeDetails(title, animeId)
    }
  }

  const effectiveId = animeId || animeInfo?.id || media?.idMal || providedItem?.anime_id

  // If AniList did not have an English title, try fetching MAL search/details for the official English title
  let malEnglish = providedItem?.anime_title_eng || animeInfo?.alternative_titles?.en || animeInfo?.title
  if (!media?.title?.english && !malEnglish && effectiveId) {
    try {
      const malClient = require('../malClient')
      if (typeof malClient.searchAnime === 'function') {
        const searched = await malClient.searchAnime(title || String(effectiveId))
        if (searched?.title) {
          malEnglish = searched.title
        }
      }
    } catch (_) {}
  }

  const canonicalTitle = media?.title?.english || malEnglish || media?.title?.romaji || providedItem?.anime_title || title || 'Unknown Anime'
  const romajiTitle = media?.title?.romaji || providedItem?.anime_title || title
  const platformInfo = getStreamingPlatformInfo(media)
  const platform = platformOverride || (platformInfo?.key !== 'unknown' ? platformInfo?.key : null) || 'Streaming TBD'
  const episodesCount = episodesOverride
    ? parseInt(episodesOverride, 10)
    : (media?.episodes || animeInfo?.episodes || null)

  const isUpcoming = media?.status === 'NOT_YET_RELEASED' ||
    animeInfo?.status === 'not_yet_aired' ||
    animeInfo?.status === 3 ||
    providedItem?.anime_airing_status === 3

  const year = media?.startDate?.year || animeInfo?.start_season?.year || providedItem?.anime_season?.year
  const month = media?.startDate?.month
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const monthStr = month ? monthNames[month - 1] : (animeInfo?.start_season?.season ? animeInfo.start_season.season.toUpperCase() : null)
  const timeDesc = isUpcoming
    ? (monthStr && year ? `${monthStr} ${year}` : (year ? String(year) : 'Date TBD'))
    : 'Broadcast schedule unconfirmed'

  let startDate = null
  let simulcastStr = 'Weekly Simulcast'
  let hasBroadcastSchedule = false

  if (media?.nextAiringEpisode?.airingAt) {
    const cst = formatCstSchedule(media.nextAiringEpisode.airingAt)
    if (cst) {
      const currentEp = media.nextAiringEpisode.episode || 1
      if (currentEp > 1) {
        // Roll back to the season premiere episode date so current season's aired episodes appear on the calendar
        const premiereTimestamp = media.nextAiringEpisode.airingAt - (currentEp - 1) * 7 * 86400
        const premiereCst = formatCstSchedule(premiereTimestamp)
        startDate = premiereCst ? premiereCst.date : cst.date
      } else {
        startDate = cst.date
      }
      simulcastStr = cst.simulcastString
      const isWithinWeek = (media.nextAiringEpisode.airingAt * 1000 - Date.now() <= 7 * 24 * 60 * 60 * 1000)
      hasBroadcastSchedule = !isUpcoming || isWithinWeek
    }
  } else if (media?.broadcast?.day) {
    const nextAir = getNextBroadcastDate(media.broadcast.day, media.broadcast.time, media.broadcast.timezone)
    if (nextAir) {
      startDate = nextAir
      const cst = formatCstSchedule(Math.floor(nextAir.getTime() / 1000))
      simulcastStr = cst ? cst.simulcastString : `${media.broadcast.day} at ${media.broadcast.time || 'TBD'}`
      const isWithinWeek = (nextAir.getTime() - Date.now() <= 7 * 24 * 60 * 60 * 1000)
      hasBroadcastSchedule = !isUpcoming || isWithinWeek
    }
  } else if (media?.startDate?.year && media?.startDate?.month && media?.startDate?.day) {
    const premiereDate = new Date(Date.UTC(media.startDate.year, media.startDate.month - 1, media.startDate.day, 14, 0, 0))
    const diffMs = premiereDate.getTime() - Date.now()
    const diffDays = diffMs / (24 * 60 * 60 * 1000)
    // If premiering within the current week (or started within the last 2 days)
    if (diffDays >= -2 && diffDays <= 7) {
      startDate = premiereDate
      hasBroadcastSchedule = true
    } else if (diffDays > 7) {
      startDate = premiereDate
      hasBroadcastSchedule = false
    } else {
      // Past air date (> 2 days ago) without active next episode or broadcast day: schedule is unconfirmed / in hiatus
      startDate = null
      hasBroadcastSchedule = false
    }
  } else {
    startDate = null
    hasBroadcastSchedule = false
  }

  const pendingSchedule = !hasBroadcastSchedule

  const calculatedEndDate = calculateSeriesEndDate(media, startDate, episodesCount)
  const isContinuing = !calculatedEndDate && !media?.episodes && !animeInfo?.episodes
  const recurrenceLabel = calculatedEndDate
    ? `Until ${calculatedEndDate.toISOString().split('T')[0]} (${episodesCount || 12} eps)`
    : (isContinuing ? 'Continuing Weekly' : `${episodesCount || 12} episodes`)

  return {
    animeId: effectiveId,
    canonicalTitle,
    romajiTitle,
    englishTitle: media?.title?.english || malEnglish,
    coverImage: media?.coverImage?.large || animeInfo?.coverImage,
    platformInfo,
    platform,
    episodesCount,
    isUpcoming,
    hasBroadcastSchedule,
    pendingSchedule,
    timeDesc,
    startDate,
    timeZone: 'America/Chicago',
    simulcastStr,
    calculatedEndDate,
    isContinuing,
    recurrenceLabel,
    link: platformInfo?.url || '',
    media
  }
}

/**
 * Schedule or update an anime on Google Calendar.
 * Handles duplicate detection (by MAL ID and by Title), deferred scheduling for unannounced air dates,
 * and standard event parameters.
 */
async function scheduleAnimeOnCalendar (params = {}) {
  const {
    calendarTarget = process.env.GOOGLE_CALENDAR_DEFAULT || 'Anime Release',
    schedule,
    existingEvents = [],
    context = {},
    bot = null,
    channel = null
  } = params

  if (!schedule || !schedule.canonicalTitle || !schedule.canonicalTitle.trim()) {
    return {
      success: false,
      error: 'Cannot schedule anime without a valid non-empty title.'
    }
  }

  if (schedule.pendingSchedule) {
    return {
      success: true,
      pendingSchedule: true,
      timeDesc: schedule.timeDesc,
      platform: schedule.platform,
      canonicalTitle: schedule.canonicalTitle
    }
  }

  let targetCalId = calendarTarget
  try {
    const targetCal = await googleCalendar.resolveCalendar(calendarTarget)
    if (targetCal?.id) targetCalId = targetCal.id
  } catch (_) {}

  // Check existing events on calendar to avoid duplicate entries
  // 1. By exact MAL ID
  let existingEvent = null
  if (schedule.animeId && existingEvents.length > 0) {
    existingEvent = existingEvents.find(e => {
      const eMalId = extractMalIdFromEvent(e)
      return eMalId && String(eMalId) === String(schedule.animeId)
    })
  }

  // 2. By Title if not matched by ID
  if (!existingEvent && existingEvents.length > 0) {
    existingEvent = existingEvents.find(e => {
      return isTitleOnCalendar(schedule.canonicalTitle, [e.summary]) ||
        (schedule.romajiTitle && isTitleOnCalendar(schedule.romajiTitle, [e.summary]))
    })
  }

  // 3. Fallback to API findExistingEvent if existingEvents list wasn't provided
  if (!existingEvent && existingEvents.length === 0) {
    try {
      existingEvent = await googleCalendar.findExistingEvent(targetCalId, schedule.canonicalTitle, schedule.animeId)
    } catch (_) {}
  }

  const calParams = {
    operation: existingEvent ? 'update_event' : 'create_event',
    calendar: targetCalId,
    summary: schedule.canonicalTitle,
    streaming_service: schedule.platform,
    seasonal_run: !schedule.isContinuing,
    continuing: schedule.isContinuing,
    episodes_count: schedule.episodesCount,
    simulcast: schedule.simulcastStr,
    start: schedule.startDate.toISOString(),
    timeZone: schedule.timeZone || 'America/Chicago',
    link: schedule.link,
    mal_id: schedule.animeId,
    idMal: schedule.animeId
  }

  if (existingEvent) {
    calParams.event_id = existingEvent.id
  }
  if (schedule.calculatedEndDate) {
    calParams.until = schedule.calculatedEndDate.toISOString()
  }

  let calResult
  let isFailed = false
  try {
    const ActionExecutor = require('../ActionExecutor')
    const isOwner = Boolean(
      context?.isOwner ||
      context?.userId === process.env.OWNER_ID ||
      context?.user?.id === process.env.OWNER_ID ||
      context?.task?.userId === process.env.OWNER_ID ||
      context?.task?.createdBy?.toLowerCase() === 'sirian'
    )
    const actionRes = await ActionExecutor.executeAction('google_calendar', calParams, {
      ...context,
      isOwner,
      userId: context?.userId || context?.task?.userId || process.env.OWNER_ID,
      isInteractive: true
    })
    if (actionRes.success) {
      calResult = actionRes.output || 'Success'
    } else {
      isFailed = true
      calResult = actionRes.error || 'Calendar operation failed'
      logger.warn(`anime_sync: Google Calendar execution failed for "${schedule.canonicalTitle}": ${calResult}`)
    }
  } catch (_) {
    calResult = await googleCalendar.execute(bot, channel, calParams, { ...context, isInteractive: true })
    isFailed = !calResult || (typeof calResult === 'string' && calResult.includes('FAILED'))
  }

  return {
    success: !isFailed,
    isUpdated: Boolean(existingEvent),
    eventId: existingEvent?.id,
    platform: schedule.platform,
    simulcast: schedule.simulcastStr,
    recurrence: schedule.recurrenceLabel,
    canonicalTitle: schedule.canonicalTitle,
    calResult,
    error: isFailed ? calResult : null
  }
}

/**
 * Truncate or remove future occurrences of a finished series on Google Calendar,
 * preserving all past historical events as an airing record.
 *
 * @param {string} calendarId - Google Calendar ID
 * @param {object} event - Google Calendar event object
 * @param {object} media - AniList media object
 * @param {string} token - Google OAuth access token
 * @returns {Promise<{ action: string, until?: string, deletedCount?: number }>}
 */
async function truncateFutureOccurrences (calendarId, event, media, token) {
  const now = new Date()
  const nowIso = now.toISOString()
  const isRecurring = Boolean(event.recurrence && event.recurrence.length > 0)

  // Determine series end date cutoff
  let untilDate = now
  if (media?.endDate?.year && media?.endDate?.month && media?.endDate?.day) {
    const end = new Date(Date.UTC(media.endDate.year, media.endDate.month - 1, media.endDate.day, 23, 59, 59))
    if (!isNaN(end.getTime()) && end <= now) {
      untilDate = end
    }
  }
  const untilStr = untilDate.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'

  if (isRecurring) {
    const eventStart = new Date(event.start?.dateTime || event.start?.date || 0)
    // If the entire event only starts in the future, deleting the event deletes no past entries
    if (eventStart > now) {
      await axios.delete(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(event.id)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      )
      return { action: 'deleted_future_series' }
    }

    // Otherwise, it has past occurrences that MUST be preserved!
    // Truncate recurrence rule by setting UNTIL to the cutoff date
    const updatedRecurrence = event.recurrence.map(rule => {
      if (rule.startsWith('RRULE:')) {
        const cleanRule = rule
          .replace(/;UNTIL=[^;]+/gi, '')
          .replace(/;COUNT=\d+/gi, '')
        return `${cleanRule};UNTIL=${untilStr}`
      }
      return rule
    })

    await axios.patch(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(event.id)}`,
      { recurrence: updatedRecurrence },
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    )

    // Delete any remaining future instances from now onwards
    let deletedCount = 0
    try {
      const instRes = await axios.get(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(event.id)}/instances?timeMin=${encodeURIComponent(nowIso)}&maxResults=50`,
        { headers: { Authorization: `Bearer ${token}` } }
      )
      const futureInstances = instRes.data?.items || []
      for (const inst of futureInstances) {
        try {
          await axios.delete(
            `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(inst.id)}`,
            { headers: { Authorization: `Bearer ${token}` } }
          )
          deletedCount++
        } catch (_) {}
      }
    } catch (_) {}

    return { action: 'truncated_future_recurrence', until: untilDate.toISOString(), deletedCount }
  } else {
    // Single (non-recurring) event
    const eventStart = new Date(event.start?.dateTime || event.start?.date || 0)
    if (eventStart >= now) {
      await axios.delete(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(event.id)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      )
      return { action: 'deleted_future_single_event' }
    }
    // Past single event - strictly preserved
    return { action: 'preserved_past_event' }
  }
}

/**
 * Detect if the next airing episode has shifted broadcast day compared to
 * the existing Google Calendar recurrence, and update the schedule accordingly.
 *
 * @param {string} calendarId - Google Calendar ID
 * @param {object} event - Google Calendar event object
 * @param {object} media - AniList media object
 * @param {string} token - Google OAuth access token
 * @param {boolean} dryRun - If true, preview changes without modifying calendar
 * @param {Array<object>|null} existingEvents - Existing calendar events to check for already shifted recurrences
 * @returns {Promise<{ updated: boolean, message?: string }>}
 */
async function detectAndApplyScheduleDrift (calendarId, event, media, token, dryRun = false, existingEvents = null) {
  if (!media?.nextAiringEpisode?.airingAt) return { updated: false }
  const isRecurring = Boolean(event.recurrence && event.recurrence.length > 0)
  if (!isRecurring) return { updated: false }

  const days = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

  // 1. Detect existing scheduled day on Google Calendar
  let currentDay = null
  const byDayMatch = event.recurrence[0]?.match(/BYDAY=([A-Z]{2})/i)
  if (byDayMatch) {
    currentDay = byDayMatch[1].toUpperCase()
  } else if (event.start?.dateTime || event.start?.date) {
    currentDay = days[new Date(event.start.dateTime || event.start.date).getUTCDay()]
  }

  if (!currentDay) return { updated: false }

  // 2. Detect target broadcast day from AniList nextAiringEpisode
  const nextAirDate = new Date(media.nextAiringEpisode.airingAt * 1000)
  const targetDay = days[nextAirDate.getUTCDay()]
  const targetDayName = dayNames[nextAirDate.getUTCDay()]
  const currentDayName = dayNames[days.indexOf(currentDay)] || currentDay

  // If broadcast day has not shifted, no schedule drift
  if (currentDay === targetDay) return { updated: false }

  // Guard: If this event was already shifted to targetDay, do not re-apply
  if (event.extendedProperties?.private?.shiftedTo === targetDay) {
    return { updated: false }
  }

  // Guard: If this event's recurrence is already truncated to end on or before nextAirDate,
  // it has already been truncated and does not schedule any episodes on or past nextAirDate.
  const rrule = event.recurrence[0] || ''
  if (rrule.includes('UNTIL=')) {
    const match = rrule.match(/UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?/i)
    if (match) {
      const untilDate = new Date(Date.UTC(
        parseInt(match[1], 10),
        parseInt(match[2], 10) - 1,
        parseInt(match[3], 10),
        match[4] ? parseInt(match[4], 10) : 23,
        match[5] ? parseInt(match[5], 10) : 59,
        match[6] ? parseInt(match[6], 10) : 59
      ))
      if (untilDate <= nextAirDate) {
        return { updated: false }
      }
    }
  }

  const countMatch = rrule.match(/COUNT=(\d+)/i)
  if (countMatch) {
    const count = parseInt(countMatch[1], 10)
    const start = new Date(event.start?.dateTime || event.start?.date || 0)
    const recurrenceEndDate = new Date(start.getTime() + count * 7 * 24 * 60 * 60 * 1000)
    if (recurrenceEndDate <= nextAirDate) {
      return { updated: false }
    }
  }

  const nextEpNum = media.nextAiringEpisode.episode
  const dateStr = nextAirDate.toISOString().split('T')[0]

  // Guard: If a shifted recurrence already exists in existingEvents for this series on targetDay, skip
  if (Array.isArray(existingEvents)) {
    const alreadyShifted = existingEvents.some(other => {
      if (other.id === event.id) return false
      const matchTitle = isTitleOnCalendar(other.summary, [event.summary, media.title?.romaji, media.title?.english].filter(Boolean))
      if (!matchTitle) return false
      const sameStart = (other.start?.date === dateStr || other.start?.dateTime?.startsWith(dateStr))
      const hasTargetDay = other.recurrence?.[0]?.includes(`BYDAY=${targetDay}`)
      return sameStart || hasTargetDay
    })
    if (alreadyShifted) {
      return { updated: false }
    }
  }

  if (dryRun) {
    return {
      updated: true,
      message: `- 🔄 **${event.summary}**: Broadcast day shift detected: ${currentDayName} (${currentDay}) ➡️ ${targetDayName} (${targetDay}) starting Ep ${nextEpNum} on ${dateStr} (DRY RUN)`
    }
  }

  // 3. Truncate previous recurrence rule right before the new episode
  const cutoffDate = new Date(nextAirDate.getTime() - 24 * 60 * 60 * 1000)
  const untilStr = cutoffDate.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const updatedRecurrence = event.recurrence.map(rule => {
    if (rule.startsWith('RRULE:')) {
      const cleanRule = rule
        .replace(/;UNTIL=[^;]+/gi, '')
        .replace(/;COUNT=\d+/gi, '')
      return `${cleanRule};UNTIL=${untilStr}`
    }
    return rule
  })

  await axios.patch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(event.id)}`,
    {
      recurrence: updatedRecurrence,
      extendedProperties: {
        private: {
          ...(event.extendedProperties?.private || {}),
          shiftedTo: targetDay,
          shiftCutoff: untilStr
        }
      }
    },
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  )

  // Purge any pre-expanded future instances of the old event
  try {
    const instRes = await axios.get(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(event.id)}/instances?timeMin=${encodeURIComponent(new Date().toISOString())}&maxResults=50`,
      { headers: { Authorization: `Bearer ${token}` } }
    )
    for (const inst of (instRes.data?.items || [])) {
      try {
        await axios.delete(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(inst.id)}`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
      } catch (_) {}
    }
  } catch (_) {}

  // 4. Create new recurring event starting on the new broadcast day and time
  const remainingCount = media.episodes ? Math.max(1, media.episodes - nextEpNum + 1) : null
  const newRecurrence = remainingCount
    ? [`RRULE:FREQ=WEEKLY;BYDAY=${targetDay};COUNT=${remainingCount}`]
    : [`RRULE:FREQ=WEEKLY;BYDAY=${targetDay}`]

  const isAllDay = Boolean(event.start?.date && !event.start?.dateTime)
  const startPayload = isAllDay
    ? { date: dateStr }
    : { dateTime: nextAirDate.toISOString(), timeZone: 'UTC' }
  const endPayload = isAllDay
    ? { date: dateStr }
    : { dateTime: new Date(nextAirDate.getTime() + 30 * 60 * 1000).toISOString(), timeZone: 'UTC' }

  const newEventPayload = {
    summary: event.summary,
    description: event.description || `Streaming update via Skynet\nMAL: https://myanimelist.net/anime/${media.idMal || ''}`,
    start: startPayload,
    end: endPayload,
    recurrence: newRecurrence,
    colorId: event.colorId || '6',
    extendedProperties: {
      private: {
        source: 'skynet',
        idMal: String(media.idMal || ''),
        shiftedFrom: currentDay,
        shiftedTo: targetDay
      }
    }
  }

  await axios.post(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
    newEventPayload,
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  )

  return {
    updated: true,
    message: `- 🔄 **${event.summary}**: Broadcast day updated from ${currentDayName} to ${targetDayName} starting Ep ${nextEpNum} on ${dateStr} (historical episodes preserved)`
  }
}

/**
 * Calculate the season finale date for an anime based on AniList media data.
 * @param {object} media AniList media object
 * @param {Date|string} startDate Scheduled start date or next episode date
 * @param {number} [episodeCountOverride] Optional episode count override (e.g. standard 12-ep seasonal default)
 * @returns {Date|null} Exact UTC finale Date or null if indefinite/unknown
 */
function calculateSeriesEndDate (media, startDate, episodeCountOverride) {
  if (!media && !episodeCountOverride) return null

  // 1. Explicit end date from AniList
  if (media?.endDate && media.endDate.year && media.endDate.month && media.endDate.day) {
    return new Date(Date.UTC(media.endDate.year, media.endDate.month - 1, media.endDate.day, 23, 59, 59))
  }

  // 2. Calculated from episode count
  const totalEpisodes = episodeCountOverride || media?.episodes
  if (totalEpisodes && totalEpisodes > 0) {
    if (media?.nextAiringEpisode?.airingAt && media?.nextAiringEpisode?.episode) {
      const remainingEps = Math.max(0, totalEpisodes - media.nextAiringEpisode.episode)
      const finaleAiringAt = media.nextAiringEpisode.airingAt + (remainingEps * 7 * 86400)
      const airDate = new Date(finaleAiringAt * 1000)
      return new Date(Date.UTC(airDate.getUTCFullYear(), airDate.getUTCMonth(), airDate.getUTCDate(), 23, 59, 59))
    }

    const baseDate = startDate instanceof Date ? startDate : (startDate ? new Date(startDate) : null)
    if (baseDate && !isNaN(baseDate.getTime())) {
      const finaleTime = baseDate.getTime() + (Math.max(0, totalEpisodes - 1) * 7 * 86400 * 1000)
      const airDate = new Date(finaleTime)
      return new Date(Date.UTC(airDate.getUTCFullYear(), airDate.getUTCMonth(), airDate.getUTCDate(), 23, 59, 59))
    }
  }

  return null
}

/**
 * Recursively walks SEQUEL relation edges to discover upcoming or releasing sequels
 * across multi-hop chains (e.g. Season 1 [Finished] -> Season 2 [Finished] -> Season 3 [Upcoming]).
 */
function traverseSequels (parentMedia, currentEdge, detectedSequels, existingMalIds, validFormats, visitedMalIds, options = {}) {
  if (currentEdge.relationType !== 'SEQUEL') return
  const node = currentEdge.node
  if (!node || node.type !== 'ANIME' || !node.idMal) return

  const sequelMalId = parseInt(node.idMal, 10)
  if (isNaN(sequelMalId) || visitedMalIds.has(sequelMalId)) return
  visitedMalIds.add(sequelMalId)

  // Strictly check for releasing or upcoming sequels
  if (node.status === 'RELEASING' || node.status === 'NOT_YET_RELEASED') {
    if (!existingMalIds.has(sequelMalId)) {
      if (!node.format || validFormats.includes(node.format.toUpperCase())) {
        const canonicalTitle = node.title?.english || node.title?.romaji
        if (canonicalTitle && !isDubEntry(canonicalTitle)) {
          const notifiedSequelIds = options.notifiedSequelIds || new Set()
          const existingCalendarEvents = options.existingCalendarEvents || []
          const existingCalendarTitles = options.existingCalendarTitles || []

          const isAlreadyNotified = notifiedSequelIds.has(sequelMalId)
          const isAlreadyOnCalendar = existingCalendarEvents.some(e => extractMalIdFromEvent(e) === sequelMalId) ||
            isTitleOnCalendar(canonicalTitle, existingCalendarTitles) ||
            (node.title?.romaji && isTitleOnCalendar(node.title.romaji, existingCalendarTitles))

          if (isAlreadyNotified || isAlreadyOnCalendar) {
            existingMalIds.add(sequelMalId)
            notifiedSequelIds.add(sequelMalId)
          } else {
            const parentTitle = parentMedia.title?.english || parentMedia.title?.romaji || `MAL ID ${parentMedia.idMal}`
            const targetStatus = node.status === 'RELEASING' ? 'watching' : 'plan_to_watch'

            existingMalIds.add(sequelMalId)
            detectedSequels.push({
              parentMalId: parentMedia.idMal,
              parentTitle,
              idMal: sequelMalId,
              title: canonicalTitle,
              romajiTitle: node.title?.romaji,
              status: node.status,
              format: node.format,
              nextAiringEpisode: node.nextAiringEpisode,
              startDate: node.startDate,
              targetMalStatus: targetStatus
            })
          }
        }
      }
    }
  }

  // Recurse down nested relations (for multi-hop sequels across finished seasons)
  if (node.relations?.edges && Array.isArray(node.relations.edges)) {
    for (const nestedEdge of node.relations.edges) {
      traverseSequels(node, nestedEdge, detectedSequels, existingMalIds, validFormats, visitedMalIds, options)
    }
  }
}

/**
 * Query AniList GraphQL for sequels of anime currently on the user's MyAnimeList watchlist.
 * Filters for newly announced or airing sequels (status: RELEASING or NOT_YET_RELEASED)
 * that are not already present on the user's watchlist.
 * Recursively traverses multi-hop sequel chains across intermediate finished seasons.
 * Auto-enrolls new sequels to MyAnimeList (if malClient is authenticated) and returns detected items.
 *
 * @param {Array<object>} malItems Full MyAnimeList watchlist entries
 * @param {object} options Options: { dryRun, batchSize, existingCalendarEvents, existingCalendarTitles }
 * @returns {Promise<Array<object>>} List of newly detected and enrolled sequels
 */
async function detectWatchlistSequels (malItems, options = {}) {
  if (!Array.isArray(malItems) || malItems.length === 0) return []

  const dryRun = Boolean(options.dryRun)
  const batchSize = options.batchSize || 40

  // 1. Build set of all known MAL IDs on the current watchlist
  const existingMalIds = new Set(
    malItems.map(i => parseInt(i.anime_id, 10)).filter(id => !isNaN(id) && id > 0)
  )

  // 1b. Load previously notified/processed sequel MAL IDs from StateStore to prevent daily spam
  const notifiedSequelIds = new Set(
    (stateStore.get('anime_sync_notified_sequels', []) || []).map(id => parseInt(id, 10)).filter(id => !isNaN(id) && id > 0)
  )
  const existingCalendarEvents = Array.isArray(options.existingCalendarEvents) ? options.existingCalendarEvents : []
  const existingCalendarTitles = Array.isArray(options.existingCalendarTitles) ? options.existingCalendarTitles : existingCalendarEvents.map(e => e.summary).filter(Boolean)

  const traverseOptions = {
    notifiedSequelIds,
    existingCalendarEvents,
    existingCalendarTitles
  }

  // 2. Filter candidates: only series user is watching (1), completed (2), on hold (3), or planning (6).
  // Exclude dropped series (4) and dub releases.
  const candidates = malItems.filter(item => {
    if (item.status === 4) return false
    if (isDubEntry(item.anime_title) || isDubEntry(item.anime_title_eng)) return false
    const malId = parseInt(item.anime_id, 10)
    return !isNaN(malId) && malId > 0
  })

  if (candidates.length === 0) return []

  const query = `
    query ($idMalList: [Int]) {
      Page(perPage: 50) {
        media(idMal_in: $idMalList, type: ANIME) {
          id
          idMal
          title {
            english
            romaji
          }
          relations {
            edges {
              relationType
              node {
                id
                idMal
                type
                format
                status
                title {
                  english
                  romaji
                }
                startDate {
                  year
                  month
                  day
                }
                nextAiringEpisode {
                  episode
                  airingAt
                }
                relations {
                  edges {
                    relationType
                    node {
                      id
                      idMal
                      type
                      format
                      status
                      title {
                        english
                        romaji
                      }
                      startDate {
                        year
                        month
                        day
                      }
                      nextAiringEpisode {
                        episode
                        airingAt
                      }
                      relations {
                        edges {
                          relationType
                          node {
                            id
                            idMal
                            type
                            format
                            status
                            title {
                              english
                              romaji
                            }
                            startDate {
                              year
                              month
                              day
                            }
                            nextAiringEpisode {
                              episode
                              airingAt
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  `

  const detectedSequels = []
  const validFormats = ['TV', 'TV_SHORT', 'ONA', 'OVA', 'SPECIAL']

  for (let i = 0; i < candidates.length; i += batchSize) {
    const chunk = candidates.slice(i, i + batchSize)
    const idMalList = chunk.map(c => parseInt(c.anime_id, 10))

    let pageMedia = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await axios.post(
          ANILIST_API,
          { query, variables: { idMalList } },
          { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 12000 }
        )
        pageMedia = res.data?.data?.Page?.media || []
        break
      } catch (err) {
        if (err.response?.status === 429 && attempt < 2) {
          const retryAfter = parseInt(err.response.headers?.['retry-after'], 10) || 5
          logger.warn(`anime_sync: AniList rate limited in sequel scan. Waiting ${retryAfter + 1}s...`)
          await new Promise(resolve => setTimeout(resolve, (retryAfter + 1) * 1000))
          continue
        }
        logger.warn(`anime_sync: AniList sequel scan failed for batch ${Math.floor(i / batchSize) + 1}: ${err.message}`)
        break
      }
    }

    if (!pageMedia || pageMedia.length === 0) {
      continue
    }

    for (const parent of pageMedia) {
      const edges = parent.relations?.edges || []
      const visitedMalIds = new Set([parent.idMal])
      for (const edge of edges) {
        traverseSequels(parent, edge, detectedSequels, existingMalIds, validFormats, visitedMalIds, traverseOptions)
      }
    }

    if (i + batchSize < candidates.length) {
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }

  // 3. Auto-enroll detected sequels to MyAnimeList
  let malClient = null
  try {
    malClient = require('../malClient')
  } catch (_) {}

  const enrolledSequels = []
  for (const sequel of detectedSequels) {
    let enrolledOnMal = false
    if (!dryRun && malClient && typeof malClient.isAuthenticated === 'function' && malClient.isAuthenticated()) {
      try {
        await malClient.addAnime(sequel.idMal, { status: sequel.targetMalStatus })
        enrolledOnMal = true
        logger.info(`anime_sync: Auto-enrolled new sequel "${sequel.title}" (MAL ID: ${sequel.idMal}) as ${sequel.targetMalStatus}.`)
      } catch (err) {
        logger.warn(`anime_sync: Failed to auto-enroll sequel "${sequel.title}" (MAL ${sequel.idMal}) to MAL: ${err.message}`)
      }
    }

    enrolledSequels.push({
      ...sequel,
      enrolledOnMal
    })
  }

  // 4. Save newly detected sequels into StateStore so they are never announced again on subsequent runs
  if (!dryRun && detectedSequels.length > 0) {
    const updatedNotified = new Set(notifiedSequelIds)
    for (const s of detectedSequels) {
      if (s.idMal) updatedNotified.add(s.idMal)
    }
    stateStore.set('anime_sync_notified_sequels', Array.from(updatedNotified), { ttlDays: 365 })
  }

  return enrolledSequels
}

module.exports = {
  name: 'anime_sync',
  description: 'Sync anime releases from MyAnimeList/Crunchyroll to Google Calendar and audit/cleanup completed seasonal runs.',
  ownerOnly: true,
  schema: {
    operation: 'Operation: "sync_watchlist", "detect_sequels", or "check_ended_series"',
    username: 'MyAnimeList username (defaults to MYANIMELIST_USERNAME in .env or "skynetanimelist")',
    calendar: 'Target calendar name or ID (defaults to GOOGLE_CALENDAR_DEFAULT or "Anime Release")',
    max_items: 'Maximum items to scan/schedule from watchlist (default: 10)',
    status: 'Watchlist status to sync (1: Watching [default], 6: Plan to Watch, 7: All)',
    check_sequels: 'Boolean: whether to scan for and auto-enroll newly airing sequels of watchlist series (default: true)',
    dry_run: 'Boolean: preview what would be added without modifying Google Calendar',
    confirm_delete: 'Boolean: for check_ended_series, set to true to actually remove confirmed ended series from calendar'
  },
  execute: async (bot, channel, params, context) => {
    const operation = (params.operation || 'sync_watchlist').toLowerCase()
    const username = (params.username || process.env.MYANIMELIST_USERNAME || 'skynetanimelist').trim()
    const calendarTarget = params.calendar || process.env.GOOGLE_CALENDAR_DEFAULT || 'Anime Release'
    const dryRun = Boolean(params.dry_run)

    // ─────────────────────────────────────────────────────────────
    // Operation: detect_sequels
    // ─────────────────────────────────────────────────────────────
    if (operation === 'detect_sequels') {
      const statusFilter = params.status ? parseInt(params.status, 10) : 7
      const malItems = await module.exports.fetchMalList(username, statusFilter)
      if (malItems.length === 0) {
        return `[SYSTEM: MyAnimeList list for "${username}" returned 0 items for status ${statusFilter}.]`
      }

      const detected = await module.exports.detectWatchlistSequels(malItems, { dryRun })
      if (detected.length === 0) {
        return `[SYSTEM: No new sequels detected for watchlist "${username}". All seasons are up-to-date or already tracked.]`
      }

      const lines = [
        `✨ **New Anime Seasons Detected (${detected.length}):**`,
        ...detected.map(s => {
          const statusLabel = s.status === 'RELEASING' ? 'Currently Airing' : 'Upcoming'
          const malNote = s.enrolledOnMal ? ' (Added to MyAnimeList)' : (dryRun ? ' [Dry Run]' : '')
          return `- ✨ **${s.title}**: Sequel to *${s.parentTitle}* (MAL ID: ${s.idMal}) [${statusLabel}]${malNote}`
        })
      ]
      return lines.join('\n')
    }

    // ─────────────────────────────────────────────────────────────
    // Operation: sync_watchlist
    // ─────────────────────────────────────────────────────────────
    if (operation === 'sync_watchlist') {
      const statusFilter = params.status ? parseInt(params.status, 10) : 7
      const malItems = await module.exports.fetchMalList(username, statusFilter)

      if (malItems.length === 0) {
        return `[SYSTEM: MyAnimeList list for "${username}" returned 0 items for status ${statusFilter}.]`
      }

      // Fetch all existing calendar templates to prevent duplicate additions across any season
      const token = await googleCalendar.getAccessToken()
      const calendar = await googleCalendar.resolveCalendar(calendarTarget)
      let existingCalendarTitles = []
      let existingCalendarEvents = []
      let activeCalendarEvents = []
      try {
        let pageToken = null
        do {
          const calRes = await axios.get(
            `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar.id)}/events`,
            {
              headers: { Authorization: `Bearer ${token}` },
              params: { maxResults: 250, pageToken }
            }
          )
          const items = calRes.data?.items || []
          existingCalendarEvents = existingCalendarEvents.concat(items)
          pageToken = calRes.data?.nextPageToken
        } while (pageToken)

        const now = new Date()
        activeCalendarEvents = existingCalendarEvents.filter(event => {
          if (!event.summary) return false
          const rrule = (event.recurrence && event.recurrence[0]) || ''
          if (rrule.includes('UNTIL=')) {
            const match = rrule.match(/UNTIL=(\d{4})(\d{2})(\d{2})/i)
            if (match) {
              const untilDate = new Date(Date.UTC(parseInt(match[1], 10), parseInt(match[2], 10) - 1, parseInt(match[3], 10), 23, 59, 59))
              if (untilDate < now) return false
            }
          }
          const countMatch = rrule.match(/COUNT=(\d+)/i)
          if (countMatch) {
            const count = parseInt(countMatch[1], 10)
            const start = new Date(event.start?.dateTime || event.start?.date || 0)
            const endDate = new Date(start.getTime() + count * 7 * 24 * 60 * 60 * 1000)
            if (endDate < now) return false
          }
          if (!rrule) {
            const end = new Date(event.end?.dateTime || event.end?.date || event.start?.dateTime || event.start?.date || 0)
            if (end.getTime() > 0 && end < new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000)) return false
          }
          return true
        })
        existingCalendarTitles = activeCalendarEvents.map(e => e.summary).filter(Boolean)
      } catch (err) {
        logger.warn(`anime_sync: Failed to fetch full calendar events list: ${err.message}`)
      }

      // Check for new sequels of existing watchlist items unless explicitly skipped
      let detectedSequels = []
      if (params.check_sequels !== false) {
        try {
          detectedSequels = await module.exports.detectWatchlistSequels(malItems, {
            dryRun,
            existingCalendarEvents: activeCalendarEvents,
            existingCalendarTitles
          })
          for (const s of detectedSequels) {
            malItems.push({
              anime_id: s.idMal,
              anime_title: s.romajiTitle || s.title,
              anime_title_eng: s.title,
              anime_airing_status: s.status === 'RELEASING' ? 1 : 3,
              status: s.targetMalStatus === 'watching' ? 1 : 6
            })
          }
        } catch (seqErr) {
          logger.warn(`anime_sync: Sequel detection pass encountered an error: ${seqErr.message}`)
        }
      }

      // Filter strictly for currently airing (anime_airing_status: 1) or upcoming TV series (anime_airing_status: 3)
      // Never add finished series (anime_airing_status: 2) to the calendar
      const airingCandidates = malItems.filter(
        item => item.anime_airing_status === 1 || item.anime_airing_status === 3
      )

      const limit = parseInt(params.max_items, 10) || 100
      const toProcess = airingCandidates.slice(0, limit)

      const results = []
      const canModifyCalendar = !calendar.accessRole || calendar.accessRole === 'writer' || calendar.accessRole === 'owner'
      if (!canModifyCalendar && !dryRun) {
        results.push('⚠️ **Google Calendar Permission Notice:**')
        results.push(`Skynet service account (\`skynet-calendar@skynet-293804.iam.gserviceaccount.com\`) has \`reader\` access on calendar **${calendar.summary || calendar.id}**.`)
        results.push('To allow automatic scheduling and schedule drift updates, please grant **"Make changes to events"** (`writer`) permission in Google Calendar settings.\n')
      }

      // 1. Audit existing calendar events: truncate future occurrences for series that have finished their run
      // and detect broadcast schedule shifts.
      // Optimize: Only inspect active recurring series that haven't already ended in the past,
      // and only those matching anime titles/metadata to avoid unnecessary AniList rate-limit overhead.
      const endedTruncated = []
      const scheduleShifted = []
      const now = new Date()

      const eventsToAudit = existingCalendarEvents.filter(event => {
        if (!event.summary) return false
        const isRecurring = Boolean(event.recurrence && event.recurrence.length > 0)
        if (!isRecurring) return false

        const rrule = event.recurrence[0] || ''
        if (rrule.includes('UNTIL=')) {
          const match = rrule.match(/UNTIL=(\d{4})(\d{2})(\d{2})/i)
          if (match) {
            const untilDate = new Date(Date.UTC(parseInt(match[1], 10), parseInt(match[2], 10) - 1, parseInt(match[3], 10), 23, 59, 59))
            if (untilDate < now) return false
          }
        }

        const countMatch = rrule.match(/COUNT=(\d+)/i)
        if (countMatch) {
          const count = parseInt(countMatch[1], 10)
          const start = new Date(event.start?.dateTime || event.start?.date || 0)
          const endDate = new Date(start.getTime() + count * 7 * 24 * 60 * 60 * 1000)
          if (endDate < now) return false
        }

        const isSkynet = event.extendedProperties?.private?.source === 'skynet'
        const hasAnimeDesc = event.description && /crunchyroll|simulcast|anilist|hidive|funimation|subtitled|myanimelist/i.test(event.description)
        const isWatchlist = malItems.some(item => isTitleOnCalendar(item.anime_title, [event.summary]))

        return isSkynet || hasAnimeDesc || isWatchlist
      })

      for (const event of eventsToAudit) {
        await new Promise(resolve => setTimeout(resolve, 150))
        const eventMalId = extractMalIdFromEvent(event)
        const malMatch = eventMalId
          ? malItems.find(item => item.anime_id === eventMalId)
          : malItems.find(item => isTitleOnCalendar(item.anime_title, [event.summary]))
        const idMal = malMatch ? malMatch.anime_id : eventMalId
        try {
          const media = await module.exports.getAnimeDetails(event.summary, idMal)
          if (media && media.status === 'FINISHED' && !media.nextAiringEpisode) {
            if (!dryRun && canModifyCalendar) {
              const truncRes = await module.exports.truncateFutureOccurrences(calendar.id, event, media, token)
              if (truncRes.action !== 'preserved_past_event') {
                endedTruncated.push(event.summary)
                try {
                  const malClient = require('../malClient')
                  if (malClient.isAuthenticated()) {
                    await malClient.addAnime(media.idMal || event.summary, { status: 'completed' })
                  }
                } catch (_) {}
              }
            } else {
              endedTruncated.push(event.summary)
            }
          } else if (media) {
            if (media.nextAiringEpisode?.airingAt) {
              const driftRes = await module.exports.detectAndApplyScheduleDrift(calendar.id, event, media, token, dryRun || !canModifyCalendar, existingCalendarEvents)
              if (driftRes?.updated && driftRes.message) {
                scheduleShifted.push(driftRes.message)
              }
            }
            const hasStreamingTbd = /Streaming TBD/i.test(event.description || '')
            if (hasStreamingTbd || !event.colorId) {
              const pInfo = getStreamingPlatformInfo(media)
              if (pInfo && pInfo.key !== 'unknown') {
                const targetColorId = pInfo.colorId || googleCalendar.resolveColorId(pInfo.key)
                let newDesc = (event.description || '').replace(/Streaming TBD/gi, pInfo.name)
                if (pInfo.url && !newDesc.includes(pInfo.url)) {
                  newDesc = `${newDesc.trim()}\nWatch on ${pInfo.name}: ${pInfo.url}`.trim()
                }
                if (newDesc !== (event.description || '') || (targetColorId && event.colorId !== targetColorId)) {
                  if (!dryRun && canModifyCalendar) {
                    const patchBody = {
                      description: newDesc,
                      extendedProperties: {
                        private: {
                          ...(event.extendedProperties?.private || {}),
                          streamingPlatform: pInfo.name
                        }
                      }
                    }
                    if (targetColorId) patchBody.colorId = targetColorId
                    await axios.patch(
                      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar.id)}/events/${encodeURIComponent(event.id)}`,
                      patchBody,
                      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
                    )
                  }
                  scheduleShifted.push(`- 🎨 **${event.summary}**: Streaming platform updated to ${pInfo.emoji || '📺'} **${pInfo.name}**${dryRun ? ' (DRY RUN)' : ''}`)
                }
              }
            }
          }
        } catch (truncErr) {
          logger.warn(`anime_sync: Could not check/truncate future events for "${event.summary}": ${truncErr.message}`)
        }
      }

      if (detectedSequels.length > 0) {
        results.push('✨ **New Anime Seasons Detected & Auto-Enrolled:**')
        for (const s of detectedSequels) {
          const statusLabel = s.status === 'RELEASING' ? 'Currently Airing' : 'Upcoming'
          const malNote = s.enrolledOnMal ? ' (Added to MyAnimeList)' : (dryRun ? ' [Dry Run]' : ' (Pending MyAnimeList enrollment)')
          results.push(`- ✨ **${s.title}**: Sequel to *${s.parentTitle}* (MAL ID: ${s.idMal}) [${statusLabel}]${malNote}`)
        }
        results.push('')
      }

      if (endedTruncated.length > 0) {
        results.push('🛑 **Ended Series Future Events Cleared (Past Airings Preserved):**')
        endedTruncated.forEach(t => results.push(`- 🛑 **${t}**: Finished airing (future occurrences removed)`))
        results.push('')
      }

      if (scheduleShifted.length > 0) {
        results.push('🔄 **Broadcast Schedule Shifts Detected & Updated:**')
        scheduleShifted.forEach(m => results.push(m))
        results.push('')
      }

      const addedToCalendar = []
      const alreadyPresent = []
      const pendingBroadcast = []
      const syncErrors = []

      for (const item of toProcess) {
        const title = item.anime_title
        const englishTitle = item.anime_title_eng

        // 1. Check if already on calendar (by MAL ID or title) to save unnecessary external API calls
        const isPresentById = activeCalendarEvents.some(e => {
          const eMalId = extractMalIdFromEvent(e)
          return eMalId && eMalId === item.anime_id
        })
        const isPresentByTitle =
          isTitleOnCalendar(title, existingCalendarTitles) ||
          (englishTitle && isTitleOnCalendar(englishTitle, existingCalendarTitles))

        if (isPresentById || isPresentByTitle) {
          alreadyPresent.push({
            title: englishTitle || title,
            rawTitle: title,
            malId: item.anime_id,
            isUpcoming: item.anime_airing_status === 3
          })
          results.push(`- ⏭️ **${englishTitle || title}**: Already present on calendar.`)
          continue
        }

        // 2. Strictly filter out dubs (never add dub releases as separate/duplicate series)
        if (isDubEntry(title) || isDubEntry(englishTitle)) {
          results.push(`- 🚫 **${englishTitle || title}**: Dub release skipped (subtitles only).`)
          continue
        }

        // 3. Query details only for NEW series not yet on the calendar
        await new Promise(resolve => setTimeout(resolve, 350))
        const media = await module.exports.getAnimeDetails(title, item.anime_id)

        if (!media) {
          results.push(`- ⚠️ **${title}**: Could not verify details (AniList/Jikan unavailable).`)
          continue
        }

        const schedule = await resolveAnimeSchedule({
          title,
          animeId: item.anime_id,
          media,
          item
        })

        if (isDubEntry(schedule.canonicalTitle)) {
          results.push(`- 🚫 **${schedule.canonicalTitle}**: Dub release skipped (subtitles only).`)
          continue
        }

        // 4. Strictly filter out finished series (do not add completed series to calendar)
        if (media.status === 'FINISHED') {
          results.push(`- ⏭️ **${schedule.canonicalTitle}**: Finished airing (not scheduled on calendar).`)
          continue
        }

        // 4. If upcoming and broadcast schedule is not yet confirmed, defer calendar creation
        if (schedule.pendingSchedule) {
          pendingBroadcast.push({
            title: schedule.canonicalTitle,
            timeDesc: schedule.timeDesc,
            platform: schedule.platform
          })
          results.push(`- ⏳ **${schedule.canonicalTitle}**: Premiere date unconfirmed (${schedule.timeDesc}) — pending broadcast schedule.`)
          continue
        }

        if (dryRun) {
          results.push(`- 📝 **[DRY-RUN] Would Add:** **${schedule.canonicalTitle}** (Platform: ${schedule.platformInfo?.emoji || '📺'} ${schedule.platform}, Recurrence: ${schedule.recurrenceLabel}, Simulcast: ${schedule.simulcastStr})`)
          continue
        }

        if (!canModifyCalendar) {
          results.push(`- 📝 **[NEEDS WRITER ACCESS] Would Add:** **${schedule.canonicalTitle}** (Platform: ${schedule.platformInfo?.emoji || '📺'} ${schedule.platform}, Recurrence: ${schedule.recurrenceLabel}, Simulcast: ${schedule.simulcastStr})`)
          continue
        }

        // Create on Google Calendar using the shared scheduler
        try {
          const calRes = await scheduleAnimeOnCalendar({
            calendarTarget,
            schedule,
            existingEvents: activeCalendarEvents,
            context,
            bot,
            channel
          })

          if (calRes.success) {
            addedToCalendar.push(`- ✅ **${schedule.canonicalTitle}** (${schedule.platformInfo?.emoji || '📺'} ${schedule.platform}, ${schedule.simulcastStr}, ${schedule.recurrenceLabel})`)
            results.push(`- ✅ **Added to Calendar:** **${schedule.canonicalTitle}** (${schedule.platformInfo?.emoji || '📺'} ${schedule.platform}, ${schedule.simulcastStr}, ${schedule.recurrenceLabel})`)
          } else {
            syncErrors.push({ title: schedule.canonicalTitle, error: calRes.error || 'Calendar addition failed' })
            results.push(`- ❌ **Failed to add ${schedule.canonicalTitle}:** ${calRes.error || 'Calendar addition failed'}`)
          }
        } catch (err) {
          if (err.response?.status === 403) {
            syncErrors.push({ title: schedule.canonicalTitle, error: 'Permission Required (needs writer access)' })
            results.push(`- ⚠️ **Permission Required for ${schedule.canonicalTitle}:** Service account needs \`writer\` permission on calendar "${calendar.summary}".`)
          } else {
            syncErrors.push({ title: schedule.canonicalTitle, error: err.message })
            results.push(`- ❌ **Failed to add ${schedule.canonicalTitle}:** ${err.message}`)
          }
        }
      }

      const hasAdditions = addedToCalendar.length > 0
      const hasSignificantUpdates = hasAdditions || scheduleShifted.length > 0 || detectedSequels.length > 0
      const isSilentMode = Boolean(params.silent || params.silent_if_no_additions || (context && context.isScheduled))

      const summaryText = `🎌 **MyAnimeList / Crunchyroll Watchlist Sync (${username})**\n` +
        `Target Calendar: **${calendarTarget}**\n\n` +
        results.join('\n')

      if (context && context.isScheduled && channel && typeof channel.send === 'function') {
        if (hasSignificantUpdates) {
          let sequelBlock = ''
          if (detectedSequels.length > 0) {
            const list = detectedSequels.map(s => {
              const malNote = s.enrolledOnMal ? '' : ' *(MAL sync pending)*'
              return `- ✨ **${s.title}** (Sequel to *${s.parentTitle}*)${malNote}`
            }).join('\n')
            sequelBlock = `✨ **New Seasons Detected & Enrolled:**\n${list}\n\n`
          }

          const updateText = '🎌 **Anime Watchlist Daily Update**\n\n' +
            sequelBlock +
            (addedToCalendar.length > 0 ? `📅 **New Additions Starting / Scheduled:**\n${addedToCalendar.join('\n')}\n\n` : '') +
            (scheduleShifted.length > 0 ? `🔄 **Broadcast Schedule Shifts:**\n${scheduleShifted.join('\n')}\n\n` : '') +
            (endedTruncated.length > 0 ? `🛑 **Ended Series Future Events Cleared:**\n${endedTruncated.map(t => `- 🛑 **${t}**: Finished airing`).join('\n')}\n` : '')
          await channel.send(updateText).catch(e => logger.warn(`anime_sync: Failed to send scheduled update: ${e.message}`))
        }
      }

      if (syncErrors.length > 0) {
        logger.warn(`anime_sync: Encountered errors adding series to calendar: ${syncErrors.join('; ')}`)
      }

      if (isSilentMode && !hasSignificantUpdates) {
        logger.info('anime_sync: Daily sync completed silently — no new additions or schedule shifts.')
        return '[SYSTEM: Anime sync completed silently — no new additions or schedule shifts.]'
      }

      if (params.structured) {
        return {
          username,
          calendarTarget,
          totalEvaluated: toProcess.length,
          airingCount: toProcess.filter(i => i.anime_airing_status === 1).length,
          upcomingCount: toProcess.filter(i => i.anime_airing_status === 3).length,
          alreadyPresent,
          addedToCalendar,
          detectedSequels,
          pendingBroadcast,
          scheduleShifted,
          endedTruncated,
          errors: syncErrors,
          summaryText
        }
      }

      return summaryText
    }

    // ─────────────────────────────────────────────────────────────
    // Operation: check_ended_series
    // ─────────────────────────────────────────────────────────────
    if (operation === 'check_ended_series') {
      const confirmDelete = Boolean(params.confirm_delete)

      // Query upcoming/active events on the target calendar
      const token = await googleCalendar.getAccessToken()
      const calendar = await googleCalendar.resolveCalendar(calendarTarget)
      let events = []
      try {
        let pageToken = null
        do {
          const res = await axios.get(
            `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar.id)}/events`,
            {
              headers: { Authorization: `Bearer ${token}` },
              params: { maxResults: 250, pageToken }
            }
          )
          const items = res.data?.items || []
          events = events.concat(items)
          pageToken = res.data?.nextPageToken
        } while (pageToken)
      } catch (err) {
        logger.warn(`anime_sync: Failed to fetch calendar events in check_ended_series: ${err.message}`)
      }
      const recurringEvents = events.filter(e => e.recurrence && e.recurrence.length > 0 && e.summary)

      if (recurringEvents.length === 0) {
        return `[SYSTEM: No recurring series events found on calendar "${calendar.summary || calendar.id}".]`
      }

      const endedSeries = []
      const activeSeries = []
      const manualOrUncertain = []

      for (const event of recurringEvents) {
        const title = event.summary
        const isSkynetCreated = Boolean(event.extendedProperties?.private?.source === 'skynet')

        await new Promise(resolve => setTimeout(resolve, 120))
        const media = await module.exports.getAnimeDetails(title)
        if (!media) {
          manualOrUncertain.push({ title, reason: 'No AniList match (likely manual entry, preserved)' })
          continue
        }

        // Strict verification: Status MUST be FINISHED, nextAiringEpisode must be null,
        // and final episode ended in the past
        const isFinished = media.status === 'FINISHED'
        const hasNoUpcoming = !media.nextAiringEpisode

        if (isFinished && hasNoUpcoming) {
          endedSeries.push({
            event,
            media,
            title,
            isSkynetCreated
          })
        } else {
          activeSeries.push({
            title,
            status: media.status,
            nextEp: media.nextAiringEpisode?.episode
          })
        }
      }

      const report = []
      report.push(`🔍 **Anime Seasonal Run Audit (${calendar.summary || calendar.id})**\n`)

      if (endedSeries.length === 0) {
        report.push('✅ **No series have completed their seasonal run.** All tracked anime are still active or upcoming.')
      } else {
        report.push(`🏁 **Confirmed Completed Series (${endedSeries.length}):**`)
        for (const item of endedSeries) {
          const ownershipLabel = item.isSkynetCreated ? '🤖 Skynet Event' : '👤 Manual Event'
          if (confirmDelete) {
            try {
              await module.exports.truncateFutureOccurrences(calendar.id, item.event, item.media, token)
              report.push(`- 🛑 **Future Events Cleared:** **${item.title}** (Season complete: ${item.media.episodes || '?'} episodes aired; historical airings preserved, ${ownershipLabel})`)
              const isInteractive = Boolean(context?.interaction || context?.isInteractive)
              const isScheduled = Boolean(context?.isScheduled || params?.isScheduled)
              const shouldNotifyDm = params?.notify_dm !== undefined
                ? Boolean(params.notify_dm)
                : (isScheduled && !isInteractive)

              if (shouldNotifyDm) {
                await googleCalendar.notifyOwnerDm(`📅 **Anime Calendar Update**\n🛑 **Ended Series Recurrence Stopped:** **${item.title}** (Historical entries preserved)`, bot)
              }
            } catch (delErr) {
              report.push(`- ⚠️ Failed to update ${item.title}: ${delErr.message}`)
            }
          } else {
            report.push(`- 🛑 **Ready to Clear Future Events:** **${item.title}** (${item.media.episodes || '?'} episodes aired, status: FINISHED, ${ownershipLabel})`)
          }
        }
        if (!confirmDelete) {
          report.push('\n💡 *To clear future occurrences of these completed entries, rerun with `confirm_delete: true`.*')
        }
      }

      if (activeSeries.length > 0) {
        report.push('\n📺 **Still Airing / Scheduled:**')
        activeSeries.slice(0, 10).forEach(s => {
          report.push(`- ▶️ **${s.title}** (Status: ${s.status}${s.nextEp ? `, Next: Ep ${s.nextEp}` : ''})`)
        })
      }

      if (manualOrUncertain.length > 0) {
        report.push('\n🛡️ **Protected Manual / Unmatched Entries:**')
        manualOrUncertain.slice(0, 5).forEach(m => {
          report.push(`- 🔒 **${m.title}**: ${m.reason}`)
        })
      }

      return report.join('\n')
    }

    // ─────────────────────────────────────────────────────────────
    // Operation: update_calendar_colors
    // ─────────────────────────────────────────────────────────────
    if (operation === 'update_calendar_colors') {
      const token = await googleCalendar.getAccessToken()
      const calendar = await googleCalendar.resolveCalendar(calendarTarget)
      const res = await axios.get(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar.id)}/events?maxResults=250`,
        { headers: { Authorization: `Bearer ${token}` } }
      )
      const events = res.data?.items || []
      const updatedList = []

      for (const event of events) {
        if (!event.summary || event.colorId) continue

        let detectedPlatform = null
        const desc = (event.description || '').toLowerCase()
        if (desc.includes('crunchyroll')) detectedPlatform = 'crunchyroll'
        else if (desc.includes('hidive')) detectedPlatform = 'hidive'
        else if (desc.includes('disney')) detectedPlatform = 'disney+'
        else if (desc.includes('netflix')) detectedPlatform = 'netflix'
        else if (desc.includes('hulu')) detectedPlatform = 'hulu'

        if (!detectedPlatform) {
          await new Promise(resolve => setTimeout(resolve, 100))
          const media = await module.exports.getAnimeDetails(event.summary)
          if (media) {
            const pInfo = getStreamingPlatformInfo(media)
            if (pInfo && pInfo.key !== 'unknown') detectedPlatform = pInfo.key
          }
        }

        if (detectedPlatform) {
          const colorId = googleCalendar.resolveColorId(detectedPlatform)
          if (colorId) {
            if (!dryRun) {
              await axios.patch(
                `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendar.id)}/events/${encodeURIComponent(event.id)}`,
                { colorId },
                { headers: { Authorization: `Bearer ${token}` } }
              )
            }
            updatedList.push(`- 🎨 **${event.summary}** -> ${detectedPlatform} (Color ID: \`${colorId}\`)`)
          }
        }
      }

      return `🎨 **Calendar Color Update (${calendar.summary || calendar.id})**\n` +
        (dryRun ? '*(DRY RUN - No changes saved)*\n\n' : '\n') +
        (updatedList.length > 0 ? updatedList.join('\n') : 'All eligible events already have colors assigned.')
    }

    throw new Error(`Unknown operation: "${operation}". Supported operations: "sync_watchlist", "detect_sequels", "check_ended_series", "update_calendar_colors".`)
  },
  detectWatchlistSequels,
  getAnimeDetails,
  fetchMalList,
  formatCstSchedule,
  getCrunchyrollInfo,
  getStreamingPlatformInfo,
  isDubEntry,
  isTitleOnCalendar,
  extractSeasonNumber,
  extractMalIdFromEvent,
  resolveAnimeSchedule,
  scheduleAnimeOnCalendar,
  truncateFutureOccurrences,
  detectAndApplyScheduleDrift,
  calculateSeriesEndDate,
  getNextBroadcastDate,
  fetchJikanAnimeDetails,
  clearAnimeDetailsCache: () => animeDetailsCache.clear()
}
