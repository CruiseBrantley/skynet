const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ComponentType
} = require('discord.js')
const logger = require('../../logger')

const DEFAULT_TIMEOUT_SECONDS = 60
const MIN_TIMEOUT_SECONDS = 15
const MAX_TIMEOUT_SECONDS = 120
const MAX_BUTTON_OPTIONS = 5

// Tracks channels/users currently awaiting a mid-turn ask_user reply so DiscordAdapter
// does not double-process the user's chat reply as a brand-new conversation turn.
const activePrompts = new Map()
const consumedMessageIds = new Set()

function registerActivePrompt (channelId, requesterId) {
  if (!channelId) return () => {}
  const key = requesterId || '*'
  let waiters = activePrompts.get(channelId)
  if (!waiters) {
    waiters = new Map()
    activePrompts.set(channelId, waiters)
  }
  waiters.set(key, (waiters.get(key) || 0) + 1)

  let released = false
  return () => {
    if (released) return
    released = true
    const current = activePrompts.get(channelId)
    if (!current) return
    const nextCount = (current.get(key) || 1) - 1
    if (nextCount <= 0) {
      current.delete(key)
    } else {
      current.set(key, nextCount)
    }
    if (current.size === 0) {
      activePrompts.delete(channelId)
    }
  }
}

function markMessageConsumed (messageId) {
  if (!messageId) return
  consumedMessageIds.add(messageId)
  if (consumedMessageIds.size > 100) {
    const first = consumedMessageIds.values().next().value
    consumedMessageIds.delete(first)
  }
}

function isAwaitingReply (channelId, userId, messageId) {
  if (messageId && consumedMessageIds.has(messageId)) return true
  if (!channelId) return false
  const waiters = activePrompts.get(channelId)
  if (!waiters || waiters.size === 0) return false
  if (waiters.has('*')) return true
  return Boolean(userId && waiters.has(userId))
}

function buildButtonRow (options, nonce, { disabled = false, selectedIndex = -1, primaryIndex = 0 } = {}) {
  if (!Array.isArray(options) || options.length === 0) return null
  const row = new ActionRowBuilder()
  options.slice(0, MAX_BUTTON_OPTIONS).forEach((label, idx) => {
    const cleanLabel = String(label || `Option ${idx + 1}`).trim().slice(0, 80)
    const style = selectedIndex === idx
      ? ButtonStyle.Success
      : (idx === primaryIndex && !disabled ? ButtonStyle.Primary : ButtonStyle.Secondary)
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`ask_user_${nonce}_${idx}`)
        .setLabel(cleanLabel)
        .setStyle(style)
        .setDisabled(disabled)
    )
  })
  return row
}

module.exports = {
  name: 'ask_user',
  description: 'Pauses mid-turn to ask the user a clarifying question in Discord with clickable option buttons (and free-text reply support), waits for their answer, and returns it so you can finish the task without guessing.',
  schema: {
    question: {
      type: 'string',
      description: 'The clear, concise question to ask the user.'
    },
    options: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional list of up to 5 concise button choices (e.g. ["6:30 PM CST", "7:30 PM CST", "8:00 PM CST"]). Omit for an open-ended text reply.'
    },
    default_option: {
      type: 'string',
      description: 'Optional viable default to proceed with automatically if the user does not respond before timeout (usually matching one of the options). Omit for destructive or irreversible confirmations so timeout safely cancels.'
    },
    timeout_seconds: {
      type: 'number',
      description: 'Optional seconds to wait for a response (default: 60, range: 15-120).'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const question = String(params.question || '').trim()
    if (!question) {
      return { success: false, error: 'Parameter "question" is required for ask_user.' }
    }

    const rawOptions = Array.isArray(params.options)
      ? params.options.map(o => String(o || '').trim()).filter(Boolean).slice(0, MAX_BUTTON_OPTIONS)
      : []

    const defaultOption = String(params.default_option || '').trim()
    const defaultIndex = defaultOption
      ? rawOptions.findIndex(o => o.toLowerCase() === defaultOption.toLowerCase())
      : -1
    const primaryIndex = defaultIndex >= 0 ? defaultIndex : 0

    const timeoutSec = Math.min(
      MAX_TIMEOUT_SECONDS,
      Math.max(MIN_TIMEOUT_SECONDS, parseInt(params.timeout_seconds, 10) || DEFAULT_TIMEOUT_SECONDS)
    )
    const timeoutMs = timeoutSec * 1000
    const nonce = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`

    // Web UI interactive prompt bridge (when invoked from streaming Web Chat)
    if (context?.interaction && typeof context.interaction.askWebPrompt === 'function') {
      logger.info(`ask_user: Sending interactive prompt "${question.slice(0, 60)}" to Web UI`)
      return await context.interaction.askWebPrompt({
        id: nonce,
        question,
        options: rawOptions,
        defaultOption,
        defaultIndex,
        timeoutSeconds: timeoutSec
      })
    }

    if (!channel || typeof channel.send !== 'function') {
      return { success: false, error: 'ask_user requires an interactive Discord or Web channel.' }
    }

    const requesterId = context.userId || context.user?.id || context.interaction?.user?.id || null

    const actionHint = rawOptions.length > 0 ? 'Click a button or reply in chat' : 'Reply in chat with your answer'
    const timeoutHint = defaultOption
      ? `defaults to "${defaultOption.slice(0, 40)}" in ${timeoutSec}s`
      : `expires in ${timeoutSec}s`

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('❓ Quick Clarification')
      .setDescription(question.slice(0, 2000))
      .setFooter({ text: `${actionHint} • ${timeoutHint}` })

    const buttonRow = buildButtonRow(rawOptions, nonce, { primaryIndex })
    const components = buttonRow ? [buttonRow] : []

    let promptMsg
    try {
      promptMsg = await channel.send({ embeds: [embed], components })
    } catch (sendErr) {
      logger.error(`ask_user: Failed to send prompt message: ${sendErr.message}`)
      return { success: false, error: `Failed to post clarification prompt: ${sendErr.message}` }
    }

    return new Promise((resolve) => {
      let settled = false
      let btnCollector = null
      let msgCollector = null
      const releaseActivePrompt = registerActivePrompt(channel.id, requesterId)

      const finish = async (result, { selectedIndex = -1, statusText = '' } = {}) => {
        if (settled) return
        settled = true
        releaseActivePrompt()

        try { if (btnCollector && !btnCollector.ended) btnCollector.stop('answered') } catch (_) {}
        try { if (msgCollector && !msgCollector.ended) msgCollector.stop('answered') } catch (_) {}

        try {
          const embedColor = result.answered
            ? 0x57f287
            : (result.defaultUsed ? 0xfee75c : 0x99aab5)
          const updatedEmbed = EmbedBuilder.from(embed)
            .setColor(embedColor)
            .setFooter({ text: statusText || (result.answered ? `✓ Answered: ${String(result.answer).slice(0, 120)}` : '⏱ Timed out waiting for response') })
          const disabledRow = buildButtonRow(rawOptions, nonce, { disabled: true, selectedIndex, primaryIndex })
          await promptMsg.edit({
            embeds: [updatedEmbed],
            components: disabledRow ? [disabledRow] : []
          }).catch(() => {})
        } catch (_) {}

        resolve(result)
      }

      const handleTimeout = async () => {
        if (defaultOption) {
          logger.info(`ask_user: Timed out after ${timeoutSec}s; applying default "${defaultOption}"`)
          await finish(
            {
              success: true,
              answered: false,
              timedOut: true,
              defaultUsed: true,
              answer: defaultOption,
              via: 'default',
              selectedIndex: defaultIndex,
              message: `User did not respond within ${timeoutSec}s. Proceed automatically using the default option: "${defaultOption}". Mention briefly in your reply that you used the default.`
            },
            {
              selectedIndex: defaultIndex,
              statusText: `⏱ Timed out — using default: ${defaultOption.slice(0, 100)}`
            }
          )
          return
        }

        logger.info(`ask_user: Timed out after ${timeoutSec}s with no default`)
        await finish({
          success: true,
          answered: false,
          timedOut: true,
          defaultUsed: false,
          message: `User did not respond within ${timeoutSec}s and no default was set. If this was a destructive or irreversible action, cancel safely; otherwise proceed with your best reasonable assumption or explain what is needed.`
        })
      }

      // 1. Button collector (if options were provided)
      if (rawOptions.length > 0 && typeof promptMsg.createMessageComponentCollector === 'function') {
        btnCollector = promptMsg.createMessageComponentCollector({
          componentType: ComponentType.Button,
          time: timeoutMs
        })

        btnCollector.on('collect', async (btn) => {
          if (requesterId && btn.user?.id && btn.user.id !== requesterId) {
            await btn.reply({ content: 'Only the person who started this request can answer.', flags: [64] }).catch(() => {})
            return
          }

          const idxStr = String(btn.customId || '').split('_').pop()
          const idx = parseInt(idxStr, 10)
          const chosen = Number.isFinite(idx) && rawOptions[idx] ? rawOptions[idx] : btn.customId

          await btn.deferUpdate().catch(() => {})
          logger.info(`ask_user: User selected button "${chosen}"`)
          await finish(
            {
              success: true,
              answered: true,
              answer: chosen,
              via: 'button',
              selectedIndex: Number.isFinite(idx) ? idx : -1
            },
            {
              selectedIndex: Number.isFinite(idx) ? idx : -1,
              statusText: `✓ Selected: ${chosen.slice(0, 120)}`
            }
          )
        })

        btnCollector.on('end', async (_collected, reason) => {
          if (!settled && reason === 'time') {
            await handleTimeout()
          }
        })
      }

      // 2. Message collector (allows custom typed reply even when buttons are shown, or open-ended answers)
      if (typeof channel.createMessageCollector === 'function') {
        msgCollector = channel.createMessageCollector({
          time: timeoutMs,
          filter: (m) => {
            if (!m || m.author?.bot) return false
            if (requesterId && m.author?.id !== requesterId) return false
            return Boolean(m.content && m.content.trim().length > 0)
          }
        })

        msgCollector.on('collect', async (msg) => {
          markMessageConsumed(msg.id)
          const text = msg.content.trim()
          logger.info(`ask_user: User replied via chat message (${text.slice(0, 60)})`)
          await finish(
            {
              success: true,
              answered: true,
              answer: text,
              via: 'message'
            },
            {
              statusText: `✓ Replied: ${text.slice(0, 120)}`
            }
          )
        })

        msgCollector.on('end', async (_collected, reason) => {
          if (!settled && reason === 'time') {
            await handleTimeout()
          }
        })
      }

      // Safety fallback if neither collector is available (e.g. headless/mocked channel)
      if (!btnCollector && !msgCollector) {
        releaseActivePrompt()
        finish({
          success: false,
          answered: false,
          error: 'Channel does not support interactive collectors.'
        })
      }
    })
  },
  isAwaitingReply
}
