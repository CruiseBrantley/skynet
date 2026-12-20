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
const PIPER_BIN = path.join(PROJECT_ROOT, 'tts_engine/piper_venv/bin/piper')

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
        voice: voice || process.env.KOKORO_VOICE || 'bm_george',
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
  stopWorker
}
