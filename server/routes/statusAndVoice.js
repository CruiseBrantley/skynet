const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFile } = require('child_process')
const { promisify } = require('util')

const execFileAsync = promisify(execFile)

/**
 * Registers runtime status, GPU warmup, artifact serving, and local Kokoro TTS / Whisper STT routes.
 */
function registerStatusAndVoiceRoutes (server, { authManager, coreOrBot, webArtifactsDir, logger }) {
  // Localhost-only internal runtime status endpoint (used by scripts/safe-restart.js to wait for idle)
  server.get('/api/internal/status', (req, res) => {
    const remote = req.socket?.remoteAddress || req.ip || ''
    const isDirectLoopback = (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') &&
      !req.headers['x-forwarded-for'] && !req.headers['x-real-ip']
    if (!isDirectLoopback) {
      return res.status(403).json({ error: 'Forbidden' })
    }
    const { hasAnyChannelInFlight, getInFlightChannels, getInFlightCount } = require('../../util/inFlightChannels')
    return res.status(200).json({
      ok: true,
      busy: hasAnyChannelInFlight(),
      inFlightCount: getInFlightCount(),
      inFlightChannels: getInFlightChannels(),
      uptimeSeconds: Math.round(process.uptime())
    })
  })

  // Live Bot & Homelab Status Endpoint (GET /api/chat/status) — reads shared util/nodeHealth monitor
  server.get('/api/chat/status', async (req, res) => {
    const session = authManager.resolveSession(req)
    const { hasAnyChannelInFlight, getInFlightCount } = require('../../util/inFlightChannels')
    const bgRegistry = require('../../util/backgroundTaskRegistry')
    const nodeHealth = require('../../util/nodeHealth')
    const { hasKokoro, getActiveVoice } = require('../../util/tts')

    const nodes = await nodeHealth.getSnapshot()

    const activeTasks = bgRegistry.getActiveTasks()
    const recentTasks = session ? bgRegistry.getRecentTasks(5) : []
    const inFlightCount = getInFlightCount()
    const busy = hasAnyChannelInFlight() || activeTasks.length > 0
    const anyMainGpuUp = nodes.some(n => (n.id === 'primary' || n.id === 'secondary') && n.online)
    const state = busy ? 'working' : (anyMainGpuUp ? 'online' : 'degraded')

    let scheduledTasks = []
    if (session) {
      try {
        const tasksFile = path.join(__dirname, '../../data/agent_tasks.json')
        if (fs.existsSync(tasksFile)) {
          const parsed = JSON.parse(fs.readFileSync(tasksFile, 'utf8'))
          if (Array.isArray(parsed)) {
            scheduledTasks = parsed
              .filter(t => t && (session.isOwner || t.userId === session.userId))
              .sort((a, b) => (a.scheduledAt || 0) - (b.scheduledAt || 0))
              .slice(0, 6)
              .map(t => ({
                id: t.id,
                description: String(t.description || t.action || 'Scheduled task').slice(0, 90),
                action: t.action,
                repeat: t.repeat || null,
                scheduledAt: t.scheduledAt || null
              }))
          }
        }
      } catch (_) {}
    }

    const discordAdapter = coreOrBot?.getClient?.('discord') || (coreOrBot?.id === 'discord' ? coreOrBot : null)
    const discordOnline = Boolean(discordAdapter?.client?.isReady?.())
    const watchdog = require('../../util/responsivenessWatchdog')
    const responsiveness = watchdog.getLastSnapshot()

    return res.status(200).json({
      ok: true,
      state,
      busy,
      inFlightCount,
      uptimeSeconds: Math.round(process.uptime()),
      discordOnline,
      nodes,
      responsiveness,
      voice: {
        tts: hasKokoro() ? `Kokoro-82M (${getActiveVoice()})` : 'Piper',
        activeVoice: getActiveVoice(),
        stt: fs.existsSync(path.join(__dirname, '../../tts_engine/ggml-large-v3-turbo-q5_0.bin')) ? 'Whisper Large-v3-Turbo' : 'Whisper Base'
      },
      activeTasks: session ? activeTasks : activeTasks.map(t => ({ id: t.id, type: t.type, status: t.status, startedAt: t.startedAt })),
      recentTasks,
      scheduledTasks
    })
  })

  // On-demand GPU model pre-warm endpoint (POST /api/chat/warmup)
  server.post('/api/chat/warmup', async (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required to warm up models.' })
    const nodeId = String(req.body?.nodeId || 'primary').trim()
    const nodeHealth = require('../../util/nodeHealth')
    const result = await nodeHealth.warmNode(nodeId)
    return res.status(result.ok ? 200 : 502).json(result)
  })

  // Serve generated Web Chat artifacts (charts, screenshots, CSVs from run_code / browse_page / send_file)
  server.get(['/api/chat/artifacts/:filename', '/api/artifacts/:filename'], (req, res) => {
    const rawName = String(req.params.filename || '')
    const safeName = path.basename(rawName)
    if (!safeName || safeName !== rawName || safeName.startsWith('.')) {
      return res.status(400).json({ error: 'Invalid artifact filename' })
    }
    const fullPath = path.join(webArtifactsDir, safeName)
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'Artifact not found' })
    }
    res.setHeader('Cache-Control', 'public, max-age=86400')
    return res.sendFile(fullPath)
  })

  // List available Kokoro English voices (GET /api/chat/tts/voices)
  server.get('/api/chat/tts/voices', (req, res) => {
    const { KOKORO_EN_VOICES, getActiveVoice } = require('../../util/tts')
    return res.status(200).json({ ok: true, active: getActiveVoice(), voices: KOKORO_EN_VOICES })
  })

  // Switch active default Kokoro voice (POST /api/chat/tts/voice, owner-only)
  server.post('/api/chat/tts/voice', (req, res) => {
    const session = authManager.resolveSession(req)
    if (!session) return res.status(401).json({ error: 'Authentication required.' })
    if (!session.isOwner) return res.status(403).json({ error: 'Owner access required.' })
    const { setActiveVoice } = require('../../util/tts')
    try {
      const active = setActiveVoice(req.body?.voice)
      logger.info(`TTS: Active Kokoro voice changed to "${active}"`)
      return res.status(200).json({ ok: true, active })
    } catch (err) {
      return res.status(400).json({ error: err.message })
    }
  })

  // Local Neural TTS Endpoint (POST /api/chat/tts) using Kokoro-82M (with Piper fallback)
  server.post('/api/chat/tts', async (req, res) => {
    const rawText = String(req.body?.text || '').trim()
    if (!rawText) {
      return res.status(400).json({ error: 'Missing "text" field' })
    }

    const cleanText = rawText
      .replace(/```[\s\S]*?```/g, ' code block omitted. ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[*_~`#>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1500)

    if (!cleanText) {
      return res.status(400).json({ error: 'No speakable text after sanitization' })
    }

    const { synthesizeToWav } = require('../../util/tts')
    const tmpWav = path.join(os.tmpdir(), `skynet-tts-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.wav`)

    try {
      const voice = typeof req.body?.voice === 'string' ? req.body.voice.trim() : undefined
      await synthesizeToWav(cleanText, tmpWav, { voice })
      const audioBuf = fs.readFileSync(tmpWav)
      res.setHeader('Content-Type', 'audio/wav')
      res.setHeader('Cache-Control', 'no-store')
      return res.status(200).send(audioBuf)
    } catch (err) {
      logger.warn(`Server TTS failed: ${err.message}`)
      return res.status(503).json({ error: 'TTS synthesis failed' })
    } finally {
      try { if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav) } catch (_) {}
    }
  })

  // Local Whisper STT Endpoint (POST /api/chat/stt) — browser-agnostic, zero Google cloud dependency
  server.post('/api/chat/stt', async (req, res) => {
    const rawAudio = String(req.body?.audio || '').trim()
    if (!rawAudio) {
      return res.status(400).json({ success: false, error: 'Missing "audio" field' })
    }

    const whisperBin = fs.existsSync('/opt/homebrew/bin/whisper-cli')
      ? '/opt/homebrew/bin/whisper-cli'
      : 'whisper-cli'
    const ffmpegBin = fs.existsSync('/opt/homebrew/bin/ffmpeg')
      ? '/opt/homebrew/bin/ffmpeg'
      : 'ffmpeg'
    const preferredModel = path.join(__dirname, '../../tts_engine', process.env.WHISPER_MODEL || 'ggml-large-v3-turbo-q5_0.bin')
    const fallbackModel = path.join(__dirname, '../../tts_engine', 'ggml-base.en.bin')
    const modelPath = fs.existsSync(preferredModel) ? preferredModel : fallbackModel

    if (!fs.existsSync(modelPath)) {
      return res.status(503).json({ success: false, error: 'Local Whisper model not installed' })
    }

    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    const match = rawAudio.match(/^data:audio\/([a-z0-9+.-]+)(?:;[^,]*)?,(.*)$/i)
    const ext = match ? match[1].replace(/[^a-z0-9]/gi, '').slice(0, 8) : 'webm'
    const b64 = match ? match[2] : rawAudio
    const tmpIn = path.join(os.tmpdir(), `skynet-stt-in-${id}.${ext || 'webm'}`)
    const tmpWav = path.join(os.tmpdir(), `skynet-stt-${id}.wav`)

    try {
      const buf = Buffer.from(b64, 'base64')
      if (!buf.length || buf.length > 12 * 1024 * 1024) {
        return res.status(400).json({ success: false, error: 'Invalid or oversized audio payload' })
      }
      fs.writeFileSync(tmpIn, buf)

      await execFileAsync(ffmpegBin, ['-y', '-i', tmpIn, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', tmpWav], {
        timeout: 15000
      })

      const { stdout } = await execFileAsync(whisperBin, ['-m', modelPath, '-f', tmpWav, '--no-timestamps', '-l', 'en'], {
        timeout: 30000,
        maxBuffer: 2 * 1024 * 1024
      })

      const text = String(stdout || '')
        .replace(/\[(?:BLANK_AUDIO|MUSIC|NOISE|SILENCE|INAUDIBLE)\]/gi, '')
        .replace(/\s+/g, ' ')
        .trim()

      return res.status(200).json({ success: true, text })
    } catch (err) {
      logger.warn(`Server STT failed: ${err.message}`)
      return res.status(500).json({ success: false, error: 'Speech transcription failed' })
    } finally {
      try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn) } catch (_) {}
      try { if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav) } catch (_) {}
    }
  })
}

module.exports = { registerStatusAndVoiceRoutes }
