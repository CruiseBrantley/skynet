const logger = require('../logger')
const { isProactiveChannelAllowed } = require('./config_manager')
const { isChannelInFlight, hasAnyChannelInFlight, onChannelInFlight } = require('./inFlightChannels')
const { selectProactiveEmoji, executeProactiveInterjection, getRecentReactions } = require('./chat/proactivePersonality')
const { executeProactiveInsight } = require('./chat/proactiveInsight')

function noul (instructions, criteria = null) {
  const q = {
    type: 'noul',
    instructions
  }
  if (criteria && typeof criteria === 'object' && Object.keys(criteria).length > 0) {
    q.criteria = criteria
  }
  return q
}

function choice (instructions, criteria = {}) {
  let safeCriteria = criteria
  if (criteria && typeof criteria === 'object') {
    const entries = Object.entries(criteria)
    if (entries.length > 26) {
      safeCriteria = Object.fromEntries(entries.slice(0, 26))
    }
  }
  return {
    type: 'choice',
    instructions,
    criteria: safeCriteria
  }
}

class System1Client {
  constructor (options = {}) {
    const envBase = typeof process !== 'undefined' ? process.env?.SYSTEM1_BASE_URL || process.env?.VON_BASE_URL || process.env?.TYPESAFE_BASE_URL : undefined
    this.baseURL = (options.baseURL || envBase || 'http://localhost:11434').replace(/\/$/, '')
    const envKey = typeof process !== 'undefined' ? process.env?.SYSTEM1_API_KEY || process.env?.VON_API_KEY || process.env?.TYPESAFE_API_KEY : undefined
    this.apiKey = options.apiKey || envKey || undefined
    this.timeout = options.timeout ?? 30000
  }

  async systemOne ({ state, questions, model = process.env.SYSTEM1_MODEL || process.env.VON_MODEL || 'nimble', timeout, signal }) {
    const url = `${this.baseURL}/v1/systemone`
    const headers = { 'Content-Type': 'application/json' }
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`
    }
    const payload = { model, state, questions, keep_alive: -1 }
    const timeoutMs = timeout ?? this.timeout
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (timer.unref) timer.unref()

    const onExternalAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        throw new Error('This operation was aborted')
      }
      signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      })
      if (!res.ok) {
        const errText = await res.text()
        const err = new Error(`System 1 server error (${res.status}): ${errText}`)
        err.status = res.status
        throw err
      }
      return await res.json()
    } finally {
      clearTimeout(timer)
      if (signal) {
        try { signal.removeEventListener('abort', onExternalAbort) } catch {}
      }
    }
  }
}

class System1Gatekeeper {
  constructor () {
    this.baseURL = process.env.SYSTEM1_BASE_URL || process.env.VON_BASE_URL || 'http://127.0.0.1:11434'
    this.client = new System1Client({ baseURL: this.baseURL })

    // Cooldown configurations (in ms) - default to 0 (no artificial rate limits)
    this.reactionCooldownMs = parseInt(process.env.GATEKEEPER_REACTION_COOLDOWN_MS, 10) || 0
    this.interjectCooldownMs = parseInt(process.env.GATEKEEPER_INTERJECT_COOLDOWN_MS, 10) || 0
    this.insightCooldownMs = parseInt(process.env.GATEKEEPER_INSIGHT_COOLDOWN_MS, 10) || 0

    // High-confidence probability thresholds (0.0 - 1.0)
    this.reactionThreshold = parseFloat(process.env.SYSTEM1_REACTION_THRESHOLD || process.env.VON_REACTION_THRESHOLD) || 0.82
    this.interjectThreshold = parseFloat(process.env.SYSTEM1_INTERJECT_THRESHOLD || process.env.VON_INTERJECT_THRESHOLD) || 0.80
    this.insightThreshold = parseFloat(process.env.SYSTEM1_INSIGHT_THRESHOLD || process.env.VON_INSIGHT_THRESHOLD) || 0.85
    this.memoryThreshold = parseFloat(process.env.SYSTEM1_MEMORY_THRESHOLD) || 0.60

    // In-memory cooldown tracking per channel ID
    this.lastReactionTimeByChannel = new Map()
    this.lastInterjectTimeByChannel = new Map()
    this.lastInsightTimeByChannel = new Map()

    // Per-channel in-flight evaluation tracking for burst coalescing
    this.inFlightEvaluationByChannel = new Set()
    this.pendingEvaluationByChannel = new Map()
    this.activeAbortControllers = new Set()

    this._hasLoggedOffline = false

    // Preempt background gatekeeper evaluations immediately when an interactive turn starts
    if (typeof onChannelInFlight === 'function') {
      onChannelInFlight(() => this.abortActiveEvaluations())
    }
  }

  /**
   * Aborts any in-flight background evaluations and clears queued background checks
   * so interactive turns get uncontested access to the System 1 model.
   */
  abortActiveEvaluations () {
    for (const ctrl of this.activeAbortControllers) {
      try { ctrl.abort() } catch {}
    }
    this.activeAbortControllers.clear()
    for (const pending of this.pendingEvaluationByChannel.values()) {
      try { pending.resolve(null) } catch {}
    }
    this.pendingEvaluationByChannel.clear()
  }

  /**
   * Reset cooldowns (primarily used for unit testing).
   */
  resetCooldowns () {
    this.lastReactionTimeByChannel.clear()
    this.lastInterjectTimeByChannel.clear()
    this.lastInsightTimeByChannel.clear()
    this.inFlightEvaluationByChannel.clear()
    this.pendingEvaluationByChannel.clear()
  }

  /**
   * Calculate effective reaction threshold for a channel.
   * If a reaction recently occurred, dynamically raises the threshold to reduce reaction
   * frequency while still allowing truly exceptional messages (> 0.92-0.95) to react.
   * Decay window is 3 minutes with up to +0.18 threshold boost immediately after a reaction.
   * @param {string} channelId
   * @returns {number}
   */
  getEffectiveReactionThreshold (channelId) {
    const base = this.reactionThreshold
    const last = this.lastReactionTimeByChannel.get(channelId) || 0
    const elapsed = Date.now() - last
    const decayWindowMs = 3 * 60 * 1000 // 3 minutes

    if (elapsed < decayWindowMs) {
      const penalty = 0.18 * (1 - (elapsed / decayWindowMs))
      return Math.min(0.95, base + penalty)
    }
    return base
  }

  /**
   * Calculate effective interjection threshold for a message.
   * Lowers the threshold when "skynet" is mentioned by name, or during an active
   * back-and-forth exchange (when Skynet was the immediately preceding speaker in
   * the channel within the last 5 minutes, decaying linearly from 0.55 back to base).
   * @param {import('discord.js').Message} message
   * @param {string} botId
   * @returns {number}
   */
  getEffectiveInterjectThreshold (message, botId) {
    let threshold = this.interjectThreshold

    if (message?.content && /\bskynet\b/i.test(message.content)) {
      threshold = Math.min(threshold, 0.60)
    }

    if (botId && message?.channel?.messages?.cache && message.channel.messages.cache.size > 0) {
      try {
        const priorMessages = Array.from(message.channel.messages.cache.values())
          .filter(m => m && m.id !== message.id)
          .sort((a, b) => (a.createdTimestamp || 0) - (b.createdTimestamp || 0))

        const lastPrior = priorMessages[priorMessages.length - 1]
        if (lastPrior && lastPrior.author?.id === botId) {
          const decayWindowMs = 5 * 60 * 1000 // 5 minutes
          const nowTs = message.createdTimestamp || Date.now()
          const elapsed = Math.max(0, nowTs - (lastPrior.createdTimestamp || nowTs))
          if (elapsed < decayWindowMs) {
            const activeFloor = Math.min(this.interjectThreshold, 0.55)
            const activeThreshold = activeFloor + ((this.interjectThreshold - activeFloor) * (elapsed / decayWindowMs))
            threshold = Math.min(threshold, activeThreshold)
          }
        }
      } catch {
        // Ignore cache inspection errors and keep default threshold
      }
    }

    return threshold
  }

  /**
   * Check if a channel is on reaction cooldown.
   * @param {string} channelId
   * @returns {boolean}
   */
  isReactionOnCooldown (channelId) {
    if (this.reactionCooldownMs <= 0) return false
    const last = this.lastReactionTimeByChannel.get(channelId) || 0
    return Date.now() - last < this.reactionCooldownMs
  }

  /**
   * Check if a channel is on interjection cooldown.
   * @param {string} channelId
   * @returns {boolean}
   */
  isInterjectOnCooldown (channelId) {
    if (this.interjectCooldownMs <= 0) return false
    const last = this.lastInterjectTimeByChannel.get(channelId) || 0
    return Date.now() - last < this.interjectCooldownMs
  }

  /**
   * Check if a channel is on insight cooldown.
   * @param {string} channelId
   * @returns {boolean}
   */
  isInsightOnCooldown (channelId) {
    if (this.insightCooldownMs <= 0) return false
    const last = this.lastInsightTimeByChannel.get(channelId) || 0
    return Date.now() - last < this.insightCooldownMs
  }

  /**
   * Fast in-memory filter to determine if a message should even be scored by System 1.
   * @param {import('discord.js').Message} message
   * @param {string} botId
   * @returns {boolean} True if message should be evaluated
   */
  shouldEvaluate (message, botId) {
    if (!message || !message.author) return false
    if (message.author.bot) return false
    if (botId && message.author.id === botId) return false

    // Skip DMs or messages without guild
    if (!message.guildId || !message.guild) return false

    // Skip direct mentions or replies to the bot (handled by interactive chat)
    const isUserMention = Boolean(
      (botId && message.mentions?.has?.(botId, { ignoreEveryone: true, ignoreRoles: true })) ||
      (botId && (message.content?.includes(`<@${botId}>`) || message.content?.includes(`<@!${botId}>`)))
    )
    const isReplyToBot = Boolean(
      message.reference && message.mentions?.repliedUser?.id === botId
    )
    if (isUserMention || isReplyToBot) return false

    // Skip if channel (or any interactive turn) is currently executing an interactive command
    if (isChannelInFlight(message.channel.id)) return false
    if (typeof hasAnyChannelInFlight === 'function' && hasAnyChannelInFlight()) return false

    // Verify channel is enabled for proactive presence
    const channelName = message.channel.name || ''
    if (!isProactiveChannelAllowed(message.guildId, message.channel.id, channelName)) {
      return false
    }

    // Skip empty or whitespace-only messages
    const text = (message.content || '').trim()
    if (!text) return false

    // If all configured cooldowns are active, no need to query System 1
    const reactionBlocked = this.reactionCooldownMs > 0 && this.isReactionOnCooldown(message.channel.id)
    const interjectBlocked = this.interjectCooldownMs > 0 && this.isInterjectOnCooldown(message.channel.id)
    const insightBlocked = this.insightCooldownMs > 0 && this.isInsightOnCooldown(message.channel.id)
    if (reactionBlocked && interjectBlocked && insightBlocked) return false

    return true
  }

  /**
   * Helper to build conversational context string for System 1.
   * Uses cached channel messages to provide recent conversational history.
   * @param {import('discord.js').Message} message
   * @param {string} botId
   * @returns {string} Formatted context
   */
  buildEvaluationState (message, botId) {
    const rawContent = (message.content || '').trim()

    if (message.channel?.messages?.cache && message.channel.messages.cache.size > 1) {
      try {
        const recent = Array.from(message.channel.messages.cache.values())
          .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
          .slice(-5)

        if (recent.length > 1) {
          const formatLine = (m) => {
            const author = (botId && m.author?.id === botId) ? 'Skynet (bot)' : (m.author?.username || 'User')
            let content = (m.content || '').trim()
            // Truncate previous long messages so massive summaries don't drown out conversational intent
            if (m.id !== message.id && content.length > 300) {
              content = content.slice(0, 300) + '...'
            }
            let reactionsTag = ''
            if (m.reactions?.cache && m.reactions.cache.size > 0) {
              const rList = []
              for (const r of m.reactions.cache.values()) {
                const name = r.emoji?.name || 'emoji'
                const byBot = r.me ? ' (by Skynet)' : ''
                rList.push(`${name}${byBot}`)
              }
              if (rList.length > 0) {
                reactionsTag = ` [Reactions: ${rList.join(', ')}]`
              }
            }
            return `[${author}]: ${content}${reactionsTag}`
          }

          const latest = recent[recent.length - 1]
          const prior = recent.slice(0, -1)
          return `[RECENT CONTEXT]:\n${prior.map(formatLine).join('\n')}\n\n[LATEST MESSAGE TO EVALUATE]:\n${formatLine(latest)}`
        }
      } catch {
        // Fallback to raw content if cache manipulation fails
      }
    }

    return rawContent
  }

  /**
   * Build the 26-option max emoji choice question for a message.
   * Separated into a lazy second stage so routine messages don't pay the 26-option evaluation cost.
   * @param {import('discord.js').Message} message
   * @param {string} channelId
   * @returns {object} System 1 choice question
   */
  buildEmojiQuestion (message, channelId) {
    const standardFallbacks = {
      skull: 'Dead, wheezing, laughing at fatal mistake or absurdity (💀)',
      fire: 'Hype, epic, lit, impressive achievement (🔥)',
      facepalm: 'Regret, silly mistake, unamused disbelief (🤦)',
      thinking: 'Curious, puzzling, questionable logic (🤔)',
      salute: 'Respect, agreement, based (🫡)',
      eyes: 'Spicy drama, shocking, notable gossip (👀)'
    }

    const emojiCriteria = {}
    const rawRecent = typeof getRecentReactions === 'function' ? getRecentReactions(channelId) : null
    const channelRecent = Array.isArray(rawRecent) ? rawRecent : []
    const recentNames = new Set(channelRecent.map(r => r?.name || r?.id).filter(Boolean))

    const MAX_TOTAL_EMOJIS = 26
    const fallbackKeys = Object.keys(standardFallbacks)
    const maxGuildEmojis = Math.max(0, MAX_TOTAL_EMOJIS - fallbackKeys.length) // up to 20 guild emojis

    if (message.guild?.emojis?.cache) {
      const guildEmojis = Array.from(message.guild.emojis.cache.values())
        .filter(e => e.available !== false && !e.managed && e.name)
        .slice(0, maxGuildEmojis)
      for (const emoji of guildEmojis) {
        const recentNote = recentNames.has(emoji.name) || recentNames.has(emoji.id)
          ? ' (recently used in channel, prefer other options unless exceptionally fitting)'
          : ''
        emojiCriteria[emoji.name] = `Server custom emoji :${emoji.name}:${recentNote}`
      }
    }

    for (const [key, desc] of Object.entries(standardFallbacks)) {
      if (!emojiCriteria[key]) {
        const recentNote = recentNames.has(key) ? ' (recently used in channel, prefer other options unless exceptionally fitting)' : ''
        emojiCriteria[key] = `${desc}${recentNote}`
      }
    }

    return choice(
      'Select the single best fitting reaction emoji for this message from the available options:',
      emojiCriteria
    )
  }

  /**
   * Evaluate an incoming message using the local System One model and dispatch if warranted.
   * Coalesces rapid consecutive messages per channel so only the latest message is evaluated
   * if an evaluation is already in flight for that channel.
   * @param {import('discord.js').Message} message
   * @param {import('discord.js').Client} discordClient
   * @param {object} database - Firebase database instance
   * @returns {Promise<object|null>} The evaluation result or null
   */
  async evaluateMessage (message, discordClient, database) {
    const botId = discordClient?.user?.id
    if (!this.shouldEvaluate(message, botId)) return null

    const channelId = message.channel.id

    // Per-channel in-flight coalescing: if an evaluation is already running for this channel,
    // supersede any previously queued message and evaluate only the newest message once done.
    if (this.inFlightEvaluationByChannel.has(channelId)) {
      const prevPending = this.pendingEvaluationByChannel.get(channelId)
      if (prevPending) {
        prevPending.resolve({ action: 'coalesced', reason: 'Superseded by newer message in channel' })
      }
      return new Promise((resolve, reject) => {
        this.pendingEvaluationByChannel.set(channelId, {
          message,
          discordClient,
          database,
          resolve,
          reject
        })
      })
    }

    this.inFlightEvaluationByChannel.add(channelId)
    try {
      const result = await this._evaluateMessageNow(message, discordClient, database)
      return result
    } finally {
      while (this.pendingEvaluationByChannel.has(channelId)) {
        const next = this.pendingEvaluationByChannel.get(channelId)
        this.pendingEvaluationByChannel.delete(channelId)
        if (typeof hasAnyChannelInFlight === 'function' && hasAnyChannelInFlight()) {
          next.resolve({ action: 'aborted', reason: 'Interactive turn in flight' })
          continue
        }
        try {
          const nextRes = await this._evaluateMessageNow(next.message, next.discordClient, next.database)
          next.resolve(nextRes)
        } catch (nextErr) {
          next.reject(nextErr)
        }
      }
      this.inFlightEvaluationByChannel.delete(channelId)
    }
  }

  /**
   * Internal single-message evaluation implementation.
   * Pass 1 evaluates only the 3 fast 3-way routing questions (reaction, interject, insight).
   * Pass 2 lazily evaluates the 26-option emoji selector only when a reaction is actually triggered.
   * @private
   */
  async _evaluateMessageNow (message, discordClient, database) {
    const botId = discordClient?.user?.id
    if (!this.shouldEvaluate(message, botId)) return null
    if (typeof hasAnyChannelInFlight === 'function' && hasAnyChannelInFlight()) return null

    const channelId = message.channel.id
    const channelName = message.channel.name || 'channel'
    const evalAbort = new AbortController()
    this.activeAbortControllers.add(evalAbort)

    try {
      const start = Date.now()
      const state = this.buildEvaluationState(message, botId)

      const res = await this.client.systemOne({
        state,
        signal: evalAbort.signal,
        questions: {
          reaction: choice(
            'Is this message especially funny, shocking, hype, or notable enough that reacting with an emoji is genuinely warranted and not excessive?',
            {
              warranted: 'The message has clear emotional punch, standout wit, excitement, shock, or notable value that strongly warrants an emoji reaction.',
              banter: 'The message is casual banter, dry humor, sarcasm, minor venting, or friendly chat where an emoji reaction is not strictly warranted.',
              unwarranted: 'The message is routine conversational text, mundane discussion, or reacting would be tone-deaf or excessive.'
            }
          ),
          interject: choice(
            'Does the latest message address Skynet, command Skynet, continue an active exchange with Skynet, or expect a response from Skynet?',
            {
              addressed_to_bot: 'The user is talking directly to Skynet, answering Skynet, following up on or reacting to Skynet\'s immediately preceding message, commanding Skynet, or expecting a response.',
              conversational_mention: 'The user mentioned Skynet or AI in passing to other users, but is not commanding or asking Skynet to respond.',
              not_addressed: 'The user is talking to other users and not addressing Skynet.'
            }
          ),
          insight: choice(
            'Does this message ask a question, describe a problem, or present an opportunity where the bot can assist with timely, helpful information without being obtrusive?',
            {
              clear_help_needed: 'The user is seeking factual assistance, troubleshooting, or information that the bot can assist with in a timely, helpful way.',
              rhetorical_or_casual: 'The user is asking a rhetorical question, casually chatting, or discussing a topic without needing bot intervention.',
              no_help_needed: 'The user is not seeking assistance or the bot should not interrupt.'
            }
          ),
          worth_remembering: noul(
            'Did a user in this message share something worth quietly remembering for future conversations — such as a personal fact, preference, travel or life event, game/show/hobby they are into, ongoing project, schedule, or notable group plan/decision?'
          )
        }
      })

      this._hasLoggedOffline = false
      const latencyMs = Date.now() - start
      const reactionProb = res?.answers?.reaction?.probabilities?.warranted ?? (res?.answers?.reaction?.noul ?? 0)
      const interjectProb = res?.answers?.interject?.probabilities?.addressed_to_bot ?? (res?.answers?.interject?.noul ?? 0)
      const insightProb = res?.answers?.insight?.probabilities?.clear_help_needed ?? (res?.answers?.insight?.noul ?? 0)
      const memoryProb = res?.answers?.worth_remembering?.noul ?? 0
      const selectedEmojiChoice = res?.answers?.emoji?.choice || null

      logger.info(
        `System1Gatekeeper: #${channelName} evaluated in ${latencyMs}ms ` +
        `[reaction: ${reactionProb.toFixed(2)}, interject: ${interjectProb.toFixed(2)}, insight: ${insightProb.toFixed(2)}, memory: ${memoryProb.toFixed(2)}${selectedEmojiChoice ? `, emoji: ${selectedEmojiChoice}` : ''}]`
      )

      const triggeredActions = []

      // Priority 1: High-confidence Interjection (Talking directly to/about the bot or answering it)
      let interjected = false
      const effectiveInterjectThreshold = this.getEffectiveInterjectThreshold(message, botId)

      if (interjectProb >= effectiveInterjectThreshold && !this.isInterjectOnCooldown(channelId)) {
        this.lastInterjectTimeByChannel.set(channelId, Date.now())
        logger.info(
          `System1Gatekeeper: Interjection triggered in #${channelName} ` +
          `(score: ${interjectProb.toFixed(2)} >= ${effectiveInterjectThreshold.toFixed(2)}) for "${message.content.slice(0, 50)}"`
        )
        interjected = true
        triggeredActions.push('interject')
        // Execute asynchronously so gatekeeper returns immediately
        setImmediate(() => {
          Promise.resolve(executeProactiveInterjection(message, discordClient, database)).catch(err => {
            logger.error(`System1Gatekeeper: Proactive interjection error: ${err.message}`)
          })
        })
      }

      // Priority 2: High-confidence Topic Insight (Timely, unobtrusive assistance)
      // Only triggered if not already interjecting with spoken text to avoid duplicate text replies
      if (!interjected && insightProb >= this.insightThreshold && !this.isInsightOnCooldown(channelId)) {
        this.lastInsightTimeByChannel.set(channelId, Date.now())
        logger.info(
          `System1Gatekeeper: Insight triggered in #${channelName} ` +
          `(score: ${insightProb.toFixed(2)} >= ${this.insightThreshold}) for "${message.content.slice(0, 50)}"`
        )
        triggeredActions.push('insight')
        setImmediate(() => {
          Promise.resolve(executeProactiveInsight(message, discordClient)).catch(err => {
            logger.error(`System1Gatekeeper: Proactive insight error: ${err.message}`)
          })
        })
      }

      // Priority 3: High-confidence Reaction (non-intrusive emoji; can trigger alongside interject/insight or alone)
      const effectiveReactionThreshold = this.getEffectiveReactionThreshold(channelId)
      if (reactionProb >= effectiveReactionThreshold && !this.isReactionOnCooldown(channelId)) {
        this.lastReactionTimeByChannel.set(channelId, Date.now())
        logger.info(
          `System1Gatekeeper: Reaction triggered in #${channelName} ` +
          `(score: ${reactionProb.toFixed(2)} >= ${effectiveReactionThreshold.toFixed(2)}${selectedEmojiChoice ? `, emoji: ${selectedEmojiChoice}` : ''}) for "${message.content.slice(0, 50)}"`
        )
        triggeredActions.push('react')
        // Execute asynchronously so gatekeeper returns immediately:
        // If selectedEmojiChoice was provided, use fast-path; otherwise Stage 2 selectProactiveEmoji picks the best emoji
        setImmediate(() => {
          const promise = selectedEmojiChoice
            ? selectProactiveEmoji(message, selectedEmojiChoice)
            : selectProactiveEmoji(message)
          Promise.resolve(promise).catch(err => {
            logger.error(`System1Gatekeeper: Proactive reaction error: ${err.message}`)
          })
        })
      }

      // Passive Ambient Memory: Quietly remember durable facts/plans/events even when nobody @Skynet'd
      if (!interjected && memoryProb >= this.memoryThreshold) {
        const { distillAmbientMessageAsync } = require('./chat/MemoryDistiller')
        const speakerName = message.member?.displayName || message.author?.displayName || message.author?.username || ''
        distillAmbientMessageAsync({
          evaluationState: state,
          guildId: message.guildId || message.guild?.id || null,
          channelId,
          channelName,
          isThread: Boolean(message.channel?.isThread?.()),
          userName: speakerName
        })
      }

      if (triggeredActions.length === 0) {
        return { action: 'ignore', reactionProb, interjectProb, insightProb, memoryProb, latencyMs }
      }

      const primaryAction = triggeredActions.length === 1 ? triggeredActions[0] : triggeredActions.join('+')
      const primaryScore = triggeredActions[0] === 'react' ? reactionProb : (triggeredActions[0] === 'interject' ? interjectProb : insightProb)

      return {
        action: primaryAction,
        actions: triggeredActions,
        score: primaryScore,
        reactionProb,
        interjectProb,
        insightProb,
        latencyMs
      }
    } catch (err) {
      if (evalAbort.signal.aborted) {
        return null
      }
      if (err.code === 'ECONNREFUSED' || err.message?.includes('ECONNREFUSED')) {
        if (!this._hasLoggedOffline) {
          logger.warn(`System1Gatekeeper: Decision server offline at ${this.baseURL}. Skipping proactive evaluation.`)
          this._hasLoggedOffline = true
        }
      } else {
        logger.warn(`System1Gatekeeper: Evaluation error: ${err.message}`)
      }
      return null
    } finally {
      this.activeAbortControllers.delete(evalAbort)
    }
  }
}

const gatekeeper = new System1Gatekeeper()
gatekeeper.System1Client = System1Client
gatekeeper.VonClient = System1Client
gatekeeper.noul = noul
module.exports = gatekeeper
