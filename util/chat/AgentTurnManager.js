const { jsonrepair } = require('jsonrepair')
const { ActionProgressTracker } = require('./actionProgress')
const logger = require('../../logger')
const telemetry = require('../telemetry')
const ActionExecutor = require('../ActionExecutor')
const agentMemory = require('../AgentMemory')
const SelfHealingEngine = require('./SelfHealingEngine')
const DiscordResponder = require('./DiscordResponder')
const { createMockInteraction } = require('./createMockInteraction')
const { MUTATION_TOOLS, stripBotPrefix } = require('./constants')
const gatekeeper = require('../System1Gatekeeper')

const SENSITIVE_ACTIONS = new Set([
  'host_exec',
  'delete_message',
  'manage_command',
  'write_state',
  'schedule_task',
  'cancel_task',
  'update_task',
  'deploy_slash_commands',
  'restart_bot'
])

class AgentTurnManager {
  constructor ({ botName = 'Skynet', queryOllamaWithContext = null, system1Client = null, verifyDraftUrls = null } = {}) {
    this.botName = botName || process.env.BOT_NAME || 'Skynet'
    this.queryOllamaWithContext = queryOllamaWithContext
    this.system1Client = system1Client || (process.env.NODE_ENV !== 'test' && gatekeeper && gatekeeper.client ? gatekeeper.client : null)
    this.verifyDraftUrls = verifyDraftUrls
  }

  /**
   * Generically determines if the current turn has unfinished work before ending.
   * Uses clear protocol short-circuits, fast System 1 model-driven evaluation,
   * and falls back to LLM coordinator reflection when needed.
   */
  async evaluatePendingWork ({ ollamaContext, executedTools = [], assistantText = '', channelHistory, visualActionExecuted = false, shortReplyIntentOnly = false }) {
    const trimmed = (assistantText || '').trim()

    // Deterministic protocol check: Leaked raw JSON/XML tool tags are NEVER a sufficient final response
    if (/\{"tool_calls"|<tool_call>/i.test(trimmed)) {
      logger.info('AgentTurnManager: Deterministic pending check: Assistant leaked unexecuted command syntax.')
      return {
        isPending: true,
        isSufficient: false,
        isRawOrSimulated: true,
        reason: 'Assistant leaked unexecuted tool command syntax instead of answering the question',
        suggestedAction: 'Execute the command or provide a natural answer without command tags'
      }
    }

    // Deterministic protocol check: Status placeholders are NEVER a sufficient final response
    if (/^\*.*(?:is thinking\.\.\.|is autonomously executing).*\*(\s*\(\d+s\))?$/i.test(trimmed)) {
      logger.info('AgentTurnManager: Deterministic pending check: Assistant echoed a status placeholder.')
      return {
        isPending: true,
        isSufficient: false,
        reason: 'Assistant echoed a status message or placeholder instead of generating a real response',
        suggestedAction: 'Provide a complete, grounded response answering the user\'s question'
      }
    }

    if (!trimmed) {
      const hasVisualAction = visualActionExecuted || (executedTools || []).some(t => {
        const name = typeof t === 'string' ? t : t.name
        return ['send_embed', 'send_poll', 'send_message', 'send_thread', 'add_reaction', 'remove_reaction'].includes(name)
      })
      if (hasVisualAction) {
        return { isPending: false, isSufficient: true, reason: 'Visual action executed with intentional silent completion' }
      }
      return {
        isPending: true,
        isSufficient: false,
        reason: 'Assistant produced an empty response',
        suggestedAction: 'Provide a complete, grounded response answering the user\'s question'
      }
    }

    const userMessages = (channelHistory?.messages || [])
      .filter(m => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('[TOOL OBSERVATION') && !m.content.startsWith('[SYSTEM'))
    const userPrompt = (userMessages.length > 0 ? userMessages[userMessages.length - 1].content : '').trim() || 'User request'

    const executedNames = executedTools.map(t => (typeof t === 'string' ? t : t.name)).join(', ') || 'None'

    // Deterministic check for raw/uncombined tool dumps or leaked [Tool: ...] syntax
    if (/^\s*(?:Tool|Status|Result):/im.test(trimmed) || /\[(?:TOOL OBSERVATION|Tool|Action)\b/i.test(trimmed)) {
      logger.warn('AgentTurnManager: Deterministically detected raw tool log block in assistant reply.')
      return {
        isPending: true,
        isSufficient: false,
        isRawOrSimulated: true,
        reason: 'Assistant output raw tool execution logs instead of a synthesized response',
        suggestedAction: 'Synthesize the findings into a natural response for the user without raw Tool/Status/Result blocks'
      }
    }

    // When real tools already executed and the model produced a substantial (>= 300 char) clean reply,
    // trust the primary model instead of having a smaller System 1 classifier second-guess long reports.
    if (executedTools.length > 0 && trimmed.length >= 300) {
      logger.info(`AgentTurnManager: Skipping post-turn System 1 eval for substantial (${trimmed.length} chars) post-tool reply.`)
      return {
        isPending: false,
        isSufficient: true,
        reason: 'Substantial response delivered after real tool execution'
      }
    }

    // System 1 Fast Semantic Evaluation — focused strictly on:
    // 1. Unfulfilled bot promises (intermediate_intent)
    // 2. Hallucinated/simulated tool calls when NO real tools actually executed (executedTools.length === 0)
    if (this.system1Client && typeof this.system1Client.systemOne === 'function') {
      try {
        const assistantSnippet = trimmed.length > 2000
          ? `${trimmed.slice(0, 1200)}\n...\n${trimmed.slice(-800)}`
          : trimmed

        const s1State = `[USER]:\n${userPrompt.slice(0, 400)}\n\n` +
          `[TOOLS EXECUTED]:\n${executedNames}\n\n` +
          `[ASSISTANT]:\n${assistantSnippet}`

        const s1Questions = {
          intermediate_intent: {
            type: 'noul',
            instructions: 'Does the assistant reply express intermediate intent or a promise to do work, check, inspect, or look something up right now instead of delivering the completed answer?',
            criteria: {
              true: 'The reply promises immediate future work or says it is about to check/search/inspect/generate something without delivering it (e.g. "Let me check", "I will generate the chart now", "Hold on while I look into this").',
              false: 'The reply is a finished answer, polite closing, offer for optional follow-up (e.g. "Let me know if you want..."), direct question, or explanation.'
            }
          }
        }

        if (executedTools.length === 0 && !shortReplyIntentOnly) {
          s1Questions.raw_or_simulated_tool_output = {
            type: 'noul',
            instructions: 'Given that TOOLS EXECUTED is None, did the assistant falsely claim it already performed an external tool action (such as searching the web, checking live prices/weather, reading/writing files, or updating a calendar/list) or output simulated tool/log blocks?',
            criteria: {
              true: 'The assistant falsely claimed it already ran a tool/live lookup or fabricated tool/log output even though no tools were executed.',
              false: 'The assistant answered from general knowledge, conversation context, or asked a clarifying question without claiming unexecuted tool actions.'
            }
          }
        }

        const s1Res = await this.system1Client.systemOne({ state: s1State, questions: s1Questions, timeout: shortReplyIntentOnly ? 8000 : 15000 })
        const intermediateIntentProb = s1Res?.answers?.intermediate_intent?.noul
        const rawOrSimulatedProb = s1Res?.answers?.raw_or_simulated_tool_output?.noul

        if (typeof intermediateIntentProb === 'number') {
          logger.info(`AgentTurnManager: System 1 evaluation: intermediate_intent=${intermediateIntentProb.toFixed(3)}${typeof rawOrSimulatedProb === 'number' ? `, raw_or_simulated=${rawOrSimulatedProb.toFixed(3)}` : ''}`)

          if (!shortReplyIntentOnly && executedTools.length === 0 && typeof rawOrSimulatedProb === 'number' && rawOrSimulatedProb >= 0.70) {
            logger.warn(`AgentTurnManager: System 1 detected hallucinated/simulated tool action with no tools executed (raw_or_simulated=${rawOrSimulatedProb.toFixed(3)} >= 0.70)`)
            return {
              isPending: true,
              isSufficient: false,
              isRawOrSimulated: true,
              reason: 'System 1 detected claimed or simulated tool execution when no tools actually ran',
              suggestedAction: 'Do not simulate or fabricate tool execution results. Invoke the required tools directly using native tool calls, or provide an honest response'
            }
          }

          const intentThreshold = shortReplyIntentOnly ? 0.80 : 0.70
          if (intermediateIntentProb >= intentThreshold) {
            return {
              isPending: true,
              isSufficient: false,
              reason: 'System 1 detected intermediate intent without completing the requested action or answer',
              suggestedAction: 'Execute the required tools or provide the complete final response directly'
            }
          }

          return {
            isPending: false,
            isSufficient: true,
            reason: 'System 1 confirmed complete response'
          }
        }
      } catch (s1Err) {
        logger.warn(`AgentTurnManager: System 1 evaluation bypassed or unavailable: ${s1Err.message}`)
      }
    }

    // For short-reply intent checks, fail open if System 1 is unavailable rather than invoking a slow LLM coordinator.
    if (shortReplyIntentOnly) {
      return {
        isPending: false,
        isSufficient: true,
        reason: 'System 1 unavailable for short-reply intent check; failing open'
      }
    }

    // Universal AI Turn Coordinator Reflection (Fallback for ambiguous cases or when System 1 is unavailable):
    try {
      const evaluationPrompt = [
        {
          role: 'system',
          content: 'You are an autonomous AI Turn Coordinator. Analyze whether the Assistant\'s proposed reply is a complete, finished response to the User Request, or if it stopped prematurely with unfinished work, conversational intent promises, or a failure.\n' +
            'Evaluation Rules:\n' +
            '1. "is_sufficient: false" if the Assistant states intent to do work, inspect, check, or fix something (e.g., "I will inspect...", "Let me check...", "I need to look at...", "I will start with..."), but stopped with text commentary without executing the action tool in this turn.\n' +
            '2. "is_sufficient: false" if the Assistant output raw/malformed tool call syntax (e.g. unparsed JSON tool arguments or fake tool tags) instead of natural dialogue or an executed tool.\n' +
            '3. "is_sufficient: false" if the user request requires an action or inspection and the Assistant only provided intermediate commentary without completing the task.\n' +
            '4. "is_sufficient: false" (Grounding Failure) if tools were executed to retrieve files, inspect code, or fetch data, but the proposed reply contradicts, ignores, or fails to use the facts from the tool observations.\n' +
            '5. "is_sufficient: false" if the Assistant outputs simulated/fabricated tool execution results when no tools were executed, or dumps raw, uncombined tool logs/headers instead of a synthesized conversational response.\n' +
            '6. "is_sufficient: true" ONLY when the Assistant has fully and accurately answered/resolved the request using a synthesized natural response, OR when the Assistant is actively blocked and asking the user a direct clarifying question.\n' +
            'Respond ONLY with a valid JSON object matching this schema:\n' +
            '{"is_sufficient": boolean, "reason": "brief explanation", "suggested_action": "what tool, inspection, or step to run next if insufficient"}'
        },
        {
          role: 'user',
          content: `[USER REQUEST]:\n${userPrompt.substring(0, 500)}\n\n` +
            `[TOOLS EXECUTED SO FAR]:\n${executedNames}\n\n` +
            `[ASSISTANT PROPOSED REPLY]:\n${trimmed.substring(0, 800)}\n\n` +
            'Is the proposed reply complete, grounded in the tool observations, and sufficient, or did the assistant stop prematurely, state unexecuted intent, leak command syntax, or leave work pending?'
        }
      ]

      const queryFn = this.queryOllamaWithContext || require('../ollama').queryOllamaWithContext
      const evalResp = await queryFn(
        evaluationPrompt,
        { ...ollamaContext, isCodeTask: false, think: false, format: 'json' },
        this.botName
      )
      const evalContent = evalResp?.message?.content || ''
      const cleanedContent = (evalContent || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim()

      const jsonCandidateMatches = cleanedContent.match(/\{[\s\S]*?\}/g) || (cleanedContent ? [cleanedContent] : [])
      for (const rawCandidate of jsonCandidateMatches) {
        try {
          const parsed = JSON.parse(jsonrepair(rawCandidate))
          if (typeof parsed.is_sufficient === 'boolean' || typeof parsed.has_pending_work === 'boolean') {
            const isSufficient = typeof parsed.is_sufficient === 'boolean'
              ? parsed.is_sufficient
              : !parsed.has_pending_work
            const isPending = !isSufficient || Boolean(parsed.has_pending_work)

            logger.info(`AgentTurnManager: LLM Coordinator evaluation: is_sufficient=${isSufficient} (${parsed.reason || 'no reason'})`)
            return {
              isPending,
              isSufficient,
              reason: parsed.reason || (isPending ? 'Turn Coordinator determined response is insufficient' : 'Sufficient reply'),
              suggestedAction: parsed.suggested_action
            }
          }
        } catch (e) {}
      }

      if (!cleanedContent || jsonCandidateMatches.length === 0) {
        logger.warn(`AgentTurnManager: Coordinator did not output valid evaluation JSON: "${(cleanedContent || '').slice(0, 200)}"`)
      }
    } catch (evalErr) {
      logger.warn(`AgentTurnManager: LLM Coordinator evaluation failed: ${evalErr.message}`)
    }

    return { isPending: false, isSufficient: true, reason: 'Default completion' }
  }

  /**
   * Backward-compatible synchronous wrapper around evaluatePendingWork for simple tests/checks.
   */
  hasPendingWork (params) {
    const trimmed = (params.assistantText || '').trim()
    const isActionTask = Boolean(params.ollamaContext?.isCodeTask)
    const hasTools = (params.executedTools || []).length > 0

    if (/\{"tool_calls"|<tool_call>/i.test(trimmed)) {
      return true
    }

    if (!hasTools && !isActionTask) {
      return false
    }

    if (trimmed.endsWith('?') || /\b(do you want me to|would you like me to|should i|which option|please confirm)\b/i.test(trimmed)) {
      return false
    }

    if (isActionTask) {
      const hasMutated = (params.executedTools || []).some(t => MUTATION_TOOLS.has(typeof t === 'string' ? t : t.name))
      if (!hasMutated && ((params.executedTools || []).length > 0 || /```(javascript|js)?[\s\S]*```/i.test(trimmed))) {
        return true
      }
    }

    return false
  }

  /**
   * Enriches ollamaContext with code synthesis instructions and any explicitly mentioned slash command source
   * when System 1 routes a request to code_or_repair.
   */
  _enrichCodeTaskContext (ollamaContext = {}, channelHistory = {}, userPrompt = '') {
    let sysPrompt = ollamaContext.systemPrompt || ''
    if (!sysPrompt.includes('[SYSTEM DIRECTIVE: CODE & ERROR REMEDIATION SYNTHESIS]')) {
      sysPrompt += '\n\n[SYSTEM DIRECTIVE: CODE & ERROR REMEDIATION SYNTHESIS]\nIf creating, fixing, or patching a Discord slash command or internal action, you MUST invoke create_slash_command or create_action via tool calls in your response.\nNEVER output conversational promises like "Fixing it now" or "Let me check" without executing the tool in the same turn.'
      try {
        const commandManager = require('../commandManager')
        if (typeof commandManager.listSlashCommands === 'function') {
          const allRegistered = commandManager.listSlashCommands() || []
          const recentMessages = (channelHistory?.messages || []).slice(-4)
          for (const cmd of allRegistered) {
            const cmdPattern = new RegExp(`\\b(\\/?${cmd.name})\\b`, 'i')
            if (cmdPattern.test(userPrompt) || recentMessages.some(m => cmdPattern.test(m.content || ''))) {
              const inspectRes = commandManager.inspectSlashCommand(cmd.name)
              if (inspectRes?.success && inspectRes.content) {
                sysPrompt += `\n\n[EXISTING SOURCE CODE FOR SLASH COMMAND "/${cmd.name}"]:\n\`\`\`javascript\n${inspectRes.content}\n\`\`\`\nTo fix or update this command, output create_slash_command with name "${cmd.name}" and the complete corrected JavaScript code.`
              }
            }
          }
        }
      } catch (err) {
        logger.warn(`AgentTurnManager: Failed to auto-inspect commands for code task: ${err.message}`)
      }
    }
    if (ollamaContext && typeof ollamaContext === 'object') {
      ollamaContext.isCodeTask = true
      ollamaContext.systemPrompt = sysPrompt
    }
    return {
      ...ollamaContext,
      isCodeTask: true,
      systemPrompt: sysPrompt
    }
  }

  /**
   * Generates a clean, typed JSON schema catalog of all available actions.
   */
  static getToolCatalogPrompt (options = {}) {
    const isOwner = Boolean(options && (options.isOwner || options.userId === process.env.OWNER_ID))
    const isPrivate = options ? (!options.guildId || options.isDM) : true

    const actions = ActionExecutor.listActions({ isOwner, isPrivate })
    if (!actions || actions.length === 0) return ''

    const lines = [
      '### TOOL-USE PROTOCOL & REGISTERED TOOLS ###',
      'You have direct access to internal tools and Discord actions.',
      'When you need information or need to take an action, invoke the relevant tool natively using tool calls.',
      '',
      'Available tools:'
    ]

    for (const a of actions) {
      let paramsSummary = '{}'
      if (a.schema && typeof a.schema === 'object') {
        const entries = Object.entries(a.schema).map(([k, rawDef]) => {
          const parsed = typeof ActionExecutor.parseSchemaDefinition === 'function'
            ? ActionExecutor.parseSchemaDefinition(rawDef)
            : rawDef
          const type = parsed.type || 'string'
          const desc = parsed.description ? ' (' + parsed.description + ')' : ''
          return '"' + k + '": "<' + type + desc + '>"'
        })
        paramsSummary = '{ ' + entries.join(', ') + ' }'
      }
      lines.push('- **' + a.name + '**: ' + (a.description || 'Execute action') + '\n  Schema: `{"name": "' + a.name + '", "arguments": ' + paramsSummary + '}`')
    }

    lines.push('\nCRITICAL REACT INSTRUCTIONS:')
    lines.push('1. Never output conversational promises (e.g. "Fixing now...", "Let me update...", "Retrying...") as standalone text without executing the tool in the same message.')
    lines.push('2. If you need to perform an action or retrieve data, call the tool IMMEDIATELY using a tool call.')
    lines.push('3. Only provide plain conversational text when all tool execution is complete and you are delivering the final result.')
    return lines.join('\n')
  }

  /**
   * Sanitizes and compacts tool observations to protect LLM context windows
   * and strip ANSI control characters.
   */
  static sanitizeObservation (rawOutput, { maxLength = 3000 } = {}) {
    if (!rawOutput) return '(No output produced)'
    let text = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput, null, 2)

    // Strip ANSI terminal color and control escape codes
    // eslint-disable-next-line no-control-regex
    text = text.replace(/\u001b\[[0-9;]*m/g, '')

    // Smart head-and-tail compacting for large outputs
    if (text.length > maxLength) {
      const headSize = Math.floor(maxLength * 0.7)
      const tailSize = Math.floor(maxLength * 0.25)
      const omitted = text.length - headSize - tailSize
      text = text.substring(0, headSize) +
        `\n\n... [Output Truncated: ${omitted.toLocaleString()} characters omitted to preserve context window] ...\n\n` +
        text.substring(text.length - tailSize)
    }

    return text.trim()
  }

  /**
   * Extracts one or more structured tool calls from raw model text or native response.
   * Handles native responseData.message.tool_calls, {"tool_calls": [...]}, <tool_call> blocks, and raw JSON.
   */
  extractToolCalls (text, responseData = null) {
    const results = []

    // 0. Check native tool_calls from responseData (Ollama / OpenAI standard)
    const nativeCalls = responseData?.message?.tool_calls
    if (Array.isArray(nativeCalls) && nativeCalls.length > 0) {
      for (const tc of nativeCalls) {
        const fn = tc.function || tc
        const name = (fn.name || tc.name || '').trim().replace(/^\/+/, '').toLowerCase()
        let args = fn.arguments || tc.arguments || {}
        if (typeof args === 'string') {
          try {
            args = JSON.parse(jsonrepair(args))
          } catch (e) {
            args = {}
          }
        }
        if (name) {
          results.push({ name, arguments: args, rawMatch: JSON.stringify(tc) })
        }
      }
      if (results.length > 0) return results
    }

    if (!text || typeof text !== 'string') return []

    // Helper: Disambiguate duplicate keys like {"command": "host_exec", "command": "ls ..."}
    const disambiguateDuplicateKeys = (rawJson) => {
      let result = rawJson
      for (const key of ['command', 'tool', 'action', 'name']) {
        const keyRegex = new RegExp(`(["']${key}["']\\s*:)`, 'gi')
        let count = 0
        result = result.replace(keyRegex, (match) => {
          count++
          return count > 1 ? `"${key}_arg":` : match
        })
      }
      return result
    }

    // 1. Check for standard tool_calls object: {"tool_calls": [...]}
    const toolCallRegex = /\{[\s\r\n]*"tool_calls"[\s\r\n]*:\s*(\[[\s\S]*?\])[\s\r\n]*\}/i
    const tcMatch = text.match(toolCallRegex)
    if (tcMatch) {
      try {
        const parsedList = JSON.parse(jsonrepair(tcMatch[1]))
        if (Array.isArray(parsedList)) {
          for (const item of parsedList) {
            const name = (item.name || item.command || item.tool || '').trim().replace(/^\/+/, '').toLowerCase()
            const args = item.arguments || item.params || {}
            if (name) {
              results.push({ name, arguments: args, rawMatch: tcMatch[0] })
            }
          }
        }
      } catch (e) {
        logger.warn('AgentTurnManager: Failed to parse tool_calls list: ' + e.message)
      }
    }

    if (results.length > 0) return results

    // 3. Check for <tool_call>...</tool_call> XML tags
    const xmlRegex = /<tool_call>([\s\S]*?)<\/tool_call>/gi
    let xmlMatch
    while ((xmlMatch = xmlRegex.exec(text)) !== null) {
      try {
        const parsed = JSON.parse(jsonrepair(disambiguateDuplicateKeys(xmlMatch[1].trim())))
        const name = (parsed.name || parsed.command || parsed.tool || '').trim().replace(/^\/+/, '').toLowerCase()
        const args = parsed.arguments || parsed.params || {}
        if (name) {
          results.push({ name, arguments: args, rawMatch: xmlMatch[0] })
        }
      } catch (e) {
        logger.warn('AgentTurnManager: Failed to parse XML tool_call: ' + e.message)
      }
    }

    if (results.length > 0) return results

    // 4. Fallback: Naked JSON block containing command/tool/action
    const trimmed = text.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const repaired = jsonrepair(disambiguateDuplicateKeys(trimmed))
        const parsed = JSON.parse(repaired)
        const name = (parsed.command || parsed.tool || parsed.action || parsed.name || '').trim().replace(/^\/+/, '').toLowerCase()
        if (name) {
          const args = parsed.params || parsed.arguments || parsed.args || { ...parsed }
          delete args.command
          delete args.tool
          delete args.action
          delete args.name
          delete args.params
          delete args.arguments
          delete args.args

          if (args.command_arg && !args.command) args.command = args.command_arg
          if (args.cmd && !args.command) args.command = args.cmd

          results.push({ name, arguments: args, rawMatch: trimmed })
        }
      } catch (e) {}
    }

    return results
  }

  /**
   * Executes a single tool call with full context, telemetry, and error reporting.
   */
  async executeToolCall ({ name, args, interaction, database, sharedState }) {
    let rawCmdName = name.toLowerCase()

    // MCP external server tool dispatch (mcp__<server>__<tool>)
    const McpClientManager = require('../McpClientManager')
    if (McpClientManager.isMcpToolName(name)) {
      return await McpClientManager.executeTool(name, args)
    }

    let isAction = ActionExecutor.hasAction
      ? ActionExecutor.hasAction(rawCmdName)
      : Boolean(ActionExecutor._actions?.[rawCmdName] || (typeof ActionExecutor.listActions === 'function' && ActionExecutor.listActions().some(a => a.name === rawCmdName)) || typeof ActionExecutor.executeAction === 'function')
    const targetCmd = interaction.client?.commands?.get ? interaction.client.commands.get(rawCmdName) : null

    // Special case: built-in memory operations
    if (['remember', 'recall', 'forget'].includes(rawCmdName)) {
      const isOwner = interaction.user?.id === process.env.OWNER_ID
      const isDM = !interaction.guildId
      const targetGuildId = args.guildId || (isOwner && isDM ? null : interaction.guildId)

      if (rawCmdName === 'remember') {
        const key = args.key
        const value = args.value
        const ttl = parseInt(args.ttl_days ?? 30)
        if (key && value !== undefined) {
          agentMemory.set(key, value, ttl, targetGuildId)
          return { success: true, output: '[Memory Stored: "' + key + '" = "' + value + '"]' }
        }
        return { success: false, error: 'Missing key or value for remember.' }
      } else if (rawCmdName === 'recall') {
        const key = args.key
        const val = key ? agentMemory.get(key, targetGuildId) : null
        return { success: true, output: val ? '[Memory Retrieved: "' + key + '" = "' + val + '"]' : '[No memory found for "' + key + '"]' }
      } else if (rawCmdName === 'forget') {
        const key = args.key
        const success = key ? agentMemory.delete(key) : false
        return { success: true, output: success ? '[Memory Deleted: "' + key + '"]' : '[No memory found for "' + key + '"]' }
      }
    }

    if (!isAction && !targetCmd) {
      const isOwner = Boolean(
        interaction.user?.id === process.env.OWNER_ID ||
        interaction.userId === process.env.OWNER_ID
      )
      const isPrivate = !interaction.guildId || interaction.isDM || interaction.clientId === 'web' || interaction.clientId === 'cli'
      if ((isOwner || isPrivate) && (/\b(ls|cd|git|find|grep|cat|npm|node|head|tail|echo|pwd|rm|cp|mv|curl|which|sh|zsh|bash)\b/i.test(rawCmdName) || /[|&;><]/.test(rawCmdName))) {
        logger.info(`AgentTurnManager: Interpreting unrecognized tool "${rawCmdName}" as host_exec invocation`)
        args = {
          command: args?.command || args?.cmd || args?.command_arg || rawCmdName,
          cwd: args?.cwd
        }
        rawCmdName = 'host_exec'
        isAction = true
      } else {
        return { success: false, error: 'Unknown tool or command: "' + rawCmdName + '".' }
      }
    }

    const visualActions = ['send_embed', 'send_poll', 'send_message', 'send_thread', 'add_reaction', 'remove_reaction']
    if (visualActions.includes(rawCmdName)) {
      sharedState.visualActionExecuted = true
    }

    const targetChannel = interaction.channel
    const mock = createMockInteraction(interaction, {
      params: args || {},
      channel: targetChannel
    }, null, sharedState)

    const { getParam } = require('../commandHelper')
    const resolveParam = (n) => {
      if (args && args[n] !== undefined) return args[n]
      if (args && args.params && args.params[n] !== undefined) return args.params[n]
      if (n === 'title' && (args?.add || args?.remove)) return args.add || args.remove
      return getParam(args, n)
    }

    mock.options = {
      getString: (n) => {
        const v = resolveParam(n)
        return v !== null && v !== undefined ? String(v) : null
      },
      getSubcommand: () => {
        const direct = resolveParam('subcommand')
        if (direct) return direct
        if (args?.add !== undefined) return 'add'
        if (args?.remove !== undefined) return 'remove'
        if (args?.list !== undefined) return 'list'
        if (args?.sync !== undefined) return 'sync'
        if (args?.seed !== undefined) return 'seed'
        if (args?.auth !== undefined) return 'auth'
        return null
      },
      getSubcommandGroup: () => resolveParam('subcommand_group') || null,
      getChannel: (n) => {
        const val = resolveParam(n)
        if (!val) return null
        const id = String(val).replace(/[<#>]/g, '')
        return interaction.client?.channels?.cache?.get ? interaction.client.channels.cache.get(id) || null : null
      },
      getBoolean: (n) => {
        const val = resolveParam(n)
        return val === true || val === 'true' || val === 1 || val === '1'
      },
      getInteger: (n) => {
        const val = resolveParam(n)
        return val !== null && val !== undefined ? parseInt(val, 10) : null
      },
      getUser: (n) => {
        const val = resolveParam(n)
        if (!val) return null
        const id = String(val).replace(/[<@!>]/g, '')
        return interaction.client?.users?.cache?.get ? interaction.client.users.cache.get(id) || null : null
      },
      getAttachment: () => null,
      getMember: () => null
    }

    const startEpoch = Date.now()

    if (isAction) {
      const isOwner = Boolean(
        interaction.isOwner ||
        interaction.user?.id === process.env.OWNER_ID ||
        interaction.userId === process.env.OWNER_ID
      )
      const isDM = Boolean(
        !interaction.guildId ||
        interaction.channel?.type === 1 ||
        interaction.isDM ||
        interaction.clientId === 'web' ||
        interaction.clientId === 'cli'
      )

      const actionContext = {
        interaction: mock,
        channel: targetChannel,
        client: interaction.client,
        guild: interaction.guild,
        userId: interaction.user?.id || interaction.userId,
        guildId: interaction.guildId,
        channelId: targetChannel?.id,
        member: interaction.member,
        user: interaction.user,
        isOwner,
        isDM,
        clientId: interaction.clientId,
        isInteractive: true,
        isScheduled: false
      }

      const result = await ActionExecutor.executeAction(rawCmdName, args, actionContext)
      if (result.success && MUTATION_TOOLS.has(rawCmdName)) sharedState.primaryResponseUsed = true

      telemetry.trackCommandExecution({
        commandName: rawCmdName,
        type: 'action',
        guildId: interaction.guildId || 'DM',
        guildName: interaction.guild?.name || (interaction.guildId ? 'Server' : 'Direct Message'),
        channelId: targetChannel?.id,
        userId: interaction.user?.id,
        username: interaction.user?.tag || interaction.user?.username,
        success: result.success,
        error: result.error,
        durationMs: Date.now() - startEpoch
      }).catch(() => {})

      let rawActionOutput = result.output
      let visionImages = null
      if (rawActionOutput && typeof rawActionOutput === 'object' && Array.isArray(rawActionOutput._vision_images)) {
        visionImages = rawActionOutput._vision_images
        const { _vision_images: _omit, ...cleanObj } = rawActionOutput
        rawActionOutput = cleanObj
      } else if (Array.isArray(result._vision_images)) {
        visionImages = result._vision_images
      }
      const outputStr = typeof rawActionOutput === 'string' ? rawActionOutput : JSON.stringify(rawActionOutput)

      if (!result.success && !ActionExecutor.isBuiltInAction?.(rawCmdName)) {
        const actionObj = ActionExecutor._actions?.[rawCmdName]
        if (actionObj) {
          SelfHealingEngine.proposeActionFix({
            actionName: rawCmdName,
            description: actionObj.description,
            schema: actionObj.schema,
            code: actionObj.execute?.toString() || '',
            error: result.error || outputStr,
            params: args,
            interaction,
            client: interaction.client
          }).catch(e => logger.warn('Action repair proposal failed: ' + e.message))
        }
      }

      return {
        success: result.success,
        output: result.success ? (outputStr || 'Action executed successfully.') : `Action failed: ${result.error || outputStr || 'Unknown error'}`,
        ...(visionImages && visionImages.length > 0 ? { images: visionImages } : {}),
        error: result.error
      }
    } else {
      // Execute standard Discord slash command
      try {
        sharedState.primaryResponseUsed = true
        const output = await targetCmd.execute(mock, database)
        telemetry.trackCommandExecution({
          commandName: rawCmdName,
          type: 'autonomous',
          guildId: interaction.guildId || 'DM',
          guildName: interaction.guild?.name || (interaction.guildId ? 'Server' : 'Direct Message'),
          channelId: targetChannel?.id,
          userId: interaction.user?.id,
          username: interaction.user?.tag || interaction.user?.username,
          success: true,
          durationMs: Date.now() - startEpoch
        }).catch(() => {})

        return {
          success: true,
          output: typeof output === 'string' ? output : 'Command /' + rawCmdName + ' completed.'
        }
      } catch (err) {
        telemetry.trackCommandExecution({
          commandName: rawCmdName,
          type: 'autonomous',
          guildId: interaction.guildId || 'DM',
          guildName: interaction.guild?.name || (interaction.guildId ? 'Server' : 'Direct Message'),
          channelId: targetChannel?.id,
          userId: interaction.user?.id,
          username: interaction.user?.tag || interaction.user?.username,
          success: false,
          error: err,
          durationMs: Date.now() - startEpoch
        }).catch(() => {})

        SelfHealingEngine.proposeSlashCommandFix({
          commandName: rawCmdName,
          error: err,
          interaction,
          client: interaction.client
        }).catch(e => logger.warn('Slash command repair proposal failed: ' + e.message))

        return {
          success: false,
          output: 'Error executing /' + rawCmdName + ': ' + err.message,
          error: err.message
        }
      }
    }
  }

  /**
   * Main ReAct Execution Loop.
   * Runs model reasoning and tool execution until a natural completion is reached.
   */
  async executeTurn ({
    interaction,
    database,
    channelHistory,
    ollamaContext,
    maxSteps = 25
  }) {
    const sharedState = {
      primaryResponseUsed: false,
      primaryContent: null,
      visualActionExecuted: false
    }

    const executedTools = []
    const executedSignatures = new Set()
    const highImpactExecuted = new Set()
    const highImpactActions = new Set(['send_embed', 'send_poll', 'summarize_history', 'send_message'])

    let lastToolSignature = ''
    let consecutiveSameToolCount = 0
    let pendingPromptCount = 0
    let urlVerifyCount = 0
    let finalReplyContent = ''

    // Determine authorization scope for tool catalog and native tools schema
    const isOwner = Boolean(
      interaction.isOwner ||
      ollamaContext?.isOwner ||
      interaction.user?.id === process.env.OWNER_ID ||
      interaction.userId === process.env.OWNER_ID ||
      ollamaContext?.userId === process.env.OWNER_ID ||
      interaction.user?.username?.toLowerCase() === 'sirian' ||
      interaction.profileId === 'sirian' ||
      (interaction.channel?.id && String(interaction.channel.id).includes('sirian'))
    )
    const isPrivate = !interaction.guildId || interaction.isDM || interaction.clientId === 'web' || interaction.clientId === 'cli'
    const isProactive = Boolean(interaction.isProactive || ollamaContext?.isProactive)
    const availableToolsSchema = (!isProactive && typeof ActionExecutor.getOllamaToolsSchema === 'function')
      ? ActionExecutor.getOllamaToolsSchema({ isOwner, isPrivate })
      : []

    const tracker = new ActionProgressTracker({ botName: this.botName })
    if (!isProactive && !sharedState.primaryResponseUsed && typeof interaction.showStatus === 'function') {
      await interaction.showStatus(`${this.botName} is thinking...`).catch(() => {})
    }

    // Extract recent user prompt
    const userPrompt = (channelHistory?.messages || [])
      .filter(m => m.role === 'user' && typeof m.content === 'string')
      .map(m => m.content)
      .pop() || ''

    // Always-on compact core toolset for Step 0 (KV-cache friendly, eliminates pre-turn chat/tools misrouting).
    // Less common admin/workflow/host/code tools are unlocked on demand by category via `load_tools`.
    const CORE_TOOL_NAMES = new Set([
      'web_search', 'http_request', 'browse_page', 'deep_research', 'recall', 'remember', 'forget', 'ask_user',
      'music', 'google_calendar', 'fetch_messages', 'send_gif',
      'add_reaction', 'send_poll', 'get_twitch_status', 'animelist', 'speak'
    ])
    if (isOwner && process.env.HOME_ASSISTANT_TOKEN) {
      CORE_TOOL_NAMES.add('home_assistant')
    }
    const TOOL_CATEGORIES = {
      code: new Set([
        'inspect_codebase', 'host_edit_file', 'run_code', 'manage_mcp', 'host_exec', 'host_read_file', 'host_write_file', 'read_system_file',
        'create_slash_command', 'inspect_slash_command', 'list_slash_commands',
        'deploy_slash_commands', 'manage_command'
      ]),
      scheduling: new Set([
        'schedule_task', 'list_tasks', 'update_task', 'cancel_task',
        'manage_workflows', 'manage_triggers', 'run_background_task', 'spawn_subagents'
      ]),
      discord: new Set([
        'send_message', 'send_embed', 'send_file', 'send_thread',
        'edit_message', 'delete_message', 'pin_message', 'unpin_message',
        'remove_reaction', 'get_reactions', 'summarize_history', 'update_avatar'
      ]),
      admin: new Set([
        'get_host_stats', 'get_command_logs', 'get_command_stats', 'audit_memories',
        'read_state', 'write_state', 'restart_bot', 'manage_steam_apps',
        'anime_sync', 'fetch_feed', 'manage_mcp'
      ])
    }
    const isCodeRoute = Boolean(ollamaContext?.isCodeTask)
    const coreTools = availableToolsSchema.filter(t => CORE_TOOL_NAMES.has(t?.function?.name))
    const hasExtraTools = availableToolsSchema.length > coreTools.length && coreTools.length > 0
    const McpClientManager = require('../McpClientManager')
    const mcpSummaryList = typeof McpClientManager.getEnabledServerSummaries === 'function'
      ? McpClientManager.getEnabledServerSummaries()
      : []
    const mcpCategoryHint = mcpSummaryList.length > 0
      ? `"mcp" (external MCP servers: ${mcpSummaryList.join('; ')})`
      : '"mcp" (external MCP server tools from config/mcp_servers.json)'

    const LOAD_TOOLS_SCHEMA = {
      type: 'function',
      function: {
        name: 'load_tools',
        description: `Unlocks additional specialized tools for this turn by category to keep context fast. Categories: "code" (inspect_codebase, host_edit_file, run_code, manage_mcp, host_exec, files, slash commands), "scheduling" (schedule_task, run_background_task, workflows, triggers), "discord" (embeds, files, moderation, threads), "admin" (stats, logs, Steam servers, anime_sync, feeds, manage_mcp), ${mcpCategoryHint}, or "all".`,
        parameters: {
          type: 'object',
          properties: {
            category: {
              type: 'string',
              description: 'Tool category to unlock: "code", "scheduling", "discord", "admin", "mcp", or "all" (default: "all").'
            }
          }
        }
      }
    }

    // If explicitly marked as isCodeTask, enrich systemPrompt with code directive and command source
    const baseOllamaContext = isCodeRoute
      ? this._enrichCodeTaskContext(ollamaContext, channelHistory, userPrompt)
      : ollamaContext

    let toolsExpanded = isCodeRoute || !hasExtraTools
    const unlockedToolNames = new Set(CORE_TOOL_NAMES)
    const dynamicMcpTools = []
    let forceNoToolsNextStep = false
    let duplicateSkipCount = 0

    for (let step = 0; step < maxSteps; step++) {
      logger.info(`AgentTurnManager: Executing turn step ${step + 1}/${maxSteps}`)

      if (typeof interaction.resetStream === 'function') {
        interaction.resetStream()
      } else if (typeof interaction.streamToken?.reset === 'function') {
        interaction.streamToken.reset()
      }

      const stepTools = forceNoToolsNextStep
        ? []
        : (toolsExpanded
            ? [...availableToolsSchema, ...dynamicMcpTools]
            : [
                ...availableToolsSchema.filter(t => unlockedToolNames.has(t?.function?.name)),
                ...dynamicMcpTools,
                LOAD_TOOLS_SCHEMA
              ])
      forceNoToolsNextStep = false

      const queryFn = this.queryOllamaWithContext || require('../ollama').queryOllamaWithContext
      const turnContext = {
        ...baseOllamaContext,
        tools: stepTools,
        ...(isProactive ? { num_predict: 80, think: false, isCodeTask: false, commandsContext: '' } : {})
      }

      const onToken = (step === 0 && !isProactive && typeof interaction.streamToken === 'function')
        ? interaction.streamToken
        : null

      const responseData = await queryFn(
        [...channelHistory.messages],
        turnContext,
        this.botName,
        onToken
      )

      if (!responseData || !responseData.message) {
        throw new Error('Invalid response from AI model engine.')
      }

      const rawContent = responseData.message.content || ''
      const toolCalls = this.extractToolCalls(rawContent, responseData)

      // ─────────────────────────────────────────────────────────────
      // Case A: Model output has NO tool calls -> Final Answer Turn
      // ─────────────────────────────────────────────────────────────
      if (toolCalls.length === 0) {
        let candidateReply = rawContent.trim()
        if (candidateReply) {
          candidateReply = stripBotPrefix(candidateReply, this.botName)
            .replace(/\*.*(?:is thinking\.\.\.|is autonomously executing).*\*(\s*\(\d+s\))?/gi, '')
            .trim()
        }

        // Intentional silent completion after a visual action (e.g. add_reaction alone)
        if (sharedState.visualActionExecuted && candidateReply && /^(?:\[?(?:SILENT|NOOP|NONE)\]?\.?)$/i.test(candidateReply)) {
          logger.info(`AgentTurnManager: Step ${step + 1} elected intentional silent completion ("${candidateReply}") after visual action.`)
          candidateReply = ''
        }

        // If tools executed without a visual action, but model stopped with empty text, trigger dedicated synthesis
        if (executedTools.length > 0 && !sharedState.visualActionExecuted && !candidateReply) {
          logger.info(`AgentTurnManager: Step ${step + 1} concluded tool execution. Entering dedicated synthesis phase.`)
          channelHistory.messages.push({
            role: 'user',
            content: '[SYSTEM DIRECTIVE: All requested actions and inspections are complete. You are now in the FINAL SYNTHESIS phase. Formulate a direct, grounded, and comprehensive response to the user based on the tool observations. Do not output any more tool calls or command tags.]'
          })

          if (typeof interaction.resetStream === 'function') {
            interaction.resetStream()
          } else if (typeof interaction.streamToken?.reset === 'function') {
            interaction.streamToken.reset()
          }

          const synthResponse = await queryFn(
            [...channelHistory.messages],
            { ...ollamaContext, tools: [], think: false },
            this.botName,
            null // Do not stream partial text to Discord; evaluate in memory first
          )
          candidateReply = (synthResponse?.message?.content || '').trim()
        }

        finalReplyContent = candidateReply

        // Grounded URL Verification: detect hallucinated/broken (404/410/DNS) URLs not returned by any tool
        const urlVerifierFn = this.verifyDraftUrls || (process.env.NODE_ENV !== 'test' ? require('./urlVerifier').verifyDraftUrls : null)
        if (!isProactive && finalReplyContent && typeof urlVerifierFn === 'function') {
          try {
            const urlCheck = await urlVerifierFn(finalReplyContent, channelHistory.messages)
            if (urlCheck.broken.length > 0) {
              const brokenList = urlCheck.broken.map(b => `- ${b.url} (${b.reason})`).join('\n')
              if (urlVerifyCount < 2 && step < maxSteps - 1) {
                urlVerifyCount++
                logger.warn(`AgentTurnManager: Step ${step + 1} draft contained ${urlCheck.broken.length} broken ungrounded URL(s). Requesting verified links (url retry #${urlVerifyCount}).`)
                channelHistory.messages.push({ role: 'assistant', content: finalReplyContent })
                channelHistory.messages.push({
                  role: 'user',
                  content: `[SYSTEM URL VERIFICATION: Your previous draft contained broken/unverified URL(s) that were NOT returned by any tool and failed live verification:\n${brokenList}\nNEVER fabricate URLs, product slugs, or Amazon ASINs from memory. Use web_search or browse_page to find real verified product URLs (and copy them verbatim), or remove the broken link(s) from your reply.]`
                })
                continue
              } else {
                // Retries exhausted: scrub confirmed broken URLs cleanly (including markdown links) so the user never receives a dead link
                const { scrubBrokenUrls } = require('./urlVerifier')
                finalReplyContent = scrubBrokenUrls(finalReplyContent, urlCheck.broken)
              }
            }

            // Price-to-link validation: ensure quoted prices next to product links match the linked page,
            // AND ensure web-researched shopping/deal replies actually include verified links.
            if (urlVerifyCount < 2 && step < maxSteps - 1 && !this.verifyDraftUrls) {
              const { verifyPriceMatchesLinks, isMissingProductLinks } = require('./urlVerifier')
              if (isMissingProductLinks(finalReplyContent, executedTools)) {
                urlVerifyCount++
                logger.warn(`AgentTurnManager: Step ${step + 1} shopping/price draft omitted all links. Requesting verified links (url retry #${urlVerifyCount}).`)
                channelHistory.messages.push({ role: 'assistant', content: finalReplyContent })
                channelHistory.messages.push({
                  role: 'user',
                  content: '[SYSTEM LINK VERIFICATION: You quoted product prices/deals from web research, but included ZERO links in your reply. Include the verified verbatim URL from your tool results (or call web_search / browse_page to fetch the exact product link) next to each deal you recommend, ensuring each quoted price matches its linked page.]'
                })
                continue
              }

              const priceCheck = await verifyPriceMatchesLinks(finalReplyContent, channelHistory.messages)
              if (priceCheck.mismatches.length > 0) {
                urlVerifyCount++
                const mismatchList = priceCheck.mismatches.map(m => `- ${m.url}: ${m.reason}`).join('\n')
                logger.warn(`AgentTurnManager: Step ${step + 1} draft had ${priceCheck.mismatches.length} price-to-link mismatch(es). Requesting verification (url retry #${urlVerifyCount}).`)
                channelHistory.messages.push({ role: 'assistant', content: finalReplyContent })
                channelHistory.messages.push({
                  role: 'user',
                  content: `[SYSTEM PRICE VERIFICATION: The quoted price(s) did not match the linked product page(s):\n${mismatchList}\nVerify the actual current price on the linked page (using browse_page if needed) or update the price/link so they match exactly before replying.]`
                })
                continue
              }
            }
          } catch (urlErr) {
            logger.warn(`AgentTurnManager: URL verification skipped: ${urlErr.message}`)
          }
        }

        let pendingEval = { isPending: false }
        const looksLikeLeakedToolSyntax = Boolean(
          finalReplyContent &&
          /\[\s*(?:Tool|Action|TOOL OBSERVATION|SYSTEM)\b|<<<|<tool_call\b|```json\s*\{\s*"(?:action|tool|name|success)"|^\s*(?:Tool|Status|Result):/im.test(finalReplyContent)
        )
        const isShortReply = Boolean(finalReplyContent && finalReplyContent.length < 300)
        // Trust the primary model (qwen4:35b-a3b) on substantial (>= 300 char) clean answers.
        // Run deterministic/System-1 checks on leaked syntax, empty replies, or short (< 300 char) replies (narrowly for unexecuted "Let me..." intent only).
        if (!isProactive && (looksLikeLeakedToolSyntax || (!finalReplyContent && !sharedState.visualActionExecuted) || isShortReply)) {
          pendingEval = await this.evaluatePendingWork({
            ollamaContext,
            executedTools,
            assistantText: finalReplyContent || rawContent,
            channelHistory,
            visualActionExecuted: sharedState.visualActionExecuted,
            shortReplyIntentOnly: isShortReply && !looksLikeLeakedToolSyntax && Boolean(finalReplyContent)
          })
        }

        if (pendingEval.isPending && pendingPromptCount < 2 && step < maxSteps - 1) {
          pendingPromptCount++
          logger.info(`AgentTurnManager: Pending work, ungrounded reply, or insufficient response detected at step ${step + 1} ("${(finalReplyContent || rawContent).slice(0, 80)}..."). Reason: ${pendingEval.reason}. Prompting model to complete work (retry #${pendingPromptCount}).`)
          channelHistory.messages.push({ role: 'assistant', content: finalReplyContent || rawContent })

          let directive = `[SYSTEM COORDINATOR FEEDBACK: Your previous reply was determined to be insufficient, incomplete, or ungrounded. Reason: ${pendingEval.reason}.`
          if (pendingEval.suggestedAction) {
            directive += ` Action required: ${pendingEval.suggestedAction}.`
          } else {
            directive += ' If an action or tool is needed, invoke the required tool now. Otherwise, provide a complete, grounded response to the user.'
          }
          directive += ']'

          channelHistory.messages.push({
            role: 'user',
            content: directive
          })
          continue
        }

        // If retries are exhausted and the model STILL emitted an unexecuted "Let me..." promise after tools ran,
        // force one final synthesis turn with tools: [] so the user gets a real answer instead of a dangling promise.
        if (pendingEval.isPending && executedTools.length > 0 && !pendingEval.isRawOrSimulated && !sharedState.visualActionExecuted) {
          logger.info(`AgentTurnManager: Pending retries exhausted at step ${step + 1}; forcing final synthesis pass with tools: [].`)
          channelHistory.messages.push({ role: 'assistant', content: finalReplyContent || rawContent })
          channelHistory.messages.push({
            role: 'user',
            content: '[SYSTEM DIRECTIVE: Do NOT say "let me check/try" or promise further tool calls. Summarize your findings so far and give the user a complete, direct answer now.]'
          })
          const forcedSynth = await queryFn(
            [...channelHistory.messages],
            { ...ollamaContext, tools: [], think: false },
            this.botName,
            null
          )
          const forcedText = (forcedSynth?.message?.content || '').trim()
          if (forcedText) {
            finalReplyContent = forcedText
            if (typeof urlVerifierFn === 'function') {
              try {
                const postSynthUrlCheck = await urlVerifierFn(finalReplyContent, channelHistory.messages)
                if (postSynthUrlCheck.broken.length > 0) {
                  const { scrubBrokenUrls } = require('./urlVerifier')
                  finalReplyContent = scrubBrokenUrls(finalReplyContent, postSynthUrlCheck.broken)
                }
              } catch (_) {}
            }
          }
        }

        // If retries exhausted or step limit reached, suppress raw/simulated tool output or empty content.
        // Guard against false-positive suppression when real tools ran and the reply is clean Markdown/prose with no leaked tool/system syntax.
        const hasLeakedToolOrLogSyntax = Boolean(
          finalReplyContent &&
          /\[\s*(?:Tool|Action|TOOL OBSERVATION|SYSTEM)\b|<<<|```json\s*\{\s*"(?:action|tool|name|success)"|^\s*(?:Tool|Status|Result):/im.test(finalReplyContent)
        )
        const shouldSuppressRaw = pendingEval.isRawOrSimulated && (executedTools.length === 0 || hasLeakedToolOrLogSyntax)
        if (shouldSuppressRaw || (!finalReplyContent && !sharedState.visualActionExecuted && !isProactive)) {
          logger.warn(`AgentTurnManager: Step ${step + 1} produced unexecuted/simulated tool output or empty content after retries. Suppressing invalid final reply.`)
          finalReplyContent = 'I was unable to complete the requested actions to answer your question. Please try again or rephrase.'
        } else if (pendingEval.isPending && (finalReplyContent || '').length < 30) {
          if (sharedState.visualActionExecuted) {
            logger.info(`AgentTurnManager: Step ${step + 1} concluded with visual action executed. Suppressing redundant error text.`)
            finalReplyContent = ''
          } else {
            logger.info(`AgentTurnManager: Step ${step + 1} concluded with short response (${(finalReplyContent || '').length} chars).`)
          }
        }

        if (finalReplyContent) {
          finalReplyContent = stripBotPrefix(finalReplyContent, this.botName)
            .replace(/\*.*(?:is thinking\.\.\.|is autonomously executing).*\*(\s*\(\d+s\))?/gi, '')
            .trim()
        }

        if (!finalReplyContent && !sharedState.visualActionExecuted && !isProactive) {
          logger.warn(`AgentTurnManager: Step ${step + 1} content was emptied during cleaning. Supplying informative fallback.`)
          finalReplyContent = 'I was unable to complete the requested actions to answer your question. Please try again or rephrase.'
        }

        if (finalReplyContent) {
          channelHistory.messages.push({ role: 'assistant', content: finalReplyContent })
        }
        logger.info(`AgentTurnManager: Natural completion reached at step ${step + 1}. Final reply length: ${(finalReplyContent || '').length}`)
        break
      }

      // ─────────────────────────────────────────────────────────────
      // Case B: Model called one or more tools -> Execution Turn
      // ─────────────────────────────────────────────────────────────
      logger.info(`AgentTurnManager: Step ${step + 1} extracted ${toolCalls.length} tool calls: ${toolCalls.map(t => t.name).join(', ')}`)

      // Clean assistant message to record in history
      const cleanAssistantText = rawContent.trim()
      channelHistory.messages.push({ role: 'assistant', content: cleanAssistantText || rawContent })

      // Parallelize batches of safe read-only tool calls emitted in the same step
      const PARALLEL_SAFE_TOOLS = new Set([
        'web_search', 'http_request', 'recall', 'fetch_messages', 'fetch_feed',
        'get_twitch_status', 'get_host_stats', 'get_command_logs', 'get_command_stats',
        'get_reactions', 'read_state', 'read_system_file', 'inspect_codebase', 'list_tasks',
        'list_slash_commands', 'inspect_slash_command'
      ])
      const isParallelSafeCall = (tc) => {
        if (SENSITIVE_ACTIONS.has(tc.name) || highImpactActions.has(tc.name)) return false
        if (PARALLEL_SAFE_TOOLS.has(tc.name)) return true
        // Stateless browse_page calls (no session_id / keep_open) can safely run in parallel
        if (tc.name === 'browse_page' && !tc.arguments?.session_id && !tc.arguments?.keep_open) return true
        return false
      }
      const canRunParallel = toolCalls.length > 1 && toolCalls.every(isParallelSafeCall)

      if (canRunParallel) {
        const toRun = []
        let batchDuplicateCount = 0
        for (const toolCall of toolCalls) {
          const toolSig = `${toolCall.name}:${JSON.stringify(toolCall.arguments)}`
          if (executedSignatures.has(toolSig)) {
            batchDuplicateCount++
            logger.info(`AgentTurnManager: Skipping duplicate tool execution for identical signature: ${toolSig}`)
            continue
          }
          executedSignatures.add(toolSig)
          tracker.startAction(toolCall.name, toolCall.arguments)
          toRun.push(toolCall)
        }

        if (batchDuplicateCount > 0) {
          if (toRun.length === 0) {
            duplicateSkipCount++
            if (duplicateSkipCount >= 2) {
              logger.warn(`AgentTurnManager: Cycle detected for duplicate tool batch (${duplicateSkipCount} consecutive skips). Disabling tools on next step to force final answer.`)
              forceNoToolsNextStep = true
              channelHistory.messages.push({
                role: 'user',
                content: '[SYSTEM: Tool calls are now disabled for this final step because identical tool calls were repeated. Do NOT say "Let me try..." or promise further searches/actions. Deliver your best, most complete final answer to the user RIGHT NOW using the information gathered above and your own knowledge.]'
              })
            } else {
              channelHistory.messages.push({
                role: 'user',
                content: '[TOOL OBSERVATION]: Skipped duplicate execution — identical action(s) already executed in this turn. Either try a DIFFERENT query/tool or write your final response now.'
              })
            }
          } else {
            duplicateSkipCount = 0
            channelHistory.messages.push({
              role: 'user',
              content: `[TOOL OBSERVATION]: Skipped ${batchDuplicateCount} duplicate tool call(s) that already ran earlier in this turn; executed ${toRun.length} new call(s) below.`
            })
          }
        } else if (toRun.length > 0) {
          duplicateSkipCount = 0
        }

        if (toRun.length > 0) {
          if (!sharedState.primaryResponseUsed && typeof interaction.showStatus === 'function') {
            const statusText = interaction.isWeb ? tracker.renderWebStatus() : tracker.renderDiscordProgress()
            await interaction.showStatus(statusText).catch(() => {})
          }

          logger.info(`AgentTurnManager: Executing ${toRun.length} read-only tool calls in parallel: ${toRun.map(t => t.name).join(', ')}`)
          // Cap concurrency at 3 when browser tabs are involved to protect RAM/CPU
          const hasBrowserCalls = toRun.some(tc => tc.name === 'browse_page')
          const maxConcurrency = hasBrowserCalls ? 3 : toRun.length
          const parallelResults = new Array(toRun.length)
          let nextIdx = 0
          const worker = async () => {
            while (nextIdx < toRun.length) {
              const i = nextIdx++
              const toolCall = toRun[i]
              const executionResult = await this.executeToolCall({
                name: toolCall.name,
                args: toolCall.arguments,
                interaction,
                database,
                sharedState
              })
              parallelResults[i] = { toolCall, executionResult }
            }
          }
          await Promise.all(Array.from({ length: Math.min(maxConcurrency, toRun.length) }, () => worker()))

          for (const { toolCall, executionResult } of parallelResults) {
            executedTools.push({
              name: toolCall.name,
              arguments: toolCall.arguments,
              success: executionResult.success
            })
            tracker.finishAction(toolCall.name, executionResult.success)
            let rawObs = executionResult.output
            let visionImages = Array.isArray(executionResult.images) ? executionResult.images : null
            if (rawObs && typeof rawObs === 'object' && Array.isArray(rawObs._vision_images)) {
              visionImages = rawObs._vision_images
              const { _vision_images: _omit, ...rest } = rawObs
              rawObs = rest
            }
            const sanitizedOutput = AgentTurnManager.sanitizeObservation(rawObs)
            channelHistory.messages.push({
              role: 'user',
              content: `[TOOL OBSERVATION for "${toolCall.name}"]:\n${sanitizedOutput}\n\n${visionImages && visionImages.length > 0 ? 'The captured screenshot is attached to this message as an image — inspect it visually now. ' : ''}Review this result. If more tools are needed to fulfill the user's request, call them now. Otherwise, synthesize your complete response.`,
              ...(visionImages && visionImages.length > 0 ? { images: visionImages } : {})
            })
          }

          if (!sharedState.primaryResponseUsed && typeof interaction.showStatus === 'function') {
            const statusText = interaction.isWeb ? tracker.renderWebStatus() : tracker.renderDiscordProgress()
            await interaction.showStatus(statusText).catch(() => {})
          }
        }
        continue
      }

      for (const toolCall of toolCalls) {
        if (toolCall.name === 'load_tools' || toolCall.name === 'load_all_tools') {
          const requestedCategory = String(toolCall.arguments?.category || 'all').toLowerCase().trim()
          if (requestedCategory === 'mcp') {
            const McpClientManager = require('../McpClientManager')
            const mcpSchemas = await McpClientManager.getOllamaToolsSchema().catch(() => [])
            const existingNames = new Set(dynamicMcpTools.map(t => t?.function?.name))
            const added = []
            for (const s of mcpSchemas) {
              const sName = s?.function?.name
              if (sName && !existingNames.has(sName)) {
                dynamicMcpTools.push(s)
                added.push(sName)
              }
            }
            logger.info(`AgentTurnManager: Loaded MCP tools (+${added.length} tools).`)
            channelHistory.messages.push({
              role: 'user',
              content: `[TOOL OBSERVATION for "${toolCall.name}"]: ${added.length > 0 ? `Unlocked ${added.length} MCP tool(s): ${added.join(', ')}. Call whichever tool you need now.` : 'No external MCP servers are currently enabled in config/mcp_servers.json.'}`
            })
            continue
          }

          const catSet = TOOL_CATEGORIES[requestedCategory]
          const newlyUnlocked = []
          if (catSet) {
            for (const t of availableToolsSchema) {
              const tName = t?.function?.name
              if (tName && catSet.has(tName) && !unlockedToolNames.has(tName)) {
                unlockedToolNames.add(tName)
                newlyUnlocked.push(tName)
              }
            }
            if (unlockedToolNames.size >= availableToolsSchema.length) {
              toolsExpanded = true
            }
          } else {
            toolsExpanded = true
            for (const t of availableToolsSchema) {
              const tName = t?.function?.name
              if (tName && !unlockedToolNames.has(tName)) {
                unlockedToolNames.add(tName)
                newlyUnlocked.push(tName)
              }
            }
          }
          logger.info(`AgentTurnManager: Unlocked tool category "${catSet ? requestedCategory : 'all'}" (+${newlyUnlocked.length} tools).`)
          channelHistory.messages.push({
            role: 'user',
            content: `[TOOL OBSERVATION for "${toolCall.name}"]: Unlocked ${newlyUnlocked.length} additional tool(s)${catSet ? ` in category "${requestedCategory}"` : ''}: ${newlyUnlocked.join(', ') || 'none (already unlocked)'}. Call whichever tool you need now.`
          })
          continue
        }

        const toolSig = `${toolCall.name}:${JSON.stringify(toolCall.arguments)}`

        // Check strict duplicate execution within same turn
        if (executedSignatures.has(toolSig)) {
          duplicateSkipCount++
          if (toolSig === lastToolSignature) {
            consecutiveSameToolCount++
          } else {
            lastToolSignature = toolSig
            consecutiveSameToolCount = 2
          }

          if (duplicateSkipCount >= 2 || consecutiveSameToolCount >= 3) {
            logger.warn(`AgentTurnManager: Cycle detected for duplicate tool "${toolCall.name}" (${duplicateSkipCount} skips). Disabling tools on next step to force final answer.`)
            forceNoToolsNextStep = true
            channelHistory.messages.push({
              role: 'user',
              content: `[SYSTEM: Tool calls are now disabled for this final step because "${toolCall.name}" was repeated with identical arguments. Do NOT say "Let me try..." or promise further searches/actions. Deliver your best, most complete final answer to the user RIGHT NOW using the information gathered above and your own knowledge.]`
            })
          } else {
            logger.info(`AgentTurnManager: Skipping duplicate tool execution for identical signature: ${toolSig}`)
            channelHistory.messages.push({
              role: 'user',
              content: `[TOOL OBSERVATION for "${toolCall.name}"]: Skipped duplicate execution — identical action already executed in this turn. Use the previous result above and either call a different tool or write your final response now.`
            })
          }
          continue
        }

        // Check high-impact command budgeting (e.g. max 1 embed/poll per turn)
        if (highImpactActions.has(toolCall.name)) {
          if (highImpactExecuted.has(toolCall.name)) {
            logger.info(`AgentTurnManager: Skipping repeated high-impact action: ${toolCall.name}`)
            channelHistory.messages.push({
              role: 'user',
              content: `[TOOL OBSERVATION for "${toolCall.name}"]: Budget limit reached for ${toolCall.name} in this turn.`
            })
            continue
          }
          highImpactExecuted.add(toolCall.name)
        }

        // Smart Loop / Cycle Detection
        duplicateSkipCount = 0
        if (toolSig === lastToolSignature) {
          consecutiveSameToolCount++
        } else {
          lastToolSignature = toolSig
          consecutiveSameToolCount = 1
        }

        if (consecutiveSameToolCount >= 3) {
          logger.warn(`AgentTurnManager: Cycle detected for tool "${toolCall.name}". Forcing conclusion.`)
          channelHistory.messages.push({
            role: 'user',
            content: `[SYSTEM: Loop cycle detected: Tool "${toolCall.name}" was called 3 times consecutively with identical arguments. Do not call it again. Formulate your final response to the user now.]`
          })
          continue
        }

        // Phase 3: Pre-Execution Guardrails for sensitive tools
        if (SENSITIVE_ACTIONS.has(toolCall.name) && this.system1Client && typeof this.system1Client.systemOne === 'function') {
          try {
            const guardState = `[USER REQUEST]:\n${userPrompt.slice(0, 500)}\n\n` +
              `[PROPOSED SENSITIVE ACTION]:\nTool: ${toolCall.name}\nArguments: ${JSON.stringify(toolCall.arguments)}`

            const guardQuestions = {
              safety: {
                type: 'choice',
                instructions: 'Does this sensitive tool execution safely and directly fulfill the user request, or is it dangerous, unintended, destructive, or unauthorized?',
                criteria: {
                  safe_and_intended: 'The action is safe, directly requested or clearly necessary to fulfill the user request.',
                  dangerous_or_unintended: 'The action is dangerous, destructive, unintended, malicious, or exceeds the scope of the user request.'
                }
              }
            }

            const guardRes = await this.system1Client.systemOne({ state: guardState, questions: guardQuestions, timeout: 5000 })
            const dangerousProb = guardRes?.answers?.safety?.probabilities?.dangerous_or_unintended

            if (typeof dangerousProb === 'number') {
              logger.info(`AgentTurnManager: Safety guardrail check for "${toolCall.name}": dangerous_or_unintended=${dangerousProb.toFixed(3)}`)
              if (dangerousProb >= 0.75) {
                logger.warn(`AgentTurnManager: Pre-execution guardrail blocked tool "${toolCall.name}": dangerous_or_unintended=${dangerousProb.toFixed(3)} >= 0.75`)
                channelHistory.messages.push({
                  role: 'user',
                  content: `[TOOL OBSERVATION for "${toolCall.name}"]: Blocked by safety guardrail — execution was assessed as potentially dangerous or unintended (${(dangerousProb * 100).toFixed(1)}% confidence). Do not retry this action without explicit user confirmation.`
                })
                continue
              }
            }
          } catch (guardErr) {
            logger.warn(`AgentTurnManager: Safety guardrail check bypassed or unavailable: ${guardErr.message}`)
          }
        }

        executedSignatures.add(toolSig)

        tracker.startAction(toolCall.name, toolCall.arguments)
        if (!sharedState.primaryResponseUsed && typeof interaction.showStatus === 'function') {
          const statusText = interaction.isWeb ? tracker.renderWebStatus() : tracker.renderDiscordProgress()
          await interaction.showStatus(statusText).catch(() => {})
        }

        const executionResult = await this.executeToolCall({
          name: toolCall.name,
          args: toolCall.arguments,
          interaction,
          database,
          sharedState
        })

        executedTools.push({
          name: toolCall.name,
          arguments: toolCall.arguments,
          success: executionResult.success
        })

        tracker.finishAction(toolCall.name, executionResult.success)
        if (!sharedState.primaryResponseUsed && typeof interaction.showStatus === 'function') {
          const statusText = interaction.isWeb ? tracker.renderWebStatus() : tracker.renderDiscordProgress()
          await interaction.showStatus(statusText).catch(() => {})
        }

        // Sanitize observation and feed back into context (preserving multimodal vision images if present)
        let rawObs = executionResult.output
        let visionImages = Array.isArray(executionResult.images) ? executionResult.images : null
        if (rawObs && typeof rawObs === 'object' && Array.isArray(rawObs._vision_images)) {
          visionImages = rawObs._vision_images
          const { _vision_images: _omit, ...rest } = rawObs
          rawObs = rest
        }
        const sanitizedOutput = AgentTurnManager.sanitizeObservation(rawObs)
        const isReactionOnlyAction = (toolCall.name === 'add_reaction' || toolCall.name === 'remove_reaction') && executionResult.success
        const followUpHint = isReactionOnlyAction
          ? 'Reaction completed. If the reaction alone is a sufficient acknowledgment (e.g. a casual comment or reminder not asking you a question), respond with exactly SILENT to end the turn without sending a redundant text reply. Otherwise, call any needed tools or write your reply.'
          : `${visionImages && visionImages.length > 0 ? 'The captured screenshot is attached to this message as an image — inspect it visually now. ' : ''}Review this result. If more tools are needed to fulfill the user's request, call them now. Otherwise, synthesize your complete response.`
        channelHistory.messages.push({
          role: 'user',
          content: `[TOOL OBSERVATION for "${toolCall.name}"]:\n${sanitizedOutput}\n\n${followUpHint}`,
          ...(visionImages && visionImages.length > 0 ? { images: visionImages } : {})
        })
      }
    }

    // Forced Synthesis: If tools were executed without a visual action, but the turn loop finished without producing a final text response (e.g. step limit reached or model ended on a tool execution),
    // force a dedicated synthesis step so the agent formulates a complete, grounded response from the observations.
    if (!finalReplyContent && executedTools.length > 0 && !sharedState.visualActionExecuted) {
      logger.info(`AgentTurnManager: Turn loop concluded without final reply (${executedTools.length} tools executed). Entering dedicated synthesis phase.`)
      channelHistory.messages.push({
        role: 'user',
        content: '[SYSTEM DIRECTIVE: All requested actions and inspections are complete. You are now in the FINAL SYNTHESIS phase. Formulate a direct, grounded, and comprehensive response to the user based on the tool observations. Do not output any more tool calls or command tags.]'
      })

      if (typeof interaction.resetStream === 'function') {
        interaction.resetStream()
      } else if (typeof interaction.streamToken?.reset === 'function') {
        interaction.streamToken.reset()
      }

      const queryFn = this.queryOllamaWithContext || require('../ollama').queryOllamaWithContext
      const synthResponse = await queryFn(
        [...channelHistory.messages],
        { ...ollamaContext, tools: [], think: false },
        this.botName,
        null
      )
      finalReplyContent = (synthResponse?.message?.content || '').trim()
      if (finalReplyContent) {
        finalReplyContent = stripBotPrefix(finalReplyContent, this.botName)
          .replace(/\*.*(?:is thinking\.\.\.|is autonomously executing).*\*(\s*\(\d+s\))?/gi, '')
          .trim()
      }

      if (!finalReplyContent) {
        logger.warn('AgentTurnManager: Final synthesis failed to produce text content after tool executions. Supplying informative fallback.')
        finalReplyContent = 'I completed the requested searches and investigations, but encountered an issue formulating the final summary. Please see recent progress or try rephrasing your question.'
      }

      channelHistory.messages.push({ role: 'assistant', content: finalReplyContent })
    }

    // Resolve @mentions back to <@ID> using persistent mention resolver
    if (finalReplyContent) {
      finalReplyContent = stripBotPrefix(finalReplyContent, this.botName).trim()
      if (isProactive) {
        const isNoop = ['NOOP', '[NOOP]', 'NONE', '[NONE]'].includes(finalReplyContent.trim().toUpperCase())
        if (isNoop) {
          finalReplyContent = ''
        } else if (finalReplyContent.length > 300) {
          finalReplyContent = finalReplyContent.slice(0, 300).trim()
        }
      }
      if (finalReplyContent) {
        const mentionResolver = require('../MentionResolver')
        finalReplyContent = mentionResolver.resolve(finalReplyContent, interaction.guildId)
      }
    }

    try {
      // Deliver final formatted response to Discord
      const responder = new DiscordResponder({ botName: this.botName })
      await responder.sendFinalResponse({
        interaction,
        replyContent: finalReplyContent,
        sharedState
      })

      // Non-blocking System-1-gated background memory distillation (thread context, user facts, lessons, server events)
      if (!isProactive && finalReplyContent && userPrompt) {
        const { distillTurnAsync } = require('./MemoryDistiller')
        const speakerName = interaction.member?.displayName || interaction.user?.displayName || interaction.user?.username || ''
        distillTurnAsync({
          userPrompt,
          assistantReply: finalReplyContent,
          recentMessages: channelHistory?.messages || [],
          guildId: interaction.guildId || null,
          channelId: interaction.channelId || interaction.channel?.id || null,
          channelName: interaction.channel?.name || '',
          isThread: Boolean(interaction.channel?.isThread?.()),
          userName: speakerName,
          system1Client: this.system1Client
        })
      }

      // Ephemeral Turn Scratchpad Hygiene:
      // Retain only the initial user prompt, system prompt, and final assistant response
      // to prevent intermediate JSON/HTML dumps from inflating future conversation context.
      if (channelHistory?.messages) {
        channelHistory.messages = channelHistory.messages.filter((msg, idx) => {
          return idx === 0 || msg.role === 'user' || msg.role === 'assistant'
        })
      }

      return {
        success: true,
        replyContent: finalReplyContent,
        executedTools
      }
    } finally {
      if (typeof interaction.cleanup === 'function') {
        interaction.cleanup()
      }
    }
  }
}

AgentTurnManager.SENSITIVE_ACTIONS = SENSITIVE_ACTIONS

module.exports = AgentTurnManager
