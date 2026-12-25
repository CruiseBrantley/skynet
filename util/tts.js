const fs = require('fs')
const path = require('path')
const readline = require('readline')
const { spawn } = require('child_process')
const logger = require('../logger')

const PROJECT_ROOT = path.join(__dirname, '..')
const VENV_PYTHON = path.join(PROJECT_ROOT, '.venv/bin/python3')
const WORKER_SCRIPT = path.join(__dirname, 'kokoro_worker.py')
const KOKORO_MODEL = path.join(PROJECT_ROOT, 'tts_engine/kokoro-v1.0.onnx')
const KOKORO_VOICES = path.join(PROJECT_ROOT, 'tts_engine/voices-v1.0.bin')
const VOICE_CONFIG_FILE = path.join(PROJECT_ROOT, 'data/voice_config.json')
const PIPER_BIN = path.join(PROJECT_ROOT, 'tts_engine/piper_venv/bin/piper')

const KOKORO_EN_VOICES = [
  // American Male
  { id: 'am_adam', label: 'Adam', group: 'American Male' },
  { id: 'am_echo', label: 'Echo', group: 'American Male' },
  { id: 'am_eric', label: 'Eric', group: 'American Male' },
  { id: 'am_fenrir', label: 'Fenrir', group: 'American Male' },
  { id: 'am_liam', label: 'Liam', group: 'American Male' },
  { id: 'am_michael', label: 'Michael', group: 'American Male' },
  { id: 'am_onyx', label: 'Onyx', group: 'American Male' },
  { id: 'am_puck', label: 'Puck', group: 'American Male' },
  { id: 'am_santa', label: 'Santa', group: 'American Male' },
  // American Female
  { id: 'af_alloy', label: 'Alloy', group: 'American Female' },
  { id: 'af_aoede', label: 'Aoede', group: 'American Female' },
  { id: 'af_bella', label: 'Bella', group: 'American Female' },
  { id: 'af_heart', label: 'Heart', group: 'American Female' },
  { id: 'af_jessica', label: 'Jessica', group: 'American Female' },
  { id: 'af_kore', label: 'Kore', group: 'American Female' },
  { id: 'af_nicole', label: 'Nicole', group: 'American Female' },
  { id: 'af_nova', label: 'Nova', group: 'American Female' },
  { id: 'af_river', label: 'River', group: 'American Female' },
  { id: 'af_sarah', label: 'Sarah', group: 'American Female' },
  { id: 'af_sky', label: 'Sky', group: 'American Female' },
  // British Male
  { id: 'bm_daniel', label: 'Daniel', group: 'British Male' },
  { id: 'bm_fable', label: 'Fable', group: 'British Male' },
  { id: 'bm_george', label: 'George', group: 'British Male' },
  { id: 'bm_lewis', label: 'Lewis', group: 'British Male' },
  // British Female
  { id: 'bf_alice', label: 'Alice', group: 'British Female' },
  { id: 'bf_emma', label: 'Emma', group: 'British Female' },
  { id: 'bf_isabella', label: 'Isabella', group: 'British Female' },
  { id: 'bf_lily', label: 'Lily', group: 'British Female' }
]
const VALID_VOICE_IDS = new Set(KOKORO_EN_VOICES.map(v => v.id))

function getActiveVoice () {
  try {
    if (fs.existsSync(VOICE_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(VOICE_CONFIG_FILE, 'utf8'))
      if (parsed?.voice && VALID_VOICE_IDS.has(parsed.voice)) return parsed.voice
    }
  } catch (_) {}
  return process.env.KOKORO_VOICE || 'bm_george'
}

function setActiveVoice (voiceId) {
  const clean = String(voiceId || '').trim()
  if (!VALID_VOICE_IDS.has(clean)) {
    throw new Error(`Unknown voice "${clean}"`)
  }
  const dir = path.dirname(VOICE_CONFIG_FILE)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(VOICE_CONFIG_FILE, JSON.stringify({ voice: clean }, null, 2), 'utf8')
  process.env.KOKORO_VOICE = clean
  return clean
}

const IDLE_SHUTDOWN_MS = 5 * 60 * 1000 // Release ~300MB RAM after 5 min idle

let workerProc = null
let workerReadyPromise = null
let idleTimer = null
let queueTail = Promise.resolve()

function hasKokoro () {
  return fs.existsSync(VENV_PYTHON) &&
    fs.existsSync(WORKER_SCRIPT) &&
    fs.existsSync(KOKORO_MODEL) &&
    fs.existsSync(KOKORO_VOICES)
}

function stopWorker () {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  if (workerProc) {
    try { workerProc.kill('SIGTERM') } catch (_) {}
    workerProc = null
    workerReadyPromise = null
  }
}

function touchIdleTimer () {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    logger.info('TTS: Shutting down idle Kokoro worker to free RAM.')
    stopWorker()
  }, IDLE_SHUTDOWN_MS)
  if (idleTimer.unref) idleTimer.unref()
}

function ensureKokoroWorker () {
  if (workerProc && workerReadyPromise && !workerProc.killed) {
    touchIdleTimer()
    return workerReadyPromise
  }

  stopWorker()

  workerReadyPromise = new Promise((resolve, reject) => {
    const proc = spawn(VENV_PYTHON, [WORKER_SCRIPT, KOKORO_MODEL, KOKORO_VOICES], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    workerProc = proc

    const rl = readline.createInterface({ input: proc.stdout })
    proc._rl = rl
    proc._pending = null

    let stderrBuf = ''
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString()
    })

    let settledReady = false
    const readyTimer = setTimeout(() => {
      if (!settledReady) {
        settledReady = true
        stopWorker()
        reject(new Error('Kokoro worker timed out during startup'))
      }
    }, 30000)

    rl.on('line', (line) => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch (_) {
        return
      }
      if (!settledReady && msg.ready) {
        settledReady = true
        clearTimeout(readyTimer)
        logger.info(`TTS: Kokoro-82M worker ready (${msg.load_ms}ms)`)
        touchIdleTimer()
        resolve(proc)
        return
      }
      if (proc._pending) {
        const { resolveReq, rejectReq, timer } = proc._pending
        proc._pending = null
        clearTimeout(timer)
        if (msg.ok) resolveReq(msg)
        else rejectReq(new Error(msg.error || 'Kokoro synthesis failed'))
      }
    })

    proc.on('exit', (code) => {
      clearTimeout(readyTimer)
      if (!settledReady) {
        settledReady = true
        reject(new Error(`Kokoro worker exited (${code}): ${stderrBuf.slice(0, 200)}`))
      }
      if (proc._pending) {
        const { rejectReq, timer } = proc._pending
        proc._pending = null
        clearTimeout(timer)
        rejectReq(new Error(`Kokoro worker exited mid-request (${code})`))
      }
      if (workerProc === proc) {
        workerProc = null
        workerReadyPromise = null
      }
    })
  })

  return workerReadyPromise
}

function synthesizeWithKokoro (text, outPath, { voice, speed = 1.05 } = {}) {
  const run = async () => {
    const proc = await ensureKokoroWorker()
    touchIdleTimer()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (proc._pending) proc._pending = null
        stopWorker()
        reject(new Error('Kokoro synthesis timed out'))
      }, 25000)

      proc._pending = { resolveReq: resolve, rejectReq: reject, timer }
      proc.stdin.write(JSON.stringify({
        text,
        out: outPath,
        voice: voice || getActiveVoice(),
        speed
      }) + '\n')
    })
  }

  // Serialize requests to the single worker process
  const next = queueTail.then(run, run)
  queueTail = next.catch(() => {})
  return next
}

function synthesizeWithPiper (text, outPath) {
  return new Promise((resolve, reject) => {
    const ttsModelFile = process.env.TTS_MODEL || 'en_US-danny-low.onnx'
    const modelPath = path.join(PROJECT_ROOT, 'tts_engine', ttsModelFile)
    if (!fs.existsSync(PIPER_BIN) || !fs.existsSync(modelPath)) {
      return reject(new Error('Local Piper TTS engine not installed'))
    }

    const proc = spawn(PIPER_BIN, ['--model', modelPath, '--output_file', outPath], {
      stdio: ['pipe', 'ignore', 'pipe']
    })
    let stderr = ''
    proc.stderr.on('data', (c) => { stderr += c.toString() })

    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch (_) {}
      reject(new Error('Piper synthesis timed out'))
    }, 20000)

    proc.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })

    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 || !fs.existsSync(outPath)) {
        return reject(new Error(`Piper exited ${code}: ${stderr.slice(0, 200)}`))
      }
      resolve({ ok: true, engine: 'piper' })
    })

    proc.stdin.write(text + '\n')
    proc.stdin.end()
  })
}

/**
 * Synthesizes text to a WAV file at outPath using Kokoro-82M (with automatic Piper fallback).
 */
async function synthesizeToWav (text, outPath, options = {}) {
  if (hasKokoro()) {
    try {
      const res = await synthesizeWithKokoro(text, outPath, options)
      return { engine: 'kokoro', ...res }
    } catch (err) {
      logger.warn(`TTS: Kokoro failed (${err.message}); falling back to Piper.`)
    }
  }
  return synthesizeWithPiper(text, outPath)
}

module.exports = {
  synthesizeToWav,
  hasKokoro,
  stopWorker,
  KOKORO_EN_VOICES,
  getActiveVoice,
  setActiveVoice
}
