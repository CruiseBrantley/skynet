const logger = require('../../logger')
const bgRegistry = require('../backgroundTaskRegistry')

const MAX_CONCURRENT_BG_TASKS = 3
const activeTasks = new Map() // taskId -> { label, startedAt }

function chunkText (text, maxLen = 1900) {
  const chunks = []
  let remaining = String(text || '').trim()
  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf('\n', maxLen)
    if (cut < maxLen * 0.5) cut = maxLen
    chunks.push(remaining.slice(0, cut).trim())
    remaining = remaining.slice(cut).trim()
  }
  if (remaining) chunks.push(remaining)
  return chunks
}

module.exports = {
  name: 'run_background_task',
  description: 'Launches a heavy multi-step research, web-browsing, or analysis task asynchronously in the background so the current conversation does not block. Returns immediately with a task_id and delivers the completed report back to the user in Discord or Web Chat when finished.',
  schema: {
    prompt: {
      type: 'string',
      description: 'Complete self-contained instructions for the background research/analysis task (include all URLs, locations, or criteria needed).'
    },
    label: {
      type: 'string',
      description: 'Short human-readable title for the background task (e.g. "Compare 5 Fayetteville Wendy\'s menus").'
    },
    max_steps: {
      type: 'number',
      description: 'Optional max tool steps for the background worker (default: 12, max: 20).'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const prompt = String(params.prompt || '').trim()
    if (!prompt) {
      return { success: false, error: 'Parameter "prompt" is required for run_background_task.' }
    }

    if (context?.isBackgroundTask || context?.interaction?.isBackgroundTask) {
      return { success: false, error: 'Nested background tasks are not allowed.' }
    }

    if (activeTasks.size >= MAX_CONCURRENT_BG_TASKS) {
      return {
        success: false,
        error: `Maximum concurrent background tasks (${MAX_CONCURRENT_BG_TASKS}) already running. Wait for one to finish first.`
      }
    }

    const label = String(params.label || prompt.slice(0, 60)).trim()
    const maxSteps = Math.min(20, Math.max(3, parseInt(params.max_steps, 10) || 12))
    const taskId = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`

    activeTasks.set(taskId, { label, startedAt: Date.now() })
    bgRegistry.registerTask({ id: taskId, type: 'background', label, progress: 'Running autonomous turn...' })
    logger.info(`run_background_task: Spawning [${taskId}] "${label}" (maxSteps=${maxSteps})`)

    const isOwner = Boolean(context?.isOwner || context?.interaction?.isOwner || context?.userId === process.env.OWNER_ID)
    const userId = context?.userId || context?.interaction?.user?.id || 'user'
    const userName = context?.interaction?.user?.username || 'User'
    const profileId = context?.interaction?.profileId || null
    const guildId = context?.guildId || context?.interaction?.guildId || null

    // Fire-and-forget background worker
    setImmediate(async () => {
      try {
        const AgentTurnManager = require('../chat/AgentTurnManager')
        const NormalizedInteraction = require('../../interfaces/NormalizedInteraction')
        const { getBasePrompt } = require('../systemPrompt')
        const ollama = require('../ollama')
        const botName = process.env.BOT_NAME || 'Skynet'

        const bgInteraction = new NormalizedInteraction({
          clientId: profileId ? 'web' : 'discord',
          user: { id: userId, username: userName },
          channel: channel || { id: context?.channelId || 'bg', name: 'background' },
          guildId,
          profileId
        })
        bgInteraction.isOwner = isOwner
        bgInteraction.isDM = !guildId
        bgInteraction.isBackgroundTask = true

        const turnManager = new AgentTurnManager({
          botName,
          queryOllamaWithContext: ollama.queryOllamaWithContext
        })

        const channelHistory = {
          messages: [
            { role: 'system', content: getBasePrompt({ isOwner, isDM: !guildId, guildId, userId }) },
            { role: 'user', content: `[BACKGROUND RESEARCH TASK — "${label}"]:\n${prompt}\n\nComplete this thoroughly using your tools, then write a clear, concise final report.` }
          ]
        }

        const result = await turnManager.executeTurn({
          interaction: bgInteraction,
          database: null,
          channelHistory,
          ollamaContext: { userId, isOwner, guildId },
          maxSteps
        })

        const reportBody = (result?.replyContent || 'Background task completed with no output.').trim()
        const finalMessage = `✅ **Background Task Complete — ${label}**\n\n${reportBody}`

        if (channel && typeof channel.send === 'function') {
          for (const chunk of chunkText(finalMessage)) {
            await channel.send(chunk).catch(() => {})
          }
        } else if (profileId) {
          const conversationStore = require('../../core/conversationStore')
          conversationStore.appendMessage(profileId, {
            role: 'assistant',
            content: finalMessage,
            author: botName,
            source: 'local',
            timestamp: Date.now()
          })
        }

        logger.info(`run_background_task: Completed [${taskId}] "${label}"`)
        bgRegistry.completeTask(taskId, { status: 'done', summary: reportBody.slice(0, 100) })
      } catch (err) {
        logger.error(`run_background_task: Failed [${taskId}] "${label}": ${err.message}`)
        bgRegistry.completeTask(taskId, { status: 'failed', summary: err.message })
        const errMsg = `⚠️ **Background Task Failed — ${label}**\n${err.message}`
        if (channel && typeof channel.send === 'function') {
          await channel.send(errMsg).catch(() => {})
        } else if (profileId) {
          try {
            const conversationStore = require('../../core/conversationStore')
            conversationStore.appendMessage(profileId, {
              role: 'assistant',
              content: errMsg,
              author: process.env.BOT_NAME || 'Skynet',
              source: 'local',
              timestamp: Date.now()
            })
          } catch (_) {}
        }
      } finally {
        activeTasks.delete(taskId)
      }
    })

    return {
      success: true,
      task_id: taskId,
      label,
      status: 'started',
      message: `Background task "${label}" started (${taskId}). Let the user know you're working on it in the background and will post the results once ready.`
    }
  },
  _activeTasks: activeTasks
}
