const { spawn, execFile } = require('child_process')
const { PassThrough } = require('stream')
const path = require('path')
const fs = require('fs')
const play = require('play-dl')
const logger = require('../logger')

const { YT_DLP, YT_DLP_UPDATE_CMD, COOKIE_FILE, FFMPEG, TEMP_DIR } = require('./paths')

let _voice
function getVoice () {
  if (!_voice) _voice = require('@discordjs/voice')
  return _voice
}

// Gentle V-Shaped EQ Filter: +2dB below 120Hz (Warm Bass), +1.5dB above 8000Hz (Smooth Treble/Air)
const EQ_FILTER = 'bass=g=2:f=120:w=0.5,treble=g=1.5:f=8000:w=0.5'

/**
 * Get yt-dlp cookie args if the cookie file exists.
 */
function getCookieArgs () {
  return fs.existsSync(COOKIE_FILE) ? ['--cookies', COOKIE_FILE] : []
}

/**
 * Extract YouTube video ID from URL.
 */
function extractVideoId (url) {
  const regex = /(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/ // eslint-disable-line no-useless-escape
  const match = url.match(regex)
  return match ? match[1] : null
}

/**
 * Parse a timestamp string or number into seconds.
 * Supports: 83, "83", "83.5", "1:23", "1:02:15", "1m23s", "1h2m3s", "45s".
 * Returns null if empty or invalid.
 */
function parseTimestamp (input) {
  if (input === null || input === undefined || input === '') return null
  if (typeof input === 'number') {
    return Number.isFinite(input) && input >= 0 ? input : null
  }
  const str = String(input).trim().toLowerCase()
  if (!str) return null

  // Plain numeric seconds (e.g. "83" or "83.5")
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const n = parseFloat(str)
    return Number.isFinite(n) && n >= 0 ? n : null
  }

  // Colon format: mm:ss or hh:mm:ss (optional decimals on seconds)
  if (/^\d+:\d{1,2}(?::\d{1,2})?(?:\.\d+)?$/.test(str)) {
    const parts = str.split(':').map(Number)
    if (parts.some(p => !Number.isFinite(p) || p < 0)) return null
    if (parts.length === 2) return parts[0] * 60 + parts[1]
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  }

  // Shorthand format: 1h2m3s, 2m30s, 45s
  const hmsMatch = str.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/)
  if (hmsMatch && (hmsMatch[1] || hmsMatch[2] || hmsMatch[3])) {
    const h = hmsMatch[1] ? parseInt(hmsMatch[1], 10) : 0
    const m = hmsMatch[2] ? parseInt(hmsMatch[2], 10) : 0
    const s = hmsMatch[3] ? parseFloat(hmsMatch[3]) : 0
    return h * 3600 + m * 60 + s
  }

  return null
}

/**
 * Extract start/end timestamps from YouTube URL query parameters (?t=, &start=, &end=).
 */
function extractTimestampsFromUrl (url) {
  if (!url || typeof url !== 'string') return { startSeconds: null, endSeconds: null }
  try {
    const parsed = new URL(url)
    const rawStart = parsed.searchParams.get('t') || parsed.searchParams.get('start')
    const rawEnd = parsed.searchParams.get('end')
    const startSeconds = parseTimestamp(rawStart)
    const endSeconds = parseTimestamp(rawEnd)
    return { startSeconds, endSeconds }
  } catch {
    return { startSeconds: null, endSeconds: null }
  }
}

/**
 * Format seconds into M:SS or H:MM:SS for display.
 */
function formatTimestamp (seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * Downloads a YouTube video's audio to a local temp file.
 * Returns the absolute path to the downloaded file.
 */
async function downloadVideo (url, allowCookies = true, retriedUpdate = false) {
  const videoId = extractVideoId(url)
  if (!videoId) throw new Error('Could not extract video ID')

  const targetPath = path.join(TEMP_DIR, `${videoId}.opus`)

  if (fs.existsSync(targetPath)) {
    logger.info(`Using cached audio for ${videoId}`)
    const infoPath = `${targetPath}.info.json`
    if (fs.existsSync(infoPath)) {
      enrichMetadataFromInfoJson(videoId, infoPath)
    }
    return targetPath
  }

  logger.info(`Downloading audio for ${videoId} (cookies: ${allowCookies})...`)
  return new Promise((resolve, reject) => {
    const cookies = allowCookies ? getCookieArgs() : []
    const args = [
      ...cookies,
      '--js-runtimes', 'node:/opt/homebrew/bin/node',
      '--remote-components', 'ejs:github',
      '--no-playlist', // Prevent yt-dlp from downloading an entire playlist if the URL contains a list= ID
      '-f', 'bestaudio',
      '-x', '--audio-format', 'opus',
      '--write-info-json', // Write metadata alongside the audio
      '-o', targetPath,
      url
    ]

    execFile(YT_DLP, args, {
      env: { ...process.env, PATH: `${process.env.PATH}:/opt/homebrew/bin` }
    }, (err) => {
      const infoPath = `${targetPath}.info.json`

      if (err) {
        if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath)
        if (fs.existsSync(infoPath)) fs.unlinkSync(infoPath)

        // Detect if the failure is due to cookie expiration / bot detection
        const errMsg = err.message || ''
        const isAuthError = errMsg.includes('Sign in to confirm') ||
                                    errMsg.includes('Sign in to view') ||
                                    errMsg.includes('not a bot')
        const isOutdatedOrForbidden = (errMsg.includes('HTTP Error 403') ||
                                      errMsg.includes('older than')) && !retriedUpdate

        if (isOutdatedOrForbidden) {
          logger.warn('YouTube 403 Forbidden or outdated binary detected. Attempting automatic yt-dlp update...')
          try {
            const { execSync } = require('child_process')
            execSync(YT_DLP_UPDATE_CMD, { timeout: 60000 })
            logger.info('yt-dlp updated successfully. Retrying download...')
            return resolve(downloadVideo(url, allowCookies, true))
          } catch (updateErr) {
            logger.error(`Automatic yt-dlp update failed: ${updateErr.message}`)
          }
        }

        if (isAuthError && allowCookies) {
          logger.warn('YouTube bot detection triggered. Attempting automatic cookie re-sync...')
          try {
            const { execSync } = require('child_process')
            execSync('bash scripts/sync-youtube-cookies.sh')
            logger.info('YouTube cookies re-synced successfully. Retrying download...')
            // Retry with fresh cookies
            return resolve(downloadVideo(url, true, retriedUpdate))
          } catch (syncErr) {
            logger.error(`Automatic cookie re-sync failed: ${syncErr.message}`)
          }
        }

        if (allowCookies) {
          logger.warn('yt-dlp download failed with cookies (possibly rate-limited). Retrying without cookies...')
          return resolve(downloadVideo(url, false, retriedUpdate))
        }
        return reject(new Error(`yt-dlp download failed: ${err.message}`))
      }

      // Successfully downloaded, now intercept and cache the rich metadata native to yt-dlp
      if (fs.existsSync(infoPath)) {
        enrichMetadataFromInfoJson(videoId, infoPath)
      }

      resolve(targetPath)
    })
  })
}

/**
 * Run a fast analysis pass to get loudness measurements.
 */
async function analyzeLoudness (filePath) {
  if (!fs.existsSync(filePath)) return null

  return new Promise((resolve) => {
    // Run first-pass analysis with the EQ pre-applied so measurements are perfectly tuned
    const args = [
      '-i', filePath,
      '-af', `${EQ_FILTER},loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json`,
      '-f', 'null',
      '-'
    ]

    const proc = spawn(FFMPEG, args, {
      env: { ...process.env, PATH: `${process.env.PATH}:/opt/homebrew/bin` }
    })

    let jsonOutput = ''
    proc.stderr.on('data', (data) => {
      const str = data.toString()
      // Look for the JSON block in the stderr output
      const match = str.match(/\{[\s\S]*\}/)
      if (match) jsonOutput += match[0]
    })

    proc.on('close', (code) => {
      if (code === 0 && jsonOutput) {
        try {
          const stats = JSON.parse(jsonOutput)
          resolve({
            input_i: stats.input_i,
            input_tp: stats.input_tp,
            input_lra: stats.input_lra,
            input_thresh: stats.input_thresh,
            target_offset: stats.target_offset
          })
        } catch (e) {
          resolve(null)
        }
      } else {
        resolve(null)
      }
    })
  })
}

/**
 * Creates an AudioResource for a given URL using download-then-play strategy for YouTube.
 * @param {string} url - The URL to play
 * @param {object} [opts]
 * @param {number} [opts.seekSeconds=0] - Start playback from this many seconds in.
 * @param {number|null} [opts.endSeconds=null] - Optional end timestamp in seconds (stops playback cleanly for clips).
 * @param {number} [opts.bitrate=64000] - Target bitrate in bps (default 64k).
 * @param {object} [opts.loudnorm] - Measured loudness stats for linear normalization.
 * @returns {Promise<AudioResource>}
 */
async function playVideo (url, { seekSeconds = 0, endSeconds = null, bitrate = 64000, loudnorm = null } = {}) {
  const validEnd = Number.isFinite(endSeconds) && endSeconds > seekSeconds ? endSeconds : null
  const clipTag = validEnd !== null
    ? ` (clip: ${seekSeconds}s-${validEnd}s)`
    : (seekSeconds ? ` (seek: ${seekSeconds}s)` : '')
  logger.info(`Creating AudioResource for: ${url}${clipTag} at ${Math.round(bitrate / 1000)}kbps`)

  try {
    const { createAudioResource, StreamType } = getVoice()
    let sourcePath
    if (url.includes('youtube.com') || url.includes('youtu.be')) {
      sourcePath = await downloadVideo(url)
    } else {
      // Fallback for non-YouTube
      logger.info('Non-YouTube URL, using play-dl direct stream...')
      const stream = await play.stream(url)
      return createAudioResource(stream.stream, {
        inputType: stream.type,
        inlineVolume: false
      })
    }

    let audioFilter = `${EQ_FILTER}`
    if (loudnorm && typeof loudnorm === 'object') {
      const vals = [loudnorm.input_i, loudnorm.input_tp, loudnorm.input_lra, loudnorm.input_thresh, loudnorm.target_offset]
      if (vals.every(v => v !== undefined && v !== null && Number.isFinite(Number(v)))) {
        audioFilter = `${EQ_FILTER},loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${loudnorm.input_i}:measured_TP=${loudnorm.input_tp}:measured_LRA=${loudnorm.input_lra}:measured_thresh=${loudnorm.input_thresh}:offset=${loudnorm.target_offset}:linear=true`
      }
    }

    // Use ffmpeg to stream from the local file (allows for easy seeking and stable transcoding)
    // High-Reliability Mode: Use Raw PCM (s16le) to avoid any container or demuxing issues.
    const ffmpegArgs = [
      '-ss', String(seekSeconds),
      '-i', sourcePath,
      ...(validEnd !== null ? ['-t', String(validEnd - seekSeconds)] : []),
      '-vn',
      '-af', audioFilter,
      '-f', 's16le',
      '-ac', '2',
      '-ar', '48000',
      '-'
    ]

    const ffmpegProcess = spawn(FFMPEG, ffmpegArgs, {
      env: { ...process.env, PATH: `${process.env.PATH}:/opt/homebrew/bin` },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    ffmpegProcess.stderr.on('data', (data) => {
      const msg = data.toString().trim()
      if (msg.includes('Error') || msg.includes('error')) {
        logger.warn(`ffmpeg: ${msg}`)
      }
    })

    // Insert a high-capacity buffer between ffmpeg and Discord.js to prevent stream starvation hitches
    const bufferStream = new PassThrough({ highWaterMark: 1024 * 1024 * 5 }) // 5 MB buffer (~26 seconds of PCM audio)
    ffmpegProcess.stdout.pipe(bufferStream)

    return createAudioResource(bufferStream, {
      inputType: StreamType.Raw,
      inlineVolume: true,
      silencePaddingFrames: 10 // Increase padding frames slightly to handle sudden hitches
    })
  } catch (err) {
    logger.error(`Resource Creation Error: ${err.message}`)
    throw err
  }
}

/**
 * Internal: Parse info.json and update the global metadata cache.
 */
function enrichMetadataFromInfoJson (videoId, infoPath) {
  try {
    const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'))
    const youtube = require('./YouTubeMetadata')

    const enrichedData = {
      title: info.title,
      channel: info.uploader || info.channel || null,
      thumbnail: info.thumbnails?.[0]?.url || info.thumbnail || null,
      durationSeconds: info.duration || null
    }

    // Merge with any existing cached loudnorm stats so we don't drop them
    const existing = youtube.cache.get(videoId) || {}
    youtube._updateCache(videoId, { ...existing, ...enrichedData })

    logger.info(`Natively captured metadata for ${videoId} from yt-dlp extraction phase.`)
  } catch (parseErr) {
    logger.warn(`Failed to parse yt-dlp info json for ${videoId}: ${parseErr.message}`)
  } finally {
    try { fs.unlinkSync(infoPath) } catch (e) {} // Always clean up temp json
  }
}

module.exports = playVideo
module.exports.extractVideoId = extractVideoId
module.exports.downloadVideo = downloadVideo
module.exports.analyzeLoudness = analyzeLoudness
module.exports.parseTimestamp = parseTimestamp
module.exports.extractTimestampsFromUrl = extractTimestampsFromUrl
module.exports.formatTimestamp = formatTimestamp
