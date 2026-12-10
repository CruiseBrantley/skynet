const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFile } = require('child_process')
const { promisify } = require('util')
const logger = require('../../logger')

const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_MS = 15000
const MAX_TIMEOUT_MS = 30000
const MAX_OUTPUT_CHARS = 8000
const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024 // 5 MB

module.exports = {
  name: 'run_code',
  description: 'Executes a Node.js (javascript) or Python (python) script in an isolated temporary scratch directory for calculations, CSV/JSON data analysis, simulations, or generating charts/files. Captures stdout/stderr cleanly and attaches any generated output files (e.g. PNG charts, CSVs) to Discord when in a Discord channel.',
  schema: {
    language: {
      type: 'string',
      description: 'Runtime language: "javascript" (or "node"/"js") or "python" (or "py"). Default: "python".'
    },
    code: {
      type: 'string',
      description: 'The complete script source code to execute. Any files written to the current working directory (e.g. "chart.png", "results.csv") are automatically detected as output artifacts.'
    },
    timeout_ms: {
      type: 'number',
      description: 'Optional execution timeout in ms (default: 15000, max: 30000).'
    },
    send_artifacts: {
      type: 'boolean',
      description: 'If true (default) and running in Discord, automatically upload generated output files (images/CSVs) to the channel.'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const code = String(params.code || '')
    if (!code.trim()) {
      return { success: false, error: 'Parameter "code" is required for run_code.' }
    }

    const rawLang = String(params.language || 'python').toLowerCase().trim()
    const isJs = rawLang === 'javascript' || rawLang === 'js' || rawLang === 'node'
    const isPy = rawLang === 'python' || rawLang === 'py' || rawLang === 'python3'
    if (!isJs && !isPy) {
      return { success: false, error: `Unsupported language "${rawLang}". Use "python" or "javascript".` }
    }

    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, parseInt(params.timeout_ms, 10) || DEFAULT_TIMEOUT_MS))
    const sendArtifacts = params.send_artifacts !== false

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skynet-run-'))
    const scriptName = isJs ? 'script.mjs' : 'script.py'
    const scriptPath = path.join(workDir, scriptName)

    const startTime = Date.now()
    try {
      fs.writeFileSync(scriptPath, code, 'utf8')

      const bin = isJs ? process.execPath : 'python3'
      const args = [scriptPath]

      let stdout = ''
      let stderr = ''
      let exitCode = 0

      try {
        const res = await execFileAsync(bin, args, {
          cwd: workDir,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          env: {
            PATH: process.env.PATH,
            HOME: workDir,
            TMPDIR: workDir,
            MPLBACKEND: 'Agg' // Headless matplotlib support
          }
        })
        stdout = res.stdout || ''
        stderr = res.stderr || ''
      } catch (execErr) {
        stdout = execErr.stdout || ''
        stderr = execErr.stderr || execErr.message || ''
        exitCode = typeof execErr.code === 'number' ? execErr.code : 1
        if (execErr.killed) {
          stderr = `${stderr}\nExecution timed out after ${timeoutMs}ms.`.trim()
        }
      }

      // Detect any generated output files (excluding the script itself)
      const createdFiles = fs.readdirSync(workDir)
        .filter(f => f !== scriptName && !f.startsWith('.'))
        .map(f => {
          const full = path.join(workDir, f)
          const stat = fs.statSync(full)
          return stat.isFile() && stat.size <= MAX_ARTIFACT_BYTES ? { name: f, full, size: stat.size } : null
        })
        .filter(Boolean)
        .slice(0, 4)

      const uploadedArtifacts = []
      if (sendArtifacts && createdFiles.length > 0 && channel && typeof channel.send === 'function') {
        try {
          await channel.send({
            files: createdFiles.map(f => ({ attachment: fs.readFileSync(f.full), name: f.name }))
          })
          uploadedArtifacts.push(...createdFiles.map(f => f.name))
        } catch (uploadErr) {
          logger.warn(`run_code: Failed to upload artifacts to channel: ${uploadErr.message}`)
        }
      }

      const trim = (s) => (s.length > MAX_OUTPUT_CHARS ? s.slice(0, MAX_OUTPUT_CHARS) + '\n...(truncated)' : s)

      return {
        success: exitCode === 0,
        language: isJs ? 'javascript' : 'python',
        exit_code: exitCode,
        stdout: trim(stdout.trim()),
        ...(stderr.trim() ? { stderr: trim(stderr.trim()) } : {}),
        ...(createdFiles.length > 0 ? { artifacts: createdFiles.map(f => ({ name: f.name, bytes: f.size })) } : {}),
        ...(uploadedArtifacts.length > 0 ? { uploaded_to_channel: uploadedArtifacts } : {}),
        duration_ms: Date.now() - startTime
      }
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true })
      } catch (_) {}
    }
  }
}
