const logger = require('../../logger')
const bgRegistry = require('../backgroundTaskRegistry')
const { extractUrls } = require('../chat/urlVerifier')

const MAX_SUBAGENTS = 4
const DEFAULT_MAX_STEPS = 6
const MAX_SUBAGENT_STEPS = 10

module.exports = {
  name: 'spawn_subagents',
  description: 'Runs 2 to 4 specialized sub-agent workers in parallel to research independent angles, compare multiple products/options, or inspect multiple targets concurrently, then returns each worker\'s findings and verified URLs.',
  schema: {
    tasks: {
      type: 'array',
      description: 'Array of 2-4 sub-agent task objects: [{ "role": "Short title", "prompt": "Clear self-contained research/inspection instructions", "max_steps": 6 }].'
    },
    label: {
      type: 'string',
      description: 'Optional short summary label for the parallel batch (shown in live bot status).'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    if (context?.isSubagent || context?.interaction?.isSubagent) {
      return { success: false, error: 'Nested sub-agents are not allowed.' }
    }

    const rawTasks = Array.isArray(params.tasks) ? params.tasks : []
    const validTasks = rawTasks
      .filter(t => t && typeof t.prompt === 'string' && t.prompt.trim().length > 0)
      .slice(0, MAX_SUBAGENTS)

    if (validTasks.length === 0) {
      return { success: false, error: 'Parameter "tasks" must be a non-empty array of { role, prompt } objects.' }
    }

    const batchId = `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`
    const batchLabel = String(params.label || `Parallel sub-agents (${validTasks.length})`).slice(0, 80)
    bgRegistry.registerTask({
      id: batchId,
      type: 'subagents',
      label: batchLabel,
      progress: `Running ${validTasks.length} worker(s) in parallel...`
    })

    const AgentTurnManager = require('../chat/AgentTurnManager')
    const NormalizedInteraction = require('../../interfaces/NormalizedInteraction')
    const { getBasePrompt } = require('../systemPrompt')
    const ollama = require('../ollama')

    const isOwner = Boolean(context?.isOwner || context?.interaction?.isOwner || context?.userId === process.env.OWNER_ID)
    const userId = context?.userId || context?.interaction?.user?.id || 'subagent'
    const guildId = context?.guildId || context?.interaction?.guildId || null
    const botName = process.env.BOT_NAME || 'Skynet'

    const startTime = Date.now()
    let completedCount = 0

    const runOne = async (task, idx) => {
      const role = String(task.role || `Worker ${idx + 1}`).trim().slice(0, 60)
      const maxSteps = Math.min(MAX_SUBAGENT_STEPS, Math.max(2, parseInt(task.max_steps, 10) || DEFAULT_MAX_STEPS))
      const t0 = Date.now()

      try {
        const subInteraction = new NormalizedInteraction({
          clientId: 'subagent',
          user: { id: userId, username: role },
          channel: { id: `sub_${batchId}_${idx}`, name: role },
          client: bot,
          isOwner,
          isDM: !guildId
        })
        subInteraction.isOwner = isOwner
        subInteraction.isDM = !guildId
        subInteraction.isSubagent = true

        const turnManager = new AgentTurnManager({
          botName,
          queryOllamaWithContext: ollama.queryOllamaWithContext
        })

        const channelHistory = {
          messages: [
            {
              role: 'system',
              content: getBasePrompt({ isOwner, isDM: !guildId, guildId, userId }) +
                '\n\n[SUB-AGENT MODE]: You are a focused parallel research worker. Use tools to gather concrete facts, prices, and VERBATIM URLs for your assigned slice. Be concise, factual, and include exact source URLs from your tool outputs.'
            },
            {
              role: 'user',
              content: `[ASSIGNED ROLE: ${role}]\n${task.prompt.trim()}`
            }
          ]
        }

        const turnRes = await turnManager.executeTurn({
          interaction: subInteraction,
          database: null,
          channelHistory,
          ollamaContext: { userId, isOwner, guildId },
          maxSteps
        })

        completedCount++
        bgRegistry.updateTaskProgress(batchId, `${completedCount}/${validTasks.length} workers finished`)

        const summary = (turnRes?.replyContent || '').trim().slice(0, 2200)
        const urlsFound = extractUrls(summary)
        return {
          role,
          success: Boolean(turnRes?.success),
          summary,
          urls_found: urlsFound,
          tools_used: (turnRes?.executedTools || []).map(t => t.name),
          duration_ms: Date.now() - t0
        }
      } catch (err) {
        completedCount++
        bgRegistry.updateTaskProgress(batchId, `${completedCount}/${validTasks.length} workers finished`)
        logger.warn(`spawn_subagents: Worker "${role}" failed: ${err.message}`)
        return {
          role,
          success: false,
          error: err.message,
          urls_found: [],
          tools_used: [],
          duration_ms: Date.now() - t0
        }
      }
    }

    try {
      const results = await Promise.all(validTasks.map((t, idx) => runOne(t, idx)))
      const succeeded = results.filter(r => r.success).length
      const allUrls = [...new Set(results.flatMap(r => r.urls_found || []))]

      bgRegistry.completeTask(batchId, {
        status: succeeded > 0 ? 'done' : 'failed',
        summary: `${succeeded}/${results.length} workers completed`
      })

      logger.info(`spawn_subagents: Completed [${batchId}] (${succeeded}/${results.length} succeeded, ${Date.now() - startTime}ms)`)
      return {
        success: succeeded > 0,
        batch_id: batchId,
        total: results.length,
        succeeded,
        verified_urls: allUrls,
        results,
        duration_ms: Date.now() - startTime
      }
    } catch (err) {
      bgRegistry.completeTask(batchId, { status: 'failed', summary: err.message })
      return { success: false, error: err.message }
    }
  }
}
