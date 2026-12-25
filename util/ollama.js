const net = require('net')
const axios = require('axios')
const logger = require('../logger')
const nodeHealth = require('./nodeHealth')
const { areGameServersActive } = require('./gameServerDetector')

/**
 * Perform a quick TCP connection check.
 */
function checkPortOpen (host, port, timeout = 1000) {
  if (process.env.NODE_ENV !== 'test') {
    const cached = nodeHealth.isHostOnline(host, port)
    if (cached === false) return Promise.resolve(false)
  }

  return new Promise((resolve) => {
    const socket = new net.Socket()
    socket.unref() // Don't keep the process alive for this check

    const cleanup = () => {
      socket.removeAllListeners()
      socket.destroy()
    }

    const onError = () => {
      cleanup()
      if (process.env.NODE_ENV !== 'test') nodeHealth.markHostStatus(host, port, false)
      resolve(false)
    }

    socket.setTimeout(timeout)
    socket.once('error', onError)
    socket.once('timeout', onError)

    socket.connect(port, host, () => {
      cleanup()
      if (process.env.NODE_ENV !== 'test') nodeHealth.markHostStatus(host, port, true)
      resolve(true)
    })
  })
}

async function checkOllamaOnline (url, endpoint) {
  try {
    const baseUrl = url.replace(endpoint, '')
    await axios.get(`${baseUrl}/api/tags`, { timeout: 1000 })
    return true
  } catch (e) {
    return false
  }
}

function createStreamWatchdog ({ ttftMs = 10000, inactivityMs = 10000, onTimeout }) {
  let timer = null
  let receivedFirstChunk = false
  let isDone = false

  const clear = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  const arm = (ms, reason) => {
    clear()
    if (isDone) return
    timer = setTimeout(() => {
      if (isDone) return
      isDone = true
      clear()
      if (typeof onTimeout === 'function') {
        onTimeout(new Error(reason))
      }
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
  }

  arm(ttftMs, `Stream TTFT timeout (${ttftMs}ms exceeded without first token)`)

  return {
    onChunk: () => {
      if (isDone) return
      if (!receivedFirstChunk) {
        receivedFirstChunk = true
      }
      arm(inactivityMs, `Stream inactivity timeout (${inactivityMs}ms exceeded between tokens)`)
    },
    done: () => {
      isDone = true
      clear()
    },
    isDone: () => isDone
  }
}

async function consumeOllamaStream (responseStream, onToken = null, watchdogOptions = {}) {
  let fullContent = ''
  let fullThinking = ''
  const fullToolCalls = []
  const toolCallsByIndex = {}
  let buffer = ''

  const processChunk = (parsed) => {
    if (parsed.message?.thinking) {
      fullThinking += parsed.message.thinking
    }
    if (parsed.message?.content) {
      fullContent += parsed.message.content
      if (typeof onToken === 'function') {
        onToken(parsed.message.content)
      }
    }
    if (parsed.message?.tool_calls && Array.isArray(parsed.message.tool_calls)) {
      for (const tc of parsed.message.tool_calls) {
        if (tc.index !== undefined) {
          const idx = tc.index
          if (!toolCallsByIndex[idx]) {
            toolCallsByIndex[idx] = { ...tc, function: { ...(tc.function || {}) } }
          } else {
            if (tc.function?.name) toolCallsByIndex[idx].function.name = (toolCallsByIndex[idx].function.name || '') + tc.function.name
            if (tc.function?.arguments) {
              const prevArgs = toolCallsByIndex[idx].function.arguments || ''
              toolCallsByIndex[idx].function.arguments = typeof tc.function.arguments === 'string'
                ? prevArgs + tc.function.arguments
                : tc.function.arguments
            }
          }
        } else {
          fullToolCalls.push(tc)
        }
      }
    }
    if (parsed.response) {
      fullContent += parsed.response
      if (typeof onToken === 'function') {
        onToken(parsed.response)
      }
    }
  }

  let watchdogError = null
  let watchdog = null
  if (watchdogOptions && watchdogOptions.enabled !== false && (watchdogOptions.ttftMs || watchdogOptions.inactivityMs)) {
    watchdog = createStreamWatchdog({
      ttftMs: watchdogOptions.ttftMs || 60000,
      inactivityMs: watchdogOptions.inactivityMs || 15000,
      onTimeout: (err) => {
        watchdogError = err
        if (typeof watchdogOptions.abortController?.abort === 'function') {
          watchdogOptions.abortController.abort(err)
        }
        if (typeof responseStream.destroy === 'function') {
          responseStream.destroy(err)
        }
      }
    })
  }

  if (typeof responseStream.on === 'function') {
    responseStream.on('error', () => {})
  }

  try {
    for await (const chunk of responseStream) {
      if (watchdog) watchdog.onChunk()
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop()

      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          processChunk(parsed)
        } catch (e) {}
      }
    }

    if (buffer && buffer.trim()) {
      try {
        const parsed = JSON.parse(buffer)
        processChunk(parsed)
      } catch (e) {}
    }
  } catch (streamErr) {
    if (watchdogError) throw watchdogError
    throw streamErr
  } finally {
    if (watchdog) watchdog.done()
  }

  const indexedCalls = Object.values(toolCallsByIndex)
  const allToolCalls = [...fullToolCalls, ...indexedCalls]

  return {
    message: {
      role: 'assistant',
      content: fullContent,
      ...(allToolCalls.length > 0 ? { tool_calls: allToolCalls } : {}),
      ...(fullThinking ? { thinking: fullThinking } : {})
    }
  }
}

async function consumeGeminiStream (responseStream, onToken = null, watchdogOptions = {}) {
  let fullContent = ''
  const toolCalls = []
  let buffer = ''

  const processLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.startsWith('data:')) return
    const jsonStr = trimmed.substring(5).trim()
    if (!jsonStr || jsonStr === '[DONE]') return

    let parsed
    try {
      parsed = JSON.parse(jsonStr)
    } catch (_) {
      return
    }

    if (parsed.error) {
      throw new Error(parsed.error.message || `Gemini stream error: ${JSON.stringify(parsed.error)}`)
    }

    const candidate = parsed.candidates?.[0]
    if (candidate?.content?.parts && Array.isArray(candidate.content.parts)) {
      for (const part of candidate.content.parts) {
        if (part.text) {
          fullContent += part.text
          if (typeof onToken === 'function') {
            onToken(part.text)
          }
        }
        if (part.functionCall) {
          toolCalls.push({
            type: 'function',
            function: {
              name: part.functionCall.name,
              arguments: part.functionCall.args || {}
            }
          })
        }
      }
    }
  }

  let watchdogError = null
  let watchdog = null
  if (watchdogOptions && watchdogOptions.enabled !== false && (watchdogOptions.ttftMs || watchdogOptions.inactivityMs)) {
    watchdog = createStreamWatchdog({
      ttftMs: watchdogOptions.ttftMs || 25000,
      inactivityMs: watchdogOptions.inactivityMs || 15000,
      onTimeout: (err) => {
        watchdogError = err
        if (typeof watchdogOptions.abortController?.abort === 'function') {
          watchdogOptions.abortController.abort(err)
        }
        if (typeof responseStream.destroy === 'function') {
          responseStream.destroy(err)
        }
      }
    })
  }

  if (typeof responseStream.on === 'function') {
    responseStream.on('error', () => {})
  }

  try {
    for await (const chunk of responseStream) {
      if (watchdog) watchdog.onChunk()
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop()

      for (const line of lines) {
        processLine(line)
      }
    }

    if (buffer && buffer.trim()) {
      processLine(buffer)
    }
  } catch (streamErr) {
    if (watchdogError) throw watchdogError
    throw streamErr
  } finally {
    if (watchdog) watchdog.done()
  }

  return {
    content: fullContent,
    toolCalls
  }
}

/**
 * Queries Ollama with automatic failover: Remote PC (Level 0) -> Gemini API (Level 2) -> Local Mac Mini (Level 3).
 * Local Ollama is reserved exclusively for background proactive tasks, explicit opt-in (Level 1),
 * or emergency tertiary fallback when Remote PC and Gemini both fail (Level 3).
 * @param {string} endpoint - The API endpoint e.g., '/api/chat' or '/api/generate'
 * @param {object} payload - The request body (e.g. messages: [], prompt: "")
 * @param {number|boolean} fallbackLevel - 0: remote Ollama, 1: local Ollama (opt-in), 2: Gemini API, 3: local Mac Mini Ollama
 * @param {Function|null} onToken - Optional callback for streaming tokens
 * @param {object} options - Optional flags (e.g. { allowCloudFallback: false, allowLocalFallback: false })
 * @returns {Promise<object>} The normalized response data
 */
function convertToolsToGemini (tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null

  const functionDeclarations = []
  for (const tool of tools) {
    const fn = tool.function || tool
    if (!fn || !fn.name) continue

    const geminiParams = {
      type: 'OBJECT',
      properties: {},
      required: Array.isArray(fn.parameters?.required) ? fn.parameters.required : []
    }

    if (fn.parameters?.properties && typeof fn.parameters.properties === 'object') {
      for (const [propName, propDef] of Object.entries(fn.parameters.properties)) {
        const rawType = (propDef.type || 'string').toUpperCase()
        let geminiType = 'STRING'
        if (rawType === 'NUMBER' || rawType === 'FLOAT') geminiType = 'NUMBER'
        else if (rawType === 'INTEGER' || rawType === 'INT') geminiType = 'INTEGER'
        else if (rawType === 'BOOLEAN' || rawType === 'BOOL') geminiType = 'BOOLEAN'
        else if (rawType === 'ARRAY' || rawType === 'LIST') geminiType = 'ARRAY'
        else if (rawType === 'OBJECT') geminiType = 'OBJECT'

        const propertySchema = {
          type: geminiType,
          description: propDef.description || ''
        }

        if (geminiType === 'ARRAY') {
          propertySchema.items = {
            type: (propDef.items?.type || 'string').toUpperCase() === 'OBJECT' ? 'OBJECT' : 'STRING'
          }
        }
        if (Array.isArray(propDef.enum)) {
          propertySchema.enum = propDef.enum
        }

        geminiParams.properties[propName] = propertySchema
      }
    }

    const decl = {
      name: fn.name,
      description: fn.description || `Execute action ${fn.name}`
    }
    if (Object.keys(geminiParams.properties).length > 0) {
      decl.parameters = geminiParams
    }
    functionDeclarations.push(decl)
  }

  return functionDeclarations.length > 0 ? [{ functionDeclarations }] : null
}

async function extractAxiosErrorDetail (err) {
  if (!err) return 'Unknown error'
  const data = err.response?.data
  if (!data) return err.message || 'Unknown error'
  if (typeof data === 'string') return `${err.message}: ${data.slice(0, 300)}`
  if (typeof data?.on === 'function' || data?.[Symbol.asyncIterator]) {
    try {
      let body = ''
      for await (const chunk of data) {
        body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        if (body.length > 500) break
      }
      if (body.trim()) return `${err.message}: ${body.trim().slice(0, 300)}`
    } catch (_) {}
    return err.message || 'Unknown error'
  }
  if (data.error) {
    const errText = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error))
    return `${err.message}: ${errText.slice(0, 300)}`
  }
  return err.message || 'Unknown error'
}

async function queryOllama (endpoint, payload, fallbackLevel = 0, onToken = null, options = {}) {
  logger.info(`queryOllama: Entry [Level ${fallbackLevel}] for ${endpoint}`)
  // Handle backwards compatibility for boolean isBackup -> backup is now Gemini (Level 2)
  if (fallbackLevel === true) fallbackLevel = 2
  if (fallbackLevel === false) fallbackLevel = 0

  const timeoutMs = 180000 // 180s base timeout for more reliable failover/thinking models
  const ollamaTtftMs = parseInt(process.env.OLLAMA_TTFT_MS, 10) || 60000
  const ollamaInactivityMs = parseInt(process.env.OLLAMA_INACTIVITY_MS, 10) || 15000

  // Level 1: Explicit Local Opt-in; Level 3: Emergency Tertiary Fallback (Local Mac Mini)
  if (fallbackLevel === 1 || fallbackLevel === 3) {
    const localUrl = `http://127.0.0.1:11434${endpoint}`
    const localModel = process.env.OLLAMA_LOCAL_MODEL || 'gemma4:e4b'

    logger.info(`Triggering Level ${fallbackLevel} fallback: Local Ollama (${localModel}) for ${endpoint}`)

    // Try to start local Ollama if offline
    let isOnline = await checkPortOpen('127.0.0.1', 11434, 1000)
    if (!isOnline) {
      logger.info('Local Ollama is offline. Attempting to start with \'open -a Ollama\'...')
      const { exec } = require('child_process')
      exec('open -a Ollama')
      // Give it more time to spin up if it was completely closed
      for (let i = 0; i < 8; i++) {
        await new Promise(resolve => setTimeout(resolve, 2000))
        isOnline = await checkPortOpen('127.0.0.1', 11434, 1000)
        if (isOnline) break
      }
    }

    try {
      // Debug: log the full payload to see the system prompt and context for the local model
      if (payload.messages) {
        logger.debug(`Local Model Payload (${localModel}): ${JSON.stringify(payload.messages, null, 2)}`)
      }
      const isStream = typeof onToken === 'function'
      const localAbort = new AbortController()
      const localPayload = {
        ...payload,
        model: localModel,
        stream: isStream,
        keep_alive: payload.keep_alive || '2m',
        // Small local emergency fallback models (e.g. qwen3.5:4b) can burn their output in thinking tokens
        ...(fallbackLevel === 3 ? { think: false } : {})
      }
      const response = await axios.post(
        localUrl,
        localPayload,
        {
          timeout: isStream ? ollamaTtftMs : 180000,
          ...(isStream ? { responseType: 'stream', signal: localAbort.signal } : {})
        }
      )

      if (isStream && (response.data?.[Symbol.asyncIterator] || typeof response.data?.on === 'function')) {
        const data = await consumeOllamaStream(response.data, onToken, {
          ttftMs: ollamaTtftMs,
          inactivityMs: ollamaInactivityMs,
          abortController: localAbort
        })
        if (data && data.message && typeof data.message.content === 'string' && data.message.content.trim().length > 0) {
          return data
        }
        throw new Error(`Local Model ${localModel} produced empty content.`)
      }

      const data = response.data
      if (data && data.message) {
        if (data.message.thinking) {
          logger.info(`Local Model [${localModel}] Thinking: ${data.message.thinking.substring(0, 150)}...`)
        }
        if (typeof data.message.content === 'string' && data.message.content.trim().length > 0) return data
        if (typeof data.message.content === 'string' && data.message.content.trim().length === 0) {
          throw new Error(`Local Model ${localModel} produced empty content.`)
        }
      } else if (data && data.response && data.response.trim().length > 0) {
        return { message: { role: 'assistant', content: data.response } }
      }
      throw new Error(`Local Model ${localModel} returned malformed response.`)
    } catch (err) {
      if (fallbackLevel === 3 || options.allowCloudFallback === false) {
        logger.error(`Local Ollama fallback (Level ${fallbackLevel}) failed: ${err.message}.`)
        throw err
      }
      logger.error(`Local Ollama fallback failed: ${err.message}. Dropping to Level 2 (Gemini).`)
      return queryOllama(endpoint, payload, 2, onToken, { ...options, allowLocalFallback: false })
    }
  }

  // Level 2: Gemini API Tier (Secondary Cloud Fallback)
  if (fallbackLevel === 2) {
    if (options.allowCloudFallback === false) {
      logger.info('Cloud fallback disabled via options. Cascading directly to Level 3 (Local Ollama).')
      return queryOllama(endpoint, payload, 3, onToken, options)
    }

    const apiKey = process.env.GEMINI_API_KEY
    if (!apiKey) {
      logger.error('GEMINI_API_KEY is not configured in .env and fallback reached Level 2.')
      if (options.allowLocalFallback !== false) {
        logger.warn('Dropping to Level 3: Local Mac Mini Ollama.')
        return queryOllama(endpoint, payload, 3, onToken, options)
      }
      throw new Error('All fallback tiers (Remote PC, Gemini API) are unreachable.')
    }

    const primaryModel = process.env.GEMINI_MODEL || 'gemini-4-helium'
    const candidateModels = [primaryModel, 'gemini-4-helium', 'gemini-4-hydrogen', 'gemini-flash-latest', 'gemini-flash-lite-latest'].filter((v, i, a) => a.indexOf(v) === i)
    const geminiTtftMs = parseInt(process.env.GEMINI_TTFT_MS, 10) || 30000
    const geminiInactivityMs = parseInt(process.env.GEMINI_INACTIVITY_MS, 10) || 15000

    let geminiContents = []
    if (payload.messages) {
      const sanitized = []
      for (const msg of payload.messages) {
        const role = msg.role === 'assistant' ? 'model' : 'user'
        const text = msg.content || ''
        if (!text && (!msg.images || msg.images.length === 0)) continue

        if (msg.images && msg.images.length > 0) {
          const parts = [{ text }]
          msg.images.forEach(img => {
            const base64Data = img.startsWith('data:') ? img.split(',')[1] : img
            parts.push({
              inlineData: {
                mimeType: 'image/jpeg',
                data: base64Data
              }
            })
          })
          sanitized.push({ role, parts })
        } else if (sanitized.length > 0 && sanitized[sanitized.length - 1].role === role) {
          // Merge consecutive turns of identical role
          sanitized[sanitized.length - 1].parts[0].text += `\n\n${text}`
        } else {
          sanitized.push({ role, parts: [{ text }] })
        }
      }

      // Gemini requires multi-turn contents to not end with a model turn
      if (sanitized.length > 0 && sanitized[sanitized.length - 1].role === 'model') {
        sanitized.push({ role: 'user', parts: [{ text: '[SYSTEM: Please continue your analysis or tool execution.]' }] })
      }

      geminiContents = sanitized.length > 0 ? sanitized : [{ role: 'user', parts: [{ text: 'Hello' }] }]
    } else if (payload.prompt) {
      geminiContents = [{ role: 'user', parts: [{ text: payload.prompt }] }]
    }

    const geminiTools = convertToolsToGemini(payload.tools)

    let lastError = null
    for (const modelName of candidateModels) {
      const abortController = new AbortController()
      try {
        logger.info(`Triggering Level 2 fallback: ${modelName} for ${endpoint}`)
        const requestBody = {
          contents: geminiContents,
          ...(geminiTools ? { tools: geminiTools } : {})
        }

        const streamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:streamGenerateContent?alt=sse&key=${apiKey}`

        const response = await axios.post(
          streamUrl,
          requestBody,
          {
            timeout: geminiTtftMs,
            responseType: 'stream',
            signal: abortController.signal
          }
        )

        // Handle case where mock or interceptor returned plain object instead of stream
        if (response.data && !response.data[Symbol.asyncIterator] && typeof response.data.on !== 'function') {
          const candidate = response.data?.candidates?.[0]
          if (candidate && Array.isArray(candidate.content?.parts)) {
            let textContent = ''
            const toolCalls = []

            for (const part of candidate.content.parts) {
              if (part.text) {
                textContent += (textContent ? '\n' : '') + part.text
                if (typeof onToken === 'function') onToken(part.text)
              }
              if (part.functionCall) {
                toolCalls.push({
                  type: 'function',
                  function: {
                    name: part.functionCall.name,
                    arguments: part.functionCall.args || {}
                  }
                })
              }
            }

            if (endpoint === '/api/generate') {
              return { response: textContent }
            }

            return {
              message: {
                role: 'assistant',
                content: textContent,
                ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
              }
            }
          }
          throw new Error(`Invalid response structure from Gemini API (${modelName})`)
        }

        const streamResult = await consumeGeminiStream(response.data, onToken, {
          ttftMs: geminiTtftMs,
          inactivityMs: geminiInactivityMs,
          abortController
        })

        if (endpoint === '/api/generate') {
          return { response: streamResult.content }
        }

        return {
          message: {
            role: 'assistant',
            content: streamResult.content,
            ...(streamResult.toolCalls.length > 0 ? { tool_calls: streamResult.toolCalls } : {})
          }
        }
      } catch (err) {
        abortController.abort()
        lastError = err
        const errMsg = err.response?.data?.error?.message || err.message
        const statusCode = err.response?.status
        logger.warn(`Gemini model ${modelName} failed (HTTP ${statusCode || 'ERR'}): ${errMsg}. Trying next candidate...`)
        if (statusCode && statusCode !== 503 && statusCode !== 429 && statusCode !== 404 && statusCode !== 500) {
          // Non-transient errors (e.g. 400 Bad Request, 403 Forbidden) shouldn't be blindly retried across all models
          break
        }
      }
    }

    const finalErrMsg = lastError?.response?.data?.error?.message || lastError?.message || 'Unknown error'
    logger.error(`Gemini fallback failed across all candidate models: ${finalErrMsg}`)
    if (options.allowLocalFallback !== false) {
      const secondaryHost = process.env.OLLAMA_SECONDARY_HOST
      const secondaryModel = process.env.OLLAMA_SECONDARY_MODEL
      if (secondaryHost && secondaryModel && options.allowSecondaryFallback !== false && !options.hasTriedSecondary) {
        const gameServersActive = await areGameServersActive()
        if (!gameServersActive) {
          const isSecondaryOnline = await checkPortOpen(secondaryHost, parseInt(process.env.OLLAMA_SECONDARY_PORT, 10) || 11434, 1000)
          if (isSecondaryOnline) {
            try {
              logger.warn(`Gemini failed across all models. Dropping to Secondary Host (${secondaryHost}) before Local Mac Mini.`)
              return await querySecondaryRemote(endpoint, payload, onToken, options)
            } catch (secErr) {
              logger.warn(`Secondary Ollama host failed: ${secErr.message}.`)
            }
          }
        }
      }
      logger.warn('Dropping to Level 3: Local Mac Mini Ollama.')
      return queryOllama(endpoint, payload, 3, onToken, options)
    }
    throw new Error(`All fallback tiers are unreachable: Gemini failed (${finalErrMsg})`)
  }

  /**
   * Queries the secondary remote host (e.g. dedicated game server machine running Ollama).
   */
  async function querySecondaryRemote (endpoint, payload, onToken = null, options = {}) {
    const secondaryHost = process.env.OLLAMA_SECONDARY_HOST
    const secondaryPort = parseInt(process.env.OLLAMA_SECONDARY_PORT, 10) || 11434
    const secondaryUrl = `http://${secondaryHost}:${secondaryPort}${endpoint}`
    const secondaryModel = process.env.OLLAMA_SECONDARY_MODEL || 'qwen3.5:9b'
    const secondaryMaxCtx = parseInt(process.env.OLLAMA_SECONDARY_NUM_CTX, 10) || 16384
    const ollamaTtftMs = parseInt(process.env.OLLAMA_TTFT_MS, 10) || 60000
    const ollamaInactivityMs = parseInt(process.env.OLLAMA_INACTIVITY_MS, 10) || 15000
    const timeoutMs = 180000
    const isStream = typeof onToken === 'function'
    const cappedOptions = payload.options
      ? { ...payload.options, num_ctx: Math.min(payload.options.num_ctx || secondaryMaxCtx, secondaryMaxCtx) }
      : { num_ctx: secondaryMaxCtx }

    // Guard against HTTP 400 context-overflow on the secondary 9B node by budgeting tools + system + recent turns
    let trimmedMessages = payload.messages
    if (Array.isArray(payload.messages) && payload.messages.length > 0) {
      const totalBudgetChars = Math.floor(secondaryMaxCtx * 2.4)
      const toolsChars = Array.isArray(payload.tools) ? JSON.stringify(payload.tools).length : 0
      const msgChars = payload.messages.reduce((sum, m) => sum + String(m?.content || '').length + (m?.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0)

      if (msgChars + toolsChars > totalBudgetChars) {
        const hasNativeTools = Array.isArray(payload.tools) && payload.tools.length > 0
        const maxSysBudget = Math.max(2500, totalBudgetChars - toolsChars - 4500)
        const sysMsgs = payload.messages
          .filter(m => m.role === 'system')
          .map(m => {
            let text = String(m?.content || '')
            // Strip redundant prose "Available tools:" dump when native tool schemas are already passed
            if (hasNativeTools && text.includes('Available tools:')) {
              text = text.replace(/Available tools:[\s\S]*?(?=\n\n(?:Guidelines:|Tool-Use|Long-Term|\[HOME COMMAND|$))/i, 'Available tools: Provided via native function schemas.\n')
            }
            if (text.length > maxSysBudget) {
              const headLen = Math.floor(maxSysBudget * 0.65)
              const tailLen = Math.max(400, maxSysBudget - headLen - 60)
              text = `${text.slice(0, headLen)}\n...[system prompt trimmed for secondary 16k ctx]...\n${text.slice(-tailLen)}`
            }
            return { ...m, content: text }
          })
        const nonSys = payload.messages.filter(m => m.role !== 'system')
        const sysChars = sysMsgs.reduce((sum, m) => sum + String(m?.content || '').length, 0)
        const remainingBudget = Math.max(2000, totalBudgetChars - toolsChars - sysChars)

        const keptTail = []
        let used = 0
        for (let i = nonSys.length - 1; i >= 0; i--) {
          const orig = nonSys[i]
          let msg = orig
          let len = String(msg?.content || '').length + (msg?.tool_calls ? JSON.stringify(msg.tool_calls).length : 0)
          // Truncate giant historical tool payloads if they would crowd out the recent conversation
          if (msg.role === 'tool' && len > 3500 && i < nonSys.length - 1) {
            msg = { ...msg, content: String(msg.content).slice(0, 3500) + '\n...[truncated for secondary 16k ctx]' }
            len = msg.content.length
          }
          if (keptTail.length > 0 && used + len > remainingBudget) break
          keptTail.unshift(msg)
          used += len
        }

        trimmedMessages = [...sysMsgs, ...keptTail]
        logger.info(`querySecondaryRemote: Trimmed conversation from ${payload.messages.length} to ${trimmedMessages.length} messages (tools=${toolsChars}c, msgs=${used + sysChars}c, budget=${totalBudgetChars}c) to fit ${secondaryMaxCtx} ctx.`)
      }
    }

    const secondaryPayload = {
      ...payload,
      ...(trimmedMessages ? { messages: trimmedMessages } : {}),
      model: secondaryModel,
      stream: isStream,
      keep_alive: payload.keep_alive || process.env.OLLAMA_SECONDARY_KEEP_ALIVE || '15m',
      options: cappedOptions
    }
    const abortController = new AbortController()

    let response
    try {
      response = await axios.post(
        secondaryUrl,
        secondaryPayload,
        {
          timeout: isStream ? ollamaTtftMs : timeoutMs,
          ...(isStream ? { responseType: 'stream', signal: abortController.signal } : {})
        }
      )
    } catch (postErr) {
      abortController.abort()
      if (postErr.response?.status === 500) {
        logger.warn(`Secondary Model [${secondaryModel}] returned 500 (likely loading weights into VRAM). Retrying once in 1.5s...`)
        await new Promise(resolve => setTimeout(resolve, 1500))
        const retryAbort = new AbortController()
        response = await axios.post(
          secondaryUrl,
          secondaryPayload,
          {
            timeout: isStream ? ollamaTtftMs : timeoutMs,
            ...(isStream ? { responseType: 'stream', signal: retryAbort.signal } : {})
          }
        )
      } else {
        const detail = await extractAxiosErrorDetail(postErr)
        const enriched = new Error(detail)
        enriched.response = postErr.response
        throw enriched
      }
    }

    if (isStream && (response.data?.[Symbol.asyncIterator] || typeof response.data?.on === 'function')) {
      const data = await consumeOllamaStream(response.data, onToken, {
        ttftMs: ollamaTtftMs,
        inactivityMs: ollamaInactivityMs,
        abortController
      })
      if (
        data && data.message && (
          (typeof data.message.content === 'string' && data.message.content.trim().length > 0) ||
          (Array.isArray(data.message.tool_calls) && data.message.tool_calls.length > 0)
        )
      ) {
        return data
      }
      if (data?.message?.thinking && typeof data.message.thinking === 'string' && data.message.thinking.trim().length > 0) {
        logger.info(`querySecondaryRemote: Recovered streaming thinking text as response from ${secondaryHost}`)
        const thinkingText = data.message.thinking.trim()
        if (typeof onToken === 'function') onToken(thinkingText)
        return { message: { role: 'assistant', content: thinkingText } }
      }
      throw new Error(`Secondary Model ${secondaryModel} produced empty content.`)
    }

    const data = response.data
    if (data && data.message) {
      if (data.message.thinking) {
        logger.info(`Secondary Model [${secondaryModel}] Thinking from ${secondaryHost}: ${data.message.thinking.substring(0, 150)}...`)
      }
      if (
        (typeof data.message.content === 'string' && data.message.content.trim().length > 0) ||
        (Array.isArray(data.message.tool_calls) && data.message.tool_calls.length > 0)
      ) {
        logger.info(`querySecondaryRemote: Chat Success from ${secondaryHost}`)
        return data
      }
      if (data.message.thinking && typeof data.message.thinking === 'string' && data.message.thinking.trim().length > 0) {
        logger.info(`querySecondaryRemote: Recovered thinking text as response from ${secondaryHost}`)
        return { message: { role: 'assistant', content: data.message.thinking.trim() } }
      }
    } else if (data && data.response && data.response.trim().length > 0) {
      logger.info(`querySecondaryRemote: Legacy Success from ${secondaryHost}`)
      return { message: { role: 'assistant', content: data.response }, response: data.response }
    } else if (data && data.thinking && data.thinking.trim().length > 0) {
      logger.info(`querySecondaryRemote: Legacy Success (Recovered Thinking) from ${secondaryHost}`)
      return { message: { role: 'assistant', content: data.thinking.trim() }, response: data.thinking.trim() }
    }

    throw new Error('Malformed Ollama response from secondary host.')
  }

  /**
   * Cascades from Primary Remote PC to Secondary Remote PC (if game servers inactive) before Gemini.
   */
  async function fallbackFromPrimary (endpoint, payload, onToken, options, failureReason) {
    // Do not cascade deterministic context-length 400s to smaller-context local nodes (.100 / Mac Mini),
    // which are guaranteed to fail and would evict nimble:latest from Mac Mini VRAM.
    const isContextOverflow = /context length|prompt is longer/i.test(String(failureReason || ''))
    if (isContextOverflow) {
      if (options.allowCloudFallback === false) {
        logger.warn(`Primary Ollama rejected prompt due to context length (${failureReason}) and cloud fallback is disabled. Skipping smaller-context local fallbacks.`)
        throw new Error(`Primary Ollama context-length error: ${failureReason}`)
      }
      logger.warn(`Primary Ollama rejected prompt due to context length (${failureReason}). Routing directly to Level 2 (Gemini).`)
      return queryOllama(endpoint, payload, 2, onToken, { ...options, hasTriedSecondary: true })
    }

    const secondaryHost = process.env.OLLAMA_SECONDARY_HOST
    const secondaryPort = parseInt(process.env.OLLAMA_SECONDARY_PORT, 10) || 11434
    const secondaryModel = process.env.OLLAMA_SECONDARY_MODEL

    if (secondaryHost && secondaryModel && options.allowSecondaryFallback !== false) {
      const gameServersActive = await areGameServersActive()
      if (!gameServersActive) {
        const isSecondaryOnline = await checkPortOpen(secondaryHost, secondaryPort, 1000)
        if (isSecondaryOnline) {
          logger.info(`Primary Ollama unavailable (${failureReason}). Routing to Secondary Host (${secondaryHost} - ${secondaryModel}).`)
          try {
            return await querySecondaryRemote(endpoint, payload, onToken, options)
          } catch (secErr) {
            logger.warn(`Secondary Ollama host (${secondaryHost}) failed: ${secErr.message}. Cascading to Level 2 (Gemini).`)
          }
        } else {
          logger.info(`Secondary Ollama host (${secondaryHost}) is unreachable via TCP. Cascading to Level 2 (Gemini).`)
        }
      } else {
        logger.info(`Dedicated game servers are currently active on ${secondaryHost}. Bypassing secondary Ollama to preserve gaming resources.`)
      }
    }

    if (options.allowCloudFallback === false) {
      logger.info(`Primary Ollama failed (${failureReason}) and cloud fallback disabled. Cascading to Level 3 (Local Ollama).`)
      return queryOllama(endpoint, payload, 3, onToken, options)
    }
    logger.info(`Primary Ollama failed (${failureReason}). Falling back directly to Level 2 (Gemini).`)
    return queryOllama(endpoint, payload, 2, onToken, { ...options, hasTriedSecondary: true })
  }

  // Optional background-offload path: route background jobs (e.g. MemoryDistiller) to Secondary PC first
  // so they never contend with or wake the primary 5090 workstation during interactive chat.
  if (options.preferSecondary === true && options.allowSecondaryFallback !== false && !options.hasTriedSecondary) {
    const secondaryHost = process.env.OLLAMA_SECONDARY_HOST
    const secondaryPort = parseInt(process.env.OLLAMA_SECONDARY_PORT, 10) || 11434
    const secondaryModel = process.env.OLLAMA_SECONDARY_MODEL
    if (secondaryHost && secondaryModel) {
      const gameServersActive = await areGameServersActive()
      if (!gameServersActive) {
        const isSecondaryOnline = await checkPortOpen(secondaryHost, secondaryPort, 1000)
        if (isSecondaryOnline) {
          try {
            logger.info(`queryOllama: Offloading background request to Secondary Host (${secondaryHost} - ${secondaryModel}).`)
            return await querySecondaryRemote(endpoint, payload, onToken, options)
          } catch (secErr) {
            logger.warn(`queryOllama: Secondary offload (${secondaryHost}) failed: ${secErr.message}. Falling back to Primary.`)
          }
        }
      }
    }
  }

  // Level 0: Primary Remote Workstation
  const remoteHost = process.env.OLLAMA_REMOTE_HOST
  const remotePort = parseInt(process.env.OLLAMA_REMOTE_PORT) || 11434
  const remoteUrl = `http://${remoteHost}:${remotePort}${endpoint}`
  const remoteModel = process.env.OLLAMA_REMOTE_MODEL

  // If no remote host is configured, skip straight to Level 2 (Gemini API) or Secondary
  if (!remoteHost || !remoteModel) {
    logger.info('No remote Ollama host/model configured. Falling back.')
    return fallbackFromPrimary(endpoint, payload, onToken, options, 'No remote host configured')
  }

  // Quick TCP pre-flight check (1s timeout)
  const isOnline = await checkPortOpen(remoteHost, remotePort, 1000)
  if (!isOnline) {
    logger.info('Primary Ollama PC is unreachable via TCP. Falling back.')
    return fallbackFromPrimary(endpoint, payload, onToken, options, 'Unreachable via TCP')
  }
  try {
    const isStream = typeof onToken === 'function'
    const remoteAbort = new AbortController()
    const primaryKeepAlive = payload.keep_alive || process.env.OLLAMA_REMOTE_KEEP_ALIVE || '30m'
    let response
    try {
      response = await axios.post(
        remoteUrl,
        { ...payload, model: remoteModel, stream: isStream, keep_alive: primaryKeepAlive },
        {
          timeout: isStream ? ollamaTtftMs : timeoutMs,
          ...(isStream ? { responseType: 'stream', signal: remoteAbort.signal } : {})
        }
      )
    } catch (postErr) {
      remoteAbort.abort()
      // If Ollama returned 500 while loading model into VRAM, retry once after 1.5s
      if (postErr.response?.status === 500) {
        logger.warn(`Remote Model [${remoteModel}] returned 500 (likely loading weights into VRAM). Retrying once in 1.5s...`)
        await new Promise(resolve => setTimeout(resolve, 1500))
        const retryAbort = new AbortController()
        response = await axios.post(
          remoteUrl,
          { ...payload, model: remoteModel, stream: isStream, keep_alive: primaryKeepAlive },
          {
            timeout: isStream ? ollamaTtftMs : timeoutMs,
            ...(isStream ? { responseType: 'stream', signal: retryAbort.signal } : {})
          }
        )
      } else {
        const detail = await extractAxiosErrorDetail(postErr)
        const enriched = new Error(detail)
        enriched.response = postErr.response
        throw enriched
      }
    }

    if (isStream) {
      const data = await consumeOllamaStream(response.data, onToken, {
        ttftMs: ollamaTtftMs,
        inactivityMs: ollamaInactivityMs,
        abortController: remoteAbort
      })
      if (data && data.message && (
        (typeof data.message.content === 'string' && data.message.content.trim().length > 0) ||
        (Array.isArray(data.message.tool_calls) && data.message.tool_calls.length > 0)
      )) {
        logger.info(`queryOllama: Level 0 Chat Success from ${remoteHost}`)
        return data
      }
      // If content is empty but thinking contains code, recover it
      if (data?.message?.thinking && typeof data.message.thinking === 'string') {
        const codeMatch = data.message.thinking.match(/```[\s\S]*?```/)
        if (codeMatch) {
          logger.info(`queryOllama: Recovered code block from streaming thinking block on ${remoteHost}`)
          if (typeof onToken === 'function') onToken(codeMatch[0])
          return { message: { role: 'assistant', content: codeMatch[0] } }
        }
      }
      // If think was true and returned empty content, retry once on 5090 with think: false
      if (payload.think) {
        logger.warn(`Remote Model [${remoteModel}] produced empty content with think=true in stream. Retrying on Level 0 with think=false...`)
        try {
          const noThinkRes = await axios.post(remoteUrl, { ...payload, model: remoteModel, think: false, stream: false }, { timeout: timeoutMs })
          const noThinkData = noThinkRes.data
          if (noThinkData?.message?.content && noThinkData.message.content.trim().length > 0) {
            logger.info(`queryOllama: Level 0 Success on think=false retry from ${remoteHost}`)
            if (typeof onToken === 'function') onToken(noThinkData.message.content)
            return noThinkData
          }
        } catch (noThinkErr) {
          logger.warn(`queryOllama: think=false retry failed on ${remoteHost}: ${noThinkErr.message}`)
        }
      }
      if (data?.message?.thinking && typeof data.message.thinking === 'string' && data.message.thinking.trim().length > 0) {
        logger.info(`queryOllama: Recovered streaming thinking text as response from ${remoteHost}`)
        const thinkingText = data.message.thinking.trim()
        if (typeof onToken === 'function') onToken(thinkingText)
        return { message: { role: 'assistant', content: thinkingText } }
      }
      throw new Error(`Remote Model ${remoteModel} produced empty content.`)
    }

    // NORMALIZATION LAYER: Ensure we always have a message.content structure
    const data = response.data
    if (data && data.message) {
      if (data.message.thinking) {
        logger.info(`Remote Model [${remoteModel}] Thinking from ${remoteHost}: ${data.message.thinking.substring(0, 150)}...`)
      }
      if (
        (typeof data.message.content === 'string' && data.message.content.trim().length > 0) ||
        (Array.isArray(data.message.tool_calls) && data.message.tool_calls.length > 0)
      ) {
        logger.info(`queryOllama: Level 0 Chat Success from ${remoteHost}`)
        return data
      }
      // If content is empty but thinking contains code, extract it
      if (data.message.thinking && typeof data.message.thinking === 'string') {
        const codeMatch = data.message.thinking.match(/```[\s\S]*?```/)
        if (codeMatch) {
          logger.info(`queryOllama: Recovered code block from thinking block on ${remoteHost}`)
          return { message: { role: 'assistant', content: codeMatch[0] } }
        }
      }
      if (typeof data.message.content === 'string' && data.message.content.trim().length === 0) {
        // If think was true and returned empty content, retry once on 5090 with think: false
        if (payload.think) {
          logger.warn(`Remote Model [${remoteModel}] produced empty content with think=true. Retrying on Level 0 with think=false...`)
          const noThinkRes = await axios.post(remoteUrl, { ...payload, model: remoteModel, think: false, stream: false }, { timeout: timeoutMs })
          const noThinkData = noThinkRes.data
          if (noThinkData?.message?.content && noThinkData.message.content.trim().length > 0) {
            logger.info(`queryOllama: Level 0 Success on think=false retry from ${remoteHost}`)
            return noThinkData
          }
        }
        if (data.message.thinking && typeof data.message.thinking === 'string' && data.message.thinking.trim().length > 0) {
          logger.info(`queryOllama: Recovered thinking text as response from ${remoteHost}`)
          return { message: { role: 'assistant', content: data.message.thinking.trim() } }
        }
        logger.warn(`Remote Model [${remoteModel}] produced empty content string. Falling back to Level 2 (Gemini).`)
        throw new Error(`Remote Model ${remoteModel} produced empty content.`)
      }
    } else if (data && data.response && data.response.trim().length > 0) {
      logger.info(`queryOllama: Level 0 Legacy Success from ${remoteHost} (Mapped to Chat)`)
      return { message: { role: 'assistant', content: data.response }, response: data.response }
    } else if (data && data.thinking && data.thinking.trim().length > 0) {
      logger.info(`queryOllama: Level 0 Legacy Success (Recovered Thinking) from ${remoteHost}`)
      return { message: { role: 'assistant', content: data.thinking.trim() }, response: data.thinking.trim() }
    }

    throw new Error('Malformed Ollama response: Missing valid message.content or response fields.')
  } catch (err) {
    logger.info(`Primary Ollama failed (${err.message}). Falling back.`)
    return fallbackFromPrimary(endpoint, payload, onToken, options, err.message)
  }
}

/**
 * Executes an LLM query using the standard cascade:
 * Remote PC (Level 0) -> Gemini API (Level 2) -> Local Mac Mini (Level 3).
 * Applies lightweight options by default (capped context, no thinking) suitable for background checks.
 * @param {string} endpoint
 * @param {object} payload
 * @param {Function|null} onToken
 * @param {object} options
 */
async function queryLocalOrRemote (endpoint, payload, onToken = null, options = {}) {
  const remoteModel = process.env.OLLAMA_REMOTE_MODEL
  const isModernQwen = /qwen[34]/i.test(remoteModel || '')
  const defaultCtx = isModernQwen ? 65536 : 8192

  if (!payload.options) payload.options = {}
  if (!payload.options.num_ctx) payload.options.num_ctx = defaultCtx
  if (payload.options.num_predict === undefined) payload.options.num_predict = 256
  if (payload.think === undefined) payload.think = false

  // Standard cascade: Remote PC (Level 0) -> Gemini API (Level 2) -> Local Mac Mini (Level 3)
  return queryOllama(endpoint, payload, 0, onToken, options)
}

/**
 * Advanced wrapper for queryOllama that handles memory injection, context blocks,
 * and system prompt management. Used primarily by the chat command.
 */
async function queryOllamaWithContext (messages, options, botName = 'Skynet', onToken = null) {
  const {
    isBackup = false,
    commandsContext = '',
    logsContext = '',
    guildId = null,
    channelId = null,
    activeUsers = null,
    systemPrompt = '',
    userId = null
  } = options

  const tokenCallback = onToken || options.onToken || options.streamToken || null
  const remoteModel = process.env.OLLAMA_REMOTE_MODEL
  const geminiModel = process.env.GEMINI_MODEL || 'gemini-4-helium'
  const currentModel = (isBackup || !remoteModel) ? geminiModel : remoteModel

  // Qwen & Gemma 4 Family Enhancements:
  const isQwen = currentModel.toLowerCase().includes('qwen')
  const isModernQwen = /qwen[34]/i.test(currentModel)
  const isGemma4 = currentModel.toLowerCase().includes('gemma4')

  let numCtx = 8192
  let think = options.think !== undefined ? Boolean(options.think) : false
  let maxMemoryChars = 3500

  if (isBackup) {
    // Level 2 Backup is Gemini API (1M token context window)
    maxMemoryChars = 8000
    think = false
  } else if (isModernQwen) {
    numCtx = 65536 // 64k context window on RTX 5090
    maxMemoryChars = 8000 // Full deep memory history for 5090
    think = options.think !== undefined ? Boolean(options.think) : Boolean(options.isCodeTask)
  } else if (isQwen) {
    numCtx = 16384
    maxMemoryChars = 3500
    think = options.think !== undefined ? Boolean(options.think) : false
  } else if (isGemma4) {
    numCtx = 16384 // Cap at 16k for fast local execution on Mac Mini
    maxMemoryChars = 3500
    think = options.think !== undefined ? Boolean(options.think) : Boolean(options.isCodeTask)
  }

  const agentMemory = require('./AgentMemory')
  const isOwner = userId === process.env.OWNER_ID
  const isDM = !guildId
  const effectiveMemoryScope = (isOwner && isDM) ? 'all' : guildId
  let memorySummary = agentMemory.getSummary(effectiveMemoryScope, maxMemoryChars, { channelId, activeUsers })

  // Semantic Vector Recall: surface relevant long-term memories (including inactive users or older facts)
  // based on the latest user message, with a strict 1500ms budget so chat latency is never impacted.
  if (process.env.NODE_ENV !== 'test' && typeof agentMemory.semanticSearch === 'function') {
    const latestUserMsg = [...messages].reverse().find(m =>
      m.role === 'user' &&
      typeof m.content === 'string' &&
      !m.content.startsWith('[TOOL OBSERVATION') &&
      !m.content.startsWith('[SYSTEM')
    )
    const semanticQuery = latestUserMsg?.content?.trim()
    if (semanticQuery && semanticQuery.length >= 4) {
      let semTimer
      try {
        const semanticHits = await Promise.race([
          agentMemory.semanticSearch(semanticQuery, effectiveMemoryScope, {
            channelId,
            topK: 5,
            minScore: 0.62
          }),
          new Promise(resolve => {
            semTimer = setTimeout(() => resolve([]), 1500)
            if (semTimer.unref) semTimer.unref()
          })
        ])
        if (Array.isArray(semanticHits) && semanticHits.length > 0) {
          const freshHits = semanticHits.filter(h => !memorySummary || !memorySummary.includes(`- ${h.key}:`))
          if (freshHits.length > 0) {
            const semBlock = '[SEMANTICALLY RELEVANT LONG-TERM MEMORIES]\n' + freshHits.map(h => {
              const valStr = (typeof h.value === 'object' && h.value !== null) ? JSON.stringify(h.value) : h.value
              const dateStr = (typeof agentMemory.formatRecordedDate === 'function' && h.entry?.updatedAt)
                ? agentMemory.formatRecordedDate(h.entry.updatedAt)
                : ''
              return dateStr ? `- ${h.key}: ${valStr} [recorded ${dateStr}]` : `- ${h.key}: ${valStr}`
            }).join('\n')
            memorySummary = memorySummary ? `${memorySummary}\n\n${semBlock}` : semBlock
            logger.info(`AgentMemory: Surfaced ${freshHits.length} semantic recall hit(s) for query (${freshHits.map(h => `${h.key}:${h.score.toFixed(2)}`).join(', ')})`)
          }
        }
      } catch (semErr) {
        logger.debug?.(`AgentMemory: Semantic recall skipped: ${semErr.message}`)
      } finally {
        if (semTimer) clearTimeout(semTimer)
      }
    }
  }

  const memoryBlock = memorySummary ? `\n\nLONG-TERM MEMORY & ACTIVE RULES:\n${memorySummary}` : ''

  const { getBasePrompt } = require('./systemPrompt')
  const baseSystemPrompt = systemPrompt || getBasePrompt()

  let effectiveCommandsContext = commandsContext
  if (options.tools && Array.isArray(options.tools) && options.tools.length > 0) {
    const toolNames = options.tools.map(t => t.function?.name || t.name).filter(Boolean).join(', ')
    const nativeSummary = `Active tools registered for native function calls: ${toolNames}. You can execute any of these directly via native tool calling.`
    effectiveCommandsContext = effectiveCommandsContext
      ? `${effectiveCommandsContext}\n${nativeSummary}`
      : nativeSummary
  } else if (!effectiveCommandsContext) {
    if (Array.isArray(options.tools) && options.tools.length === 0) {
      effectiveCommandsContext = 'Direct conversational response mode (no tool calls required for this step).'
    } else {
      const ActionExecutor = require('./ActionExecutor')
      effectiveCommandsContext = 'Available Tools & Actions:\n' + ActionExecutor.listActions({ isOwner, isPrivate: isDM }).map(a => `- ${a.name}: ${a.description} (JSON Params: ${JSON.stringify(a.schema)})`).join('\n')
    }
  }

  // Stable prefix for maximum Ollama KV-cache reuse on RTX 5090
  let sysMsg = `${baseSystemPrompt}`
  if (isOwner && isDM) {
    sysMsg += '\n\nCREATOR SPECIAL ACCESS (DIRECT CHAT ONLY):\n' +
      'You are communicating directly with your creator (owner).\n' +
      'You have full administrative access to view, update, and manage all scheduled tasks and agent memories across ALL servers.\n' +
      'When the creator asks you to remember, recall, list, schedule, or cancel tasks/memories for other servers, execute those commands. Do not filter tasks by guild.'
  }

  // Dynamic context appended at suffix
  sysMsg += `\n\nCURRENT APPLICATION STATE:\n${effectiveCommandsContext}\n\n${logsContext}${memoryBlock}\n\nCURRENT SYSTEM DATE & TIME:\n${new Date().toLocaleString('en-US', { timeZoneName: 'short' })}`

  const { stripBotPrefix } = require('./chat/constants')
  const processedMessages = messages.map((msg, idx) => {
    if (idx === 0 && msg.role === 'system') {
      return { ...msg, content: sysMsg }
    }
    if (msg.role === 'assistant' && typeof msg.content === 'string') {
      const cleanAssistant = stripBotPrefix(msg.content, botName).trim()
      return { ...msg, content: cleanAssistant || msg.content }
    }
    return msg
  })

  // If flagged as a code-heavy task, route directly to high-capability models (Remote 5090 -> Gemini, skipping Local Mac)
  if (options.isCodeTask) {
    logger.info('queryOllamaWithContext: Code-heavy task detected. Routing directly to Level 0 / Level 2 (bypassing Level 1 Local Mac).')
    return queryCodeCapableModel('/api/chat', {
      messages: processedMessages,
      think,
      ...(options.tools && Array.isArray(options.tools) && options.tools.length > 0 ? { tools: options.tools } : {}),
      options: {
        num_ctx: numCtx,
        num_predict: -1,
        temperature: 0.2,
        top_k: 40,
        top_p: 0.9
      }
    }, tokenCallback)
  }

  try {
    const result = await queryOllama('/api/chat', {
      messages: processedMessages,
      think,
      ...(options.tools && Array.isArray(options.tools) && options.tools.length > 0 ? { tools: options.tools } : {}),
      options: {
        num_ctx: numCtx,
        num_predict: options.num_predict !== undefined ? options.num_predict : -1, // -1 in Ollama = unlimited generation (runs until natural EOS)
        temperature: 0.3,
        top_k: 40,
        top_p: 0.9
      }
    }, isBackup ? 2 : 0, tokenCallback)
    return result
  } catch (err) {
    if (!isBackup) {
      logger.info(`Primary Ollama failed, falling back to backup (Gemini): ${err.message}`)
      return queryOllamaWithContext(messages, { ...options, isBackup: true }, botName, tokenCallback)
    }
    throw err
  }
}

/**
 * Helper to check current active model tier and recommended prompt/context limits.
 */
async function getActiveModelCapabilities () {
  const remoteHost = process.env.OLLAMA_REMOTE_HOST
  const remotePort = parseInt(process.env.OLLAMA_REMOTE_PORT) || 11434
  const remoteModel = process.env.OLLAMA_REMOTE_MODEL

  const isRemoteOnline = remoteHost && remoteModel && (await checkPortOpen(remoteHost, remotePort, 1000))

  if (isRemoteOnline) {
    return {
      tier: 'remote_5090',
      modelName: remoteModel,
      maxContextTokens: 65536,
      maxDigestMessages: 100,
      supportsDeepResearch: true
    }
  }

  // Backup Tier: Gemini API (when remote is offline)
  const geminiModel = process.env.GEMINI_MODEL || 'gemini-4-helium'
  return {
    tier: 'gemini_cloud',
    modelName: geminiModel,
    maxContextTokens: 65536,
    maxDigestMessages: 100,
    supportsDeepResearch: true
  }
}

/**
 * Queries a high-capability model specifically suited for code synthesis, debugging,
 * and self-healing error reflection.
 * Routing: Level 0 (Remote RTX 5090) -> Level 2 (Gemini API), completely skipping Level 1 (Local Mac Mini).
 * @param {string} endpoint e.g. '/api/chat'
 * @param {object} payload
 * @param {Function|null} onToken
 * @returns {Promise<object>}
 */
async function queryCodeCapableModel (endpoint, payload, onToken = null) {
  const remoteHost = process.env.OLLAMA_REMOTE_HOST
  const remotePort = parseInt(process.env.OLLAMA_REMOTE_PORT) || 11434
  const remoteModel = process.env.OLLAMA_REMOTE_MODEL

  const isRemoteOnline = remoteHost && remoteModel && (await checkPortOpen(remoteHost, remotePort, 1000))

  if (isRemoteOnline) {
    try {
      logger.info(`queryCodeCapableModel: Routing code task to Remote PC (${remoteModel})`)
      const isStream = typeof onToken === 'function'
      const enhancedPayload = {
        ...payload,
        model: remoteModel,
        think: true,
        stream: isStream,
        options: {
          num_ctx: 65536,
          num_predict: -1,
          temperature: 0.2,
          ...(payload.options || {})
        }
      }
      const remoteUrl = `http://${remoteHost}:${remotePort}${endpoint}`
      let response
      try {
        response = await axios.post(remoteUrl, enhancedPayload, {
          timeout: 180000,
          ...(isStream ? { responseType: 'stream' } : {})
        })
      } catch (postErr) {
        if (postErr.response?.status === 500) {
          logger.warn('queryCodeCapableModel: Remote PC returned 500 (likely loading weights into VRAM). Retrying once in 1.5s...')
          await new Promise(resolve => setTimeout(resolve, 1500))
          response = await axios.post(remoteUrl, enhancedPayload, {
            timeout: 180000,
            ...(isStream ? { responseType: 'stream' } : {})
          })
        } else {
          throw postErr
        }
      }

      if (isStream) {
        const data = await consumeOllamaStream(response.data, onToken)
        if (data?.message?.content || (Array.isArray(data?.message?.tool_calls) && data.message.tool_calls.length > 0)) return data
      }

      const data = response.data
      const content = data?.message?.content

      // If content is empty but thinking was returned and contains a JSON command object, extract it
      if ((!content || content.length === 0) && data?.message?.thinking) {
        const thinkText = data.message.thinking
        const cmdMatch = thinkText.match(/\{[\s\S]*"command"[\s\S]*\}/)
        if (cmdMatch) {
          logger.info('queryCodeCapableModel: Extracted valid command from thinking block when content was empty.')
          return { message: { role: 'assistant', content: cmdMatch[0] } }
        }
      }

      // If think: true produced empty content, retry once with think: false
      if ((!content || content.length === 0) && (!data?.message?.tool_calls || data.message.tool_calls.length === 0) && enhancedPayload.think !== false) {
        logger.warn(`queryCodeCapableModel: Remote Model [${remoteModel}] produced empty content with think: true. Retrying with think: false...`)
        const noThinkPayload = { ...enhancedPayload, think: false, stream: false }
        const retryResp = await axios.post(remoteUrl, noThinkPayload, { timeout: 180000 })
        const retryData = retryResp.data
        if (retryData && retryData.message && ((typeof retryData.message.content === 'string' && retryData.message.content.trim().length > 0) || (Array.isArray(retryData.message.tool_calls) && retryData.message.tool_calls.length > 0))) {
          return retryData
        }
      }

      if (data && data.message && (
        (typeof data.message.content === 'string' && data.message.content.trim().length > 0) ||
        (Array.isArray(data.message.tool_calls) && data.message.tool_calls.length > 0)
      )) {
        return data
      }
      if (data && data.response && data.response.trim().length > 0) {
        return { message: { role: 'assistant', content: data.response } }
      }
      throw new Error(`Remote Model ${remoteModel} returned empty or invalid response.`)
    } catch (err) {
      logger.warn(`queryCodeCapableModel: Remote PC code generation failed (${err.message}). Bypassing local Mac and falling straight to Gemini.`)
    }
  } else {
    logger.info('queryCodeCapableModel: Remote PC is offline. Bypassing local Mac and routing code task directly to Gemini.')
  }

  // Level 2: Gemini API
  return queryOllama(endpoint, payload, 2, onToken)
}

module.exports = {
  queryOllama,
  queryOllamaWithContext,
  checkOllamaOnline,
  queryLocalOrRemote,
  queryCodeCapableModel,
  getActiveModelCapabilities,
  consumeOllamaStream,
  consumeGeminiStream,
  createStreamWatchdog
}
