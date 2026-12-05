const { SlashCommandBuilder, MessageFlags } = require('discord.js')
const axios = require('axios')
const fs = require('fs')
const path = require('path')
const botName = process.env.BOT_NAME || 'Bot'
const logger = require('../logger')
const agentMemory = require('../util/AgentMemory')
const ActionExecutor = require('../util/ActionExecutor')
const { extractKeyframes, isVideoOrGif } = require('../util/videoFrameExtractor')

const { stripBotPrefix } = require('../util/chat/constants')
const { fetchAndFormatContext } = require('../util/chat/contextHelper')
const AgentTurnManager = require('../util/chat/AgentTurnManager')
const mentionResolver = require('../util/MentionResolver')

const { getBasePrompt } = require('../util/systemPrompt')
const { markChannelInFlight, clearChannelInFlight } = require('../util/inFlightChannels')
const conversationStore = require('../core/conversationStore')

const channelHistories = {}
const channelQueues = new Map() // Per-channel promise chains for sequential processing
const MAX_CHANNEL_HISTORIES = 50

module.exports = {
  data: new SlashCommandBuilder()
    .setName('chat')
    .setDescription(`Chat with ${botName}`)
    .addStringOption(option =>
      option.setName('message')
        .setDescription('Message to send')
        .setRequired(true))
    .addAttachmentOption(option =>
      option.setName('image')
        .setDescription('Optional image to analyze (Vision models only)')
        .setRequired(false)),
  execute
}

async function execute (interaction, database) {
  const channelId = interaction.channelId

  // Always defer immediately to keep the interaction alive while waiting in queue
  await interaction.deferReply()

  // Get the current queue promise or start a new one
  const hadPreviousTurn = channelQueues.has(channelId)
  const previousTurn = channelQueues.get(channelId) || Promise.resolve()

  // Chain the new request
  const currentTurn = (async () => {
    let waitedForQueue = false
    if (hadPreviousTurn) {
      waitedForQueue = true
      await previousTurn.catch(() => {}) // Wait for previous turn, ignore its errors
    }
    markChannelInFlight(channelId)

    const msgIdToMark = interaction.triggeringMessageId || interaction.id
    if (msgIdToMark && interaction.guildId && agentMemory && typeof agentMemory.set === 'function') {
      agentMemory.set(`proactive.last_msg.${channelId}`, msgIdToMark, 15 / (60 * 24), interaction.guildId)
    }

    try {
      logger.info(`Chat command execution started for user: ${interaction.user.username}`)
      const rawInput = interaction.options.getString('message')
      const messageText = rawInput.replace(new RegExp(`<@!?${interaction.client.user.id}>`, 'g'), '').trim()
      const attachment = interaction.options.getAttachment('image') || (interaction.options.attachments && interaction.options.attachments.size > 0 ? interaction.options.attachments.first() : null)
      let base64Images = []
      if (attachment) {
        const cType = attachment.contentType || ''
        const aName = attachment.name || ''
        if (isVideoOrGif(cType, aName, attachment.url)) {
          try {
            logger.info(`Extracting keyframes from video/GIF attachment: ${aName || attachment.url}`)
            base64Images = await extractKeyframes(attachment.url, 6)
          } catch (err) {
            logger.error(`Failed to extract keyframes: ${err.message}`)
          }
        } else if (cType.startsWith('image/')) {
          try {
            const imageResponse = await axios.get(attachment.url, { responseType: 'arraybuffer' })
            const base64Image = Buffer.from(imageResponse.data, 'binary').toString('base64')
            base64Images = [base64Image]
          } catch (err) {
            logger.error(`Failed to download image: ${err.message}`)
          }
        }
      }

      const isDM = !interaction.guildId || interaction.channel?.type === 1 || interaction.clientId === 'cli' || interaction.clientId === 'web'
      const profileId = conversationStore.resolveProfileId(interaction.user?.id, interaction.user?.id === process.env.OWNER_ID)

      const isOwner = Boolean(interaction.user?.id === process.env.OWNER_ID)
      const promptOptions = { isOwner, isDM, guildId: interaction.guildId, userId: interaction.user?.id }

      let fetchedChannelMessages = null

      // Direct Message (1-on-1) Mode: Unified persistent local conversationStore
      if (isDM) {
        // Sync incrementally from Discord if available
        if (interaction.channel && typeof interaction.channel.messages?.fetch === 'function') {
          await conversationStore.syncFromDiscord(profileId, interaction.channel, interaction.client?.user?.id, 20)
        }

        const storedHistory = conversationStore.getHistory(profileId, 20)
        const formatted = storedHistory.map(m => {
          const isAssistant = m.role === 'assistant'
          const clean = isAssistant ? stripBotPrefix(m.content, botName).trim() : m.content
          return {
            role: m.role || 'user',
            content: isAssistant ? clean : (m.author ? `@${m.author}: ${clean}` : clean)
          }
        })

        channelHistories[channelId] = {
          time: Date.now(),
          messages: [
            { role: 'system', content: getBasePrompt(promptOptions) },
            ...formatted
          ]
        }
        logger.info(`Populated ${formatted.length} historical messages from conversationStore for profile "${profileId}".`)
      } else {
        // Server / Guild Channel Mode: Live Discord channel snapshot
        channelHistories[channelId] = {
          time: Date.now(),
          messages: [{ role: 'system', content: getBasePrompt(promptOptions) }]
        }

        // Always populate fresh context with the latest 20 messages for real-time situational awareness
        try {
          const history = (!waitedForQueue && interaction.recentMessages)
            ? interaction.recentMessages
            : await fetchAndFormatContext(interaction.channel, interaction.client?.user?.id, 50, interaction.triggeringMessageId || interaction.id)
          if (history && history._rawMessages) {
            fetchedChannelMessages = history._rawMessages
          }
          channelHistories[channelId].messages.push(...history)
          logger.info(`Populated ${history.length} historical messages for channel context.`)
        } catch (err) {
          logger.warn(`Failed to fetch historical context for channel ${channelId}: ${err.message}`)
        }
        // Prune oldest histories if we exceed the cap
        const historyKeys = Object.keys(channelHistories)
        if (historyKeys.length > MAX_CHANNEL_HISTORIES) {
          const oldest = historyKeys.sort((a, b) => channelHistories[a].time - channelHistories[b].time)[0]
          delete channelHistories[oldest]
        }
      }

      channelHistories[channelId].time = Date.now()

      let attachedText = ''
      if (attachment) {
        const name = attachment.name || ''
        const contentType = attachment.contentType || ''
        const textExtensions = /\.(txt|log|js|json|py|java|cpp|c|h|css|html|sh|yml|yaml|md|ini|conf)$/i
        const isText = contentType.startsWith('text/') ||
                       contentType.includes('json') ||
                       contentType.includes('javascript') ||
                       contentType.includes('xml') ||
                       textExtensions.test(name)

        if (isText) {
          try {
            logger.info(`Downloading content of text attachment: ${name}`)
            const fileResponse = await axios.get(attachment.url, { responseType: 'text' })
            let fileContent = fileResponse.data
            if (typeof fileContent === 'object') {
              fileContent = JSON.stringify(fileContent, null, 2)
            }
            if (fileContent && fileContent.length > 0) {
              if (fileContent.length > 8000) {
                fileContent = fileContent.substring(0, 8000) + '\n... (truncated due to length)'
              }
              attachedText = `\n\n[Content of attached file "${name}":]\n\`\`\`\n${fileContent}\n\`\`\``
            }
          } catch (fileErr) {
            logger.error(`Failed to read text attachment content for ${name}: ${fileErr.message}`)
          }
        }
      }

      const userHandle = `@${interaction.user.username}${interaction.member?.nickname ? ` (${interaction.member.nickname})` : ''}`
      const msgIdPrefix = (!isDM && (interaction.triggeringMessageId || interaction.id))
        ? `[ID: ${interaction.triggeringMessageId || interaction.id}] `
        : ''
      const userMessage = { role: 'user', content: `${msgIdPrefix}${userHandle}: ${messageText}${attachedText}` }
      if (base64Images && base64Images.length > 0) {
        userMessage.images = base64Images
      }
      channelHistories[channelId].messages.push(userMessage)

      // Sliding Window Context Capping:
      // Reserve index 0 (System Prompt), then only keep the last 50 chat elements (25 back-and-forth pairs).
      if (channelHistories[channelId].messages.length > 51) {
        channelHistories[channelId].messages = [
          channelHistories[channelId].messages[0],
          ...channelHistories[channelId].messages.slice(-50)
        ]
      }

      // Inject dynamic system context (only include slash commands in text when native Ollama tools schema is active)
      const hasNativeToolsSchema = typeof ActionExecutor.getOllamaToolsSchema === 'function'
      let commandsContext = interaction.isProactive
        ? 'No tools or actions available in proactive chat mode.'
        : 'Available Commands & Actions:\n'
      if (!interaction.isProactive && interaction.client.commands) {
        const cmdValues = typeof interaction.client.commands.map === 'function'
          ? interaction.client.commands.map(c => c)
          : Array.from(interaction.client.commands.values ? interaction.client.commands.values() : [])

        commandsContext += cmdValues.map(c => {
          let paramStr = ''
          if (c.data && c.data.options && c.data.options.length > 0) {
            const params = c.data.options.map(o => {
              if (o.type === 1 || o.type === 2) {
              // Subcommand or Subcommand Group
                return `subcommand: "${o.name}" [${o.description}]`
              }
              return `"${o.name}": [${o.description}]`
            }).join(', ')
            paramStr = ` (JSON Params: {${params}})`
          }
          return `- ${c.data?.name || c.name}: ${c.data?.description || c.description}${paramStr}`
        }).join('\n')
      }
      if (!interaction.isProactive && !hasNativeToolsSchema) {
        commandsContext += '\n' + ActionExecutor.listActions(promptOptions).map(a => `- ${a.name}: ${a.description} (JSON Params: ${JSON.stringify(a.schema)})`).join('\n')
      }
      let logsContext = 'No recent logs available.'
      try {
        const logPath = path.join(__dirname, '../logs/combined.log')
        if (fs.existsSync(logPath)) {
          // Read only the last 16 KB from the tail of combined.log instead of loading the entire multi-MB file
          let rawTail = ''
          if (typeof fs.statSync === 'function' && typeof fs.openSync === 'function' && typeof fs.readSync === 'function' && typeof fs.closeSync === 'function') {
            const stat = fs.statSync(logPath)
            const tailBytes = Math.min(stat.size, 16384)
            if (tailBytes > 0) {
              const fd = fs.openSync(logPath, 'r')
              try {
                const buf = Buffer.alloc(tailBytes)
                fs.readSync(fd, buf, 0, tailBytes, stat.size - tailBytes)
                rawTail = buf.toString('utf8')
                if (stat.size > tailBytes) {
                  const firstNewline = rawTail.indexOf('\n')
                  if (firstNewline !== -1) rawTail = rawTail.slice(firstNewline + 1)
                }
              } finally {
                fs.closeSync(fd)
              }
            }
          } else {
            rawTail = fs.readFileSync(logPath, 'utf8')
          }
          // Cap logs to the last 8 lines, and truncate each line to 200 chars to avoid massive token bloat from giant stack traces
          const logLines = rawTail.trim().split('\n').filter(l => l.trim().length > 0).slice(-8).map(l => l.substring(0, 200))
          logsContext = 'Recent System Logs (Format: JSON):\n' + logLines.join('\n')
        }
      } catch (e) {
        logger.error('Failed to read logs for chatbot context: ' + e.message)
      }

      const currentIsBackup = false

      mentionResolver.recordUser(interaction.user, interaction.member, interaction.guildId)

      // ---------------------------------------------
      // 🧊 Context Enrichment: Real-time Channel State
      // Reuse already-fetched messages when available; otherwise fetch recent messages to record mentions and fallback context
      let channelContext = 'Recent Channel Context:\n(No recent history available)'
      try {
        const recentMessages = fetchedChannelMessages || await interaction.channel.messages.fetch({ limit: 50 })
        const botId = interaction.client?.user?.id
        const validMessages = [...recentMessages.values()].filter(m => {
          if (botId && m.author?.id === botId && /is thinking\.\.\.|is autonomously executing/i.test(m.content || '')) {
            return false
          }
          return true
        })
        channelContext = 'Recent Channel Context:\n' + validMessages.map(m => {
          if (!m.author?.bot && (!botId || m.author?.id !== botId)) {
            mentionResolver.recordUser(m.author, m.member, interaction.guildId)
          }

          const reactions = m.reactions.cache.map(r => `${r.emoji.name} (x${r.count})`).join(', ')
          const displayName = m.member?.displayName || m.author.displayName || m.author.globalName || m.author.username
          const authorHandle = `@${displayName}`

          // Resolve mentions in the text for the AI's convenience
          let enrichedContent = m.content
          const mentions = m.content.match(/<@!?(\d+)>/g)
          if (mentions) {
            for (const mention of mentions) {
              const id = mention.replace(/[<@!>]/g, '')
              const user = interaction.client.users.cache.get(id)
              if (user) {
                const name = user.displayName || user.globalName || user.username
                enrichedContent = enrichedContent.replaceAll(mention, `@${name}`)
                mentionResolver.recordUser(user, null, interaction.guildId)
              }
            }
          }
          const elapsed = Date.now() - m.createdAt.getTime()
          const elapsedMinutes = Math.floor(elapsed / 60000)
          let timeLabel
          if (elapsedMinutes < 1) timeLabel = 'just now'
          else if (elapsedMinutes < 60) timeLabel = `${elapsedMinutes}m ago`
          else if (elapsedMinutes < 1440) timeLabel = `${Math.floor(elapsedMinutes / 60)}h ago`
          else timeLabel = `${Math.floor(elapsedMinutes / 1440)}d ago`

          let attachmentLabel = ''
          if (m.attachments && m.attachments.size > 0) {
            const types = [...m.attachments.values()].map(a => {
              if (a.contentType?.startsWith('image/')) return 'Image'
              if (a.contentType?.startsWith('video/')) return 'Video'
              if (a.contentType?.startsWith('audio/')) return 'Audio/Voice'
              return `File: ${a.name}`
            }).join(', ')
            attachmentLabel = ` [Attachments: ${types}]`
          }

          let replyTag = ''
          if (m.reference?.messageId) {
            const repliedTo = recentMessages.get(m.reference.messageId)
            if (repliedTo) {
              replyTag = ` (in reply to @${repliedTo.author?.username || 'user'})`
            } else if (m.mentions?.repliedUser?.username) {
              replyTag = ` (in reply to @${m.mentions.repliedUser.username})`
            }
          }

          return `ID: ${m.id} | Time: ${timeLabel} | Author: ${authorHandle}${replyTag} | Text: "${enrichedContent}"${attachmentLabel} ${reactions ? `| Reactions: [${reactions}]` : ''}`
        }).reverse().join('\n')
        logger.info(`Context Enrichment: Fetched ${recentMessages.size} messages for context.`)
      } catch (e) {
        logger.warn(`Context Enrichment: Failed to fetch channel context: ${e.message}`)
      }

      // Get guild resources (channels and custom emojis) if in a guild
      let resourcesContext = ''
      if (interaction.guild && interaction.guild.channels && interaction.guild.emojis) {
        try {
          const cachedChannels = interaction.guild.channels.cache
          const rawChannels = (cachedChannels && cachedChannels.size > 0)
            ? cachedChannels
            : (typeof interaction.guild.channels.fetch === 'function'
                ? await interaction.guild.channels.fetch().catch(() => null)
                : null)
          const activeChannelsList = rawChannels
            ? [...rawChannels.values()]
                .filter(c => typeof c.isTextBased === 'function' && c.isTextBased())
                .map(c => `  - #${c.name} (ID: "${c.id}")`)
                .join('\n')
            : `  - #${interaction.channel?.name || 'unknown'} (ID: "${interaction.channelId}")`

          const voiceChannelsList = rawChannels
            ? [...rawChannels.values()]
                .filter(c => typeof c.isVoiceBased === 'function' && c.isVoiceBased())
                .map(c => {
                  const members = c.members ? [...c.members.values()].map(m => m.displayName || m.user?.username).filter(Boolean) : []
                  return members.length > 0
                    ? `  - 🔊 ${c.name} (ID: "${c.id}", Active users: ${members.join(', ')})`
                    : `  - 🔊 ${c.name} (ID: "${c.id}")`
                })
                .join('\n')
            : ''

          const emojis = interaction.guild.emojis.cache ? [...interaction.guild.emojis.cache.values()] : []
          const customEmojisList = emojis
            .map(e => `  - :${e.name}: -> <:${e.name}:${e.id}> (Reaction ID: "${e.id}")`)
            .join('\n') || '  None'

          resourcesContext = `\n[AVAILABLE GUILD RESOURCES]\nText Channels on this server:\n${activeChannelsList}\n\nVoice Channels on this server:\n${voiceChannelsList || '  None'}\n\nCustom Emojis on this server:\n${customEmojisList}\n`
        } catch (resErr) {
          logger.warn(`Failed to fetch guild resources for chat context: ${resErr.message}`)
        }
      }

      // Pin Discord thread starter premise so long threads never lose their original topic/tone
      let threadContextBlock = ''
      if (interaction.channel && typeof interaction.channel.isThread === 'function' && interaction.channel.isThread()) {
        try {
          const starter = typeof interaction.channel.fetchStarterMessage === 'function'
            ? await interaction.channel.fetchStarterMessage().catch(() => null)
            : null
          const starterAuthor = starter?.member?.displayName || starter?.author?.displayName || starter?.author?.username || null
          const starterText = starter?.content ? starter.content.trim().slice(0, 400) : null
          const parts = [`Thread Name: "${interaction.channel.name || 'Unnamed Thread'}"`]
          if (interaction.channel.parent?.name) parts.push(`Parent Channel: #${interaction.channel.parent.name}`)
          if (starterText) parts.push(`Original Starter Message${starterAuthor ? ` by @${starterAuthor}` : ''}: "${starterText}"`)
          threadContextBlock = `[THREAD CONTEXT]\n${parts.join('\n')}`
        } catch (threadErr) {
          logger.warn(`Failed to fetch thread starter context: ${threadErr.message}`)
        }
      }

      // Collect active participants for scoped user.* memory filtering
      const activeUserSet = new Set()
      const addActiveUser = (u, m) => {
        if (!u || u.bot) return
        if (u.id) activeUserSet.add(String(u.id).toLowerCase())
        if (u.username) activeUserSet.add(u.username.toLowerCase())
        if (u.globalName) activeUserSet.add(u.globalName.toLowerCase())
        if (m?.displayName) activeUserSet.add(m.displayName.toLowerCase())
      }
      addActiveUser(interaction.user, interaction.member)
      if (fetchedChannelMessages && typeof fetchedChannelMessages.values === 'function') {
        for (const m of fetchedChannelMessages.values()) {
          addActiveUser(m.author, m.member)
        }
      }
      const activeUsers = [...activeUserSet]

      // Keep history unmodified to preserve standard ChatML structure
      const finalPromptMessages = channelHistories[channelId].messages

      // Append static guild resources first (preserving KV-cache prefix), and only include channelContext when not already present in ChatML history
      const hasChatMLChannelHistory = !isDM && finalPromptMessages.length > 2
      const contextBlocks = [
        resourcesContext ? resourcesContext.trim() : '',
        threadContextBlock,
        !hasChatMLChannelHistory ? channelContext : ''
      ].filter(Boolean).join('\n\n')
      const enhancedSystemPrompt = contextBlocks
        ? `${getBasePrompt(promptOptions)}\n\n${contextBlocks}`
        : getBasePrompt(promptOptions)

      // Code/repair intent is classified by System 1 pre-turn routing in AgentTurnManager (or explicitly set on interaction)
      const isCodeTask = Boolean(interaction.isCodeTask)

      let effectiveSystemPrompt = enhancedSystemPrompt
      if (interaction.isProactive) {
        effectiveSystemPrompt += '\n\n[PROACTIVE CASUAL CHAT MODE: You are observing a conversation in #' + (interaction.channel?.name || 'chat') + ' and deciding whether to chime in.\n- If chiming in is natural, witty, or helpful, reply in 1-2 SHORT sentences max (under 180 characters) like a Discord server member.\n- If chiming in would be intrusive, awkward, or the message is simple chatter/acknowledgment (e.g. "yeah", "ok", "cool") not calling on you, respond strictly with NOOP.\n- Output ONLY your conversational remark or NOOP. DO NOT monologue, DO NOT list tools or commands, DO NOT ask how you can assist as a bot.]'
      }

      logger.info(`Chat Context: Sending prompt with ${finalPromptMessages.length} messages. Commands: ${ActionExecutor.listActions().length} available. isCodeTask=${isCodeTask}`)
      const ollamaContext = {
        isBackup: currentIsBackup,
        isCodeTask,
        commandsContext,
        logsContext,
        guildId: interaction.guildId,
        channelId,
        activeUsers,
        userId: interaction.user?.id || null,
        systemPrompt: effectiveSystemPrompt
      }

      const { createStatusHeartbeat } = require('../util/chat/statusHeartbeat')
      let heartbeat = null
      const clearStatusInterval = () => {
        if (heartbeat) {
          heartbeat.stop()
          heartbeat = null
        }
      }

      if (!interaction.streamToken && typeof interaction.editReply === 'function') {
        let buffer = ''
        let lastEdit = 0
        let isEditing = false
        let hasEdited = false
        let gen = 0
        const BATCH_MS = 800
        const MAX_LEN = 1900

        interaction.streamToken = async (token) => {
          const myGen = gen
          if (myGen !== gen) return
          buffer += token
          const now = Date.now()
          if (now - lastEdit < BATCH_MS || isEditing) return
          lastEdit = now
          isEditing = true
          try {
            if (myGen !== gen) return
            const visibleText = buffer
              .replace(/<think[\s\S]*?(?:<\/think>|$)/gi, '')
              .replace(/<thought[\s\S]*?(?:<\/thought>|$)/gi, '')
              .replace(/<action[\s\S]*?(?:<\/action>|$)/gi, '')
              .replace(/<<<[Rr][Uu][Nn]_[Cc][Oo][Mm][Mm][Aa][Nn][Dd][\s\S]*?(?:>>>|$)/gi, '')
              .replace(/<<<[\s\S]*?(?:>>>|$)/gi, '')
              .replace(/<[a-zA-Z0-9_]*$/g, '')
              .replace(/<<*$/g, '')
              .trim()
            if (!visibleText) return
            clearStatusInterval()
            const toPost = visibleText.length > MAX_LEN
              ? visibleText.substring(0, MAX_LEN)
              : visibleText
            await interaction.editReply({ content: toPost, flags: [MessageFlags.SuppressEmbeds] }).catch(() => {})
            hasEdited = true
          } catch (e) {
            logger.warn(`Stream editReply failed: ${e.message}`)
          } finally {
            isEditing = false
          }
        }
        interaction.streamToken.reset = () => { buffer = ''; isEditing = false; hasEdited = false; lastEdit = 0; gen++ }
        interaction.streamToken.hasEdited = () => hasEdited
      } else if (!interaction.streamToken) {
        interaction.streamToken = () => {}
        interaction.streamToken.reset = () => {}
        interaction.streamToken.hasEdited = () => false
      }

      if (!interaction.showStatus && typeof interaction.editReply === 'function') {
        interaction.showStatus = async (text) => {
          if (heartbeat && heartbeat.isActive()) {
            await heartbeat.updateStatus(text)
            return
          }
          clearStatusInterval()
          heartbeat = createStatusHeartbeat(interaction, text)
          await heartbeat.start()
        }

        const existingCleanup = typeof interaction.cleanup === 'function' ? interaction.cleanup : null
        interaction.cleanup = () => {
          clearStatusInterval()
          if (existingCleanup) existingCleanup()
        }
      }

      if (!interaction.isProactive && typeof interaction.showStatus === 'function') {
        await interaction.showStatus(`${botName} is thinking...`).catch(() => {})
      }

      const ollama = require('../util/ollama')
      const turnManager = new AgentTurnManager({ botName, queryOllamaWithContext: ollama.queryOllamaWithContext })
      const turnResult = await turnManager.executeTurn({
        interaction,
        database,
        channelHistory: channelHistories[channelId],
        ollamaContext: {
          ...ollamaContext,
          isProactive: Boolean(interaction.isProactive),
          ...(interaction.isProactive ? { tools: [], num_predict: 80, think: false } : {})
        },
        maxSteps: interaction.isProactive ? 1 : 25
      })

      // Persist turn into conversationStore for 1-on-1 direct chat profiles
      if (isDM && turnResult?.replyContent) {
        conversationStore.appendMessage(profileId, {
          role: 'user',
          content: messageText,
          author: interaction.user?.username || 'User',
          source: interaction.clientId || (interaction.guildId ? 'discord' : 'dm'),
          timestamp: Date.now(),
          discordId: interaction.triggeringMessageId || interaction.id
        })

        conversationStore.appendMessage(profileId, {
          role: 'assistant',
          content: turnResult.replyContent,
          author: botName,
          source: 'local',
          timestamp: Date.now()
        })
      }
    } catch (err) {
      logger.error('Ollama error: ' + err.message)
      try {
        await interaction.editReply({ content: `There was an error communicating with the ${botName} AI Core.`, flags: [MessageFlags.SuppressEmbeds] })
      } catch (e) {
        await interaction.channel.send(`There was an error communicating with the ${botName} AI Core.`)
      }
    } finally {
      if (typeof interaction.cleanup === 'function') {
        interaction.cleanup()
      }
      clearChannelInFlight(channelId)
      if (channelQueues.get(channelId) === currentTurn) {
        channelQueues.delete(channelId)
      }
    }
  })()

  channelQueues.set(channelId, currentTurn)
  return currentTurn
}
