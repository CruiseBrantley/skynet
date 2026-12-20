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
      description: 'The complete script source code to execute. Save any output charts/files to the current working directory using a relative filename (e.g. "chart.png", "results.csv" — NOT "/tmp/chart.png") so they are automatically detected and uploaded to the user.'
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

      const venvPython = path.join(__dirname, '../../.venv/bin/python3')
      const bin = isJs ? process.execPath : (fs.existsSync(venvPython) ? venvPython : 'python3')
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
            HOME: process.env.HOME || workDir,
            TMPDIR: workDir,
            MPLCONFIGDIR: path.join(os.tmpdir(), 'skynet-mplconfig'),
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

      // Detect any generated output files recursively (up to depth 2, excluding the script itself)
      const createdFiles = []
      const scanDir = (dir, depth = 0) => {
        if (depth > 2) return
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue
          if (depth === 0 && entry.name === scriptName) continue
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            scanDir(full, depth + 1)
          } else if (entry.isFile()) {
            const stat = fs.statSync(full)
            if (stat.size > 0 && stat.size <= MAX_ARTIFACT_BYTES) {
              createdFiles.push({ name: entry.name, full, size: stat.size })
            }
          }
        }
      }
      scanDir(workDir)

      // Fallback: if the script hardcoded a /tmp/... output path (e.g. plt.savefig('/tmp/chart.png')), rescue it
      if (createdFiles.length === 0 && exitCode === 0) {
        const tmpMatches = new Set([
          ...(`${code}\n${stdout}`.match(/\/(?:private\/)?tmp\/[^\s'"`)]+\.(?:png|jpe?g|gif|webp|svg|csv|pdf)/gi) || [])
        ])
        for (const p of tmpMatches) {
          try {
            if (fs.existsSync(p)) {
              const stat = fs.statSync(p)
              if (stat.isFile() && stat.mtimeMs >= startTime - 1000 && stat.size > 0 && stat.size <= MAX_ARTIFACT_BYTES) {
                createdFiles.push({ name: path.basename(p), full: p, size: stat.size, externalTmp: true })
              }
            }
          } catch (_) {}
        }
      }

      const finalFiles = createdFiles.slice(0, 4)

      const uploadedArtifacts = []
      if (sendArtifacts && finalFiles.length > 0 && channel && typeof channel.send === 'function') {
        try {
          await channel.send({
            files: finalFiles.map(f => ({ attachment: fs.readFileSync(f.full), name: f.name }))
          })
          uploadedArtifacts.push(...finalFiles.map(f => f.name))
        } catch (uploadErr) {
          logger.warn(`run_code: Failed to upload artifacts to channel: ${uploadErr.message}`)
        }
      }

      // Clean up any rescued /tmp files after upload
      for (const f of finalFiles) {
        if (f.externalTmp) {
          try { fs.unlinkSync(f.full) } catch (_) {}
        }
      }

      const trim = (s) => (s.length > MAX_OUTPUT_CHARS ? s.slice(0, MAX_OUTPUT_CHARS) + '\n...(truncated)' : s)
      const expectedPlot = /\b(?:savefig|imsave|write_image|to_csv)\s*\(/i.test(code)
      const artifactWarning = (exitCode === 0 && expectedPlot && finalFiles.length === 0)
        ? 'No output file was detected in the working directory. Save charts using a relative filename like plt.savefig("chart.png") in the current working directory so it can be uploaded to the user.'
        : null

      logger.info(`run_code (${isJs ? 'js' : 'python'}): exit=${exitCode}, artifacts=${finalFiles.map(f => f.name).join(',') || 'none'}, uploaded=${uploadedArtifacts.join(',') || 'none'} (${Date.now() - startTime}ms)`)

      return {
        success: exitCode === 0,
        language: isJs ? 'javascript' : 'python',
        exit_code: exitCode,
        stdout: trim(stdout.trim()),
        ...(stderr.trim() ? { stderr: trim(stderr.trim()) } : {}),
        ...(finalFiles.length > 0 ? { artifacts: finalFiles.map(f => ({ name: f.name, bytes: f.size })) } : {}),
        ...(uploadedArtifacts.length > 0 ? { uploaded_to_channel: uploadedArtifacts } : {}),
        ...(artifactWarning ? { warning: artifactWarning } : {}),
        duration_ms: Date.now() - startTime
      }
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true })
      } catch (_) {}
    }
  }
}
