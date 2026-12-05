const logger = require('../../logger')
const { getReactions, addReaction, pruneCache } = require('./reactions')
const { isStatusMessageId } = require('../../util/inFlightChannels')
const { stripBotPrefix } = require('../../util/chat/constants')

/**
 * Formats a collection of Discord messages into the role-based format Skynet expects.
 * Includes Message IDs to enable the AI to target them with actions like reactions.
 */
async function formatMessagesForContext (messages, botId) {
  const sorted = Array.from(messages.values()).sort((a, b) => a.createdAt - b.createdAt)
  const activeMessageIds = sorted.map(m => m.id)

  pruneCache(activeMessageIds)

  const formatted = []
  for (const m of sorted) {
    const elapsed = Date.now() - m.createdAt.getTime()
    const elapsedMinutes = Math.floor(elapsed / 60000)
    let timeLabel
    if (elapsedMinutes < 1) timeLabel = 'just now'
    else if (elapsedMinutes < 60) timeLabel = `${elapsedMinutes}m ago`
    else if (elapsedMinutes < 1440) timeLabel = `${Math.floor(elapsedMinutes / 60)}h ago`
    else timeLabel = `${Math.floor(elapsedMinutes / 1440)}d ago`

    if (typeof isStatusMessageId === 'function' && isStatusMessageId(m.id)) {
      continue
    }

    const role = m.author.id === botId ? 'assistant' : 'user'
    const displayName = m.member?.displayName || m.author.displayName || m.author.globalName || m.author.username
    const handle = `@${displayName}`
    const mentionResolver = require('../../util/MentionResolver')
    if (role === 'user' && !m.author.bot && m.guildId) {
      mentionResolver.recordUser(m.author, m.member, m.guildId)
    }
    let content = (m.content || '').replace(new RegExp(`<@!?${botId}>`, 'g'), '').trim()
    content = mentionResolver.unresolve(content, m.guildId, m.client)

    const embedSummaries = (m.embeds && m.embeds.length > 0)
      ? m.embeds.map(e => {
        const parts = [e.title, e.description ? e.description.slice(0, 160).replace(/\s+/g, ' ') : null].filter(Boolean)
        return parts.length ? `[Embed: ${parts.join(' — ')}]` : '[Embed]'
      }).join(' ')
      : ''

    if (role === 'assistant') {
      content = stripBotPrefix(content, m.author.username || 'Skynet')
        .replace(/\*.*(?:is thinking\.\.\.|is autonomously executing).*\*(\s*\(\d+s\))?/gi, '')
        .trim()

      // If assistant message was purely a thinking or status placeholder, skip it
      if (!content && !embedSummaries && (!m.attachments || m.attachments.size === 0)) {
        continue
      }
    }

    if (embedSummaries) {
      content = [content, embedSummaries].filter(Boolean).join(' ').trim()
    }

    if (m.attachments && m.attachments.size > 0) {
      const attachmentList = [...m.attachments.values()].map(a => {
        if (a.contentType?.startsWith('image/')) return '[Attached Image]'
        if (a.contentType?.startsWith('video/')) return '[Attached Video]'
        if (a.contentType?.startsWith('audio/')) return '[Attached Audio/Voice]'
        return `[Attached File: ${a.name}]`
      }).join(' ')
      content = `${attachmentList} ${content}`.trim()
    }

    if (!content) {
      continue
    }

    let reactionsLabel = ''
    if (m.reactions && m.reactions.cache && m.reactions.cache.size > 0) {
      const reactionStrings = []
      for (const reaction of m.reactions.cache.values()) {
        const emojiKey = reaction.emoji.id ? `${reaction.emoji.name}:${reaction.emoji.id}` : reaction.emoji.name
        let reactors = getReactions(m.id)?.get(emojiKey)

        if (!reactors) {
          try {
            if (reaction.users && typeof reaction.users.fetch === 'function') {
              const users = await reaction.users.fetch()
              for (const user of users.values()) {
                addReaction(m.id, emojiKey, user.username)
              }
              reactors = getReactions(m.id)?.get(emojiKey)
            }
          } catch (fetchErr) {
            logger.warn(`Failed to lazy-fetch reaction users for message ${m.id}: ${fetchErr.message}`)
          }
        }

        const count = reaction.count
        if (reactors && reactors.size > 0) {
          const names = [...reactors].map(name => `@${name}`).join(', ')
          reactionStrings.push(`${reaction.emoji.name} (x${count} from ${names})`)
        } else {
          reactionStrings.push(`${reaction.emoji.name} (x${count})`)
        }
      }

      if (reactionStrings.length > 0) {
        reactionsLabel = ` [Reactions: ${reactionStrings.join(', ')}]`
      }
    }

    let replyTag = ''
    if (m.reference?.messageId) {
      const repliedMsg = sorted.find(x => x.id === m.reference.messageId)
      if (repliedMsg) {
        replyTag = ` (in reply to @${repliedMsg.author?.username || 'user'})`
      } else if (m.mentions?.repliedUser?.username) {
        replyTag = ` (in reply to @${m.mentions.repliedUser.username})`
      }
    }

    const authorHandle = role === 'assistant' ? '' : ` ${handle}`
    const messageContent = `[ID: ${m.id} | ${timeLabel}]${reactionsLabel}${authorHandle}${replyTag}: ${content}`
    const lastMsg = formatted[formatted.length - 1]
    if (lastMsg && lastMsg.role === role) {
      lastMsg.content += '\n' + messageContent
    } else {
      formatted.push({ role, content: messageContent })
    }
  }

  return formatted.filter(m => m.content.length > 0)
}

/**
 * Fetches the last N messages from a channel and formats them.
 */
async function fetchAndFormatContext (channel, botId, limit = 50, excludeId = null) {
  try {
    const fetched = await channel.messages.fetch({ limit })
    let filtered = Array.from(fetched.values())
    if (excludeId) {
      filtered = filtered.filter(m => m.id !== excludeId)
    }
    const formatted = await formatMessagesForContext(filtered, botId)
    if (fetched && typeof fetched.values === 'function') {
      Object.defineProperty(formatted, '_rawMessages', {
        value: fetched,
        enumerable: false,
        configurable: true
      })
    }
    return formatted
  } catch (err) {
    logger.warn(`Failed to fetch context for channel ${channel.id}: ${err.message}`)
    return []
  }
}

module.exports = { formatMessagesForContext, fetchAndFormatContext }
