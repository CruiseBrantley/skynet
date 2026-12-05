const { jsonrepair } = require('jsonrepair')
const logger = require('../../logger')

const DISTILL_THRESHOLD = 0.58
const AMBIENT_COOLDOWN_MS = 60 * 1000
const _lastAmbientByChannel = new Map()

function slugify (str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
}

function getExistingUserFactsBlock (agentMemory, guildId, userName) {
  const userSlug = slugify(userName)
  if (!userSlug || typeof agentMemory.getAll !== 'function') return ''
  const prefix = `user.${userSlug}.`
  const all = agentMemory.getAll(guildId)
  const lines = Object.entries(all)
    .filter(([k]) => k.startsWith(prefix))
    .map(([k, e]) => `- ${k}: ${typeof e.value === 'object' ? JSON.stringify(e.value) : e.value}`)
  return lines.length > 0 ? lines.join('\n') : ''
}

/**
 * System-1-gated background memory distillation.
 * Evaluates a completed turn with System 1 (nimble); only when high-signal
 * context, user facts, corrections, or server events occurred does it run a
 * lightweight non-thinking LLM pass to update scoped AgentMemory entries.
 */
async function distillTurn ({
  userPrompt = '',
  assistantReply = '',
  recentMessages = [],
  guildId = null,
  channelId = null,
  channelName = '',
  isThread = false,
  userName = '',
  system1Client = null,
  queryOllamaFn = null,
  memory = null
} = {}) {
  const cleanUser = String(userPrompt || '').trim()
  const cleanReply = String(assistantReply || '').trim()
  if (!cleanUser || !cleanReply) {
    return { distilled: false, reason: 'empty_exchange' }
  }

  const s1 = system1Client || require('../System1Gatekeeper')?.client
  if (!s1 || typeof s1.systemOne !== 'function') {
    return { distilled: false, reason: 'system1_unavailable' }
  }

  const recentSnippet = (recentMessages || [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-4)
    .map(m => `${m.role === 'assistant' ? 'Skynet' : 'User'}: ${m.content.slice(0, 220)}`)
    .join('\n')

  const gateState = `[CHANNEL]: ${isThread ? `Thread "${channelName || channelId}"` : `#${channelName || channelId || 'DM'}`}\n` +
    (userName ? `[SPEAKER]: @${userName}\n` : '') +
    (recentSnippet ? `[RECENT CONTEXT]:\n${recentSnippet}\n\n` : '') +
    `[LATEST EXCHANGE]:\nUser: ${cleanUser.slice(0, 600)}\nSkynet: ${cleanReply.slice(0, 600)}`

  let scores = {}
  try {
    const gateRes = await s1.systemOne({
      state: gateState,
      timeout: 25000,
      questions: {
        has_thread_context: {
          type: 'noul',
          instructions: 'Did this exchange establish or update an important decision, technical/group fact, ongoing topic, or distinct tone/style anchor worth preserving for this thread or channel?'
        },
        has_user_fact: {
          type: 'noul',
          instructions: 'Did a user reveal a personal fact, preference, travel/life event, game/show/hobby, project, schedule, hardware/class detail, or communication/tone preference worth remembering about them?'
        },
        has_user_correction: {
          type: 'noul',
          instructions: 'Did a user correct Skynet\'s behavior, factual mistake, or style in a way that should be saved as a lesson so Skynet does not repeat the mistake?'
        },
        has_server_event: {
          type: 'noul',
          instructions: 'Did a notable server-wide plan, event, or group decision occur that is worth remembering across channels?'
        }
      }
    })

    scores = {
      has_thread_context: gateRes?.answers?.has_thread_context?.noul ?? 0,
      has_user_fact: gateRes?.answers?.has_user_fact?.noul ?? 0,
      has_user_correction: gateRes?.answers?.has_user_correction?.noul ?? 0,
      has_server_event: gateRes?.answers?.has_server_event?.noul ?? 0
    }
  } catch (err) {
    logger.warn(`MemoryDistiller: System 1 gate failed: ${err.message}`)
    return { distilled: false, reason: 'gate_error' }
  }

  const triggered = Object.entries(scores).filter(([, prob]) => prob >= DISTILL_THRESHOLD).map(([k]) => k)
  if (triggered.length === 0) {
    return { distilled: false, reason: 'below_threshold', scores }
  }

  logger.info(`MemoryDistiller: Gate triggered [${triggered.join(', ')}] in ${channelName || channelId || 'DM'}`)

  const agentMemory = memory || require('../AgentMemory')
  const queryFn = queryOllamaFn || require('../ollama').queryOllama

  const contextKey = channelId ? `${isThread ? 'thread' : 'channel'}.${channelId}.context` : null
  const existingThreadContext = contextKey ? agentMemory.get(contextKey, guildId) : null
  const existingServerTopics = guildId ? agentMemory.get('server.recent_topics', guildId) : null
  const existingUserFacts = getExistingUserFactsBlock(agentMemory, guildId, userName)

  const todayStr = new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
  const prompt = `Extract ONLY high-signal, durable memory updates from this Discord exchange. Do NOT store fleeting chatter, jokes, or redundant trivia.
CURRENT DATE: ${todayStr}

DEDUPLICATION, TEMPORAL & TTL RULES:
- If a user fact is ALREADY captured in EXISTING USER FACTS, either omit it or reuse that EXACT topic slug to update it. NEVER invent a synonym key (e.g. do not create coaching_preferences if coaching_focus already covers it).
- Always resolve relative time references ("tomorrow", "next Friday", "this weekend", "yesterday") into absolute dates using CURRENT DATE so memories remain accurate weeks later.
- Set "permanent": true ONLY for enduring identity/traits (preferred name, location, timezone, OS/hardware, communication/tone preference, long-term main game/class). Set "permanent": false (30-day rolling TTL) for current goals, sessions, or temporary projects.

TRIGGERED CATEGORIES: ${triggered.join(', ')}
${existingThreadContext ? `EXISTING THREAD/CHANNEL CONTEXT:\n${existingThreadContext}\n` : ''}${existingUserFacts ? `EXISTING USER FACTS:\n${existingUserFacts}\n` : ''}${existingServerTopics ? `EXISTING SERVER RECENT TOPICS:\n${existingServerTopics}\n` : ''}
EXCHANGE:
${gateState}

Return ONLY a single valid JSON object matching this schema (omit or set null/[] for categories with nothing worth saving):
{
  "thread_context": "Updated concise 1-3 sentence working summary merging prior context with new decisions, key facts, open questions, and established tone/vibe (or null)",
  "user_facts": [
    { "user": "lowercase_username", "topic": "short_snake_slug", "value": "concise durable fact or tone preference", "permanent": false }
  ],
  "lessons": [
    { "slug": "short_snake_slug", "value": "concise behavioral/factual correction for Skynet", "scope": "channel" }
  ],
  "server_event": "Concise 1-sentence update for cross-channel server awareness (or null)"
}`

  let parsed = null
  try {
    const res = await queryFn('/api/generate', { prompt, think: false, format: 'json' }, 0, null, { preferSecondary: true })
    const raw = (res?.response || res?.message?.content || '').trim()
    if (!raw) return { distilled: false, reason: 'empty_extraction', scores }
    const firstBrace = raw.indexOf('{')
    const lastBrace = raw.lastIndexOf('}')
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      return { distilled: false, reason: 'invalid_json', scores }
    }
    parsed = JSON.parse(jsonrepair(raw.substring(firstBrace, lastBrace + 1)))
  } catch (err) {
    logger.warn(`MemoryDistiller: Extraction failed: ${err.message}`)
    return { distilled: false, reason: 'extraction_error', scores }
  }

  const written = []

  if (triggered.includes('has_thread_context') && contextKey && typeof parsed.thread_context === 'string' && parsed.thread_context.trim().length > 10) {
    agentMemory.set(contextKey, parsed.thread_context.trim().slice(0, 600), 7, guildId, channelId)
    written.push(contextKey)
  }

  if (triggered.includes('has_user_fact') && Array.isArray(parsed.user_facts)) {
    for (const fact of parsed.user_facts.slice(0, 3)) {
      const userSlug = slugify(fact?.user || userName)
      const topicSlug = slugify(fact?.topic)
      const val = typeof fact?.value === 'string' ? fact.value.trim() : ''
      if (!userSlug || !topicSlug || val.length < 2) continue
      const key = `user.${userSlug}.${topicSlug}`
      const ttl = fact.permanent === false ? 30 : -1
      agentMemory.set(key, val.slice(0, 300), ttl, null, null)
      written.push(key)
    }
  }

  if (triggered.includes('has_user_correction') && Array.isArray(parsed.lessons)) {
    for (const lesson of parsed.lessons.slice(0, 2)) {
      const slug = slugify(lesson?.slug)
      const val = typeof lesson?.value === 'string' ? lesson.value.trim() : ''
      if (!slug || val.length < 5) continue
      const isChannelScoped = lesson.scope === 'channel' && Boolean(channelId)
      const key = isChannelScoped ? `channel.${channelId}.lesson_${slug}` : `lesson.${slug}`
      agentMemory.set(key, val.slice(0, 300), 30, guildId, isChannelScoped ? channelId : null)
      written.push(key)
    }
  }

  if (triggered.includes('has_server_event') && guildId && typeof parsed.server_event === 'string' && parsed.server_event.trim().length > 10) {
    const newEvent = parsed.server_event.trim().slice(0, 240)
    const combined = existingServerTopics
      ? `${existingServerTopics}\n• ${newEvent}`.slice(-900)
      : `• ${newEvent}`
    agentMemory.set('server.recent_topics', combined, 7, guildId, null)
    written.push('server.recent_topics')
  }

  if (written.length > 0) {
    logger.info(`MemoryDistiller: Persisted ${written.length} memory update(s): ${written.join(', ')}`)
  }

  return { distilled: written.length > 0, written, scores }
}

/**
 * Ambient memory extraction triggered directly by System1Gatekeeper when
 * worth_remembering >= threshold on regular server chat (no @Skynet mention needed).
 */
async function distillAmbientMessage ({
  evaluationState = '',
  guildId = null,
  channelId = null,
  channelName = '',
  isThread = false,
  userName = '',
  queryOllamaFn = null,
  memory = null
} = {}) {
  const cleanState = String(evaluationState || '').trim()
  if (!cleanState) return { distilled: false, reason: 'empty_state' }

  const agentMemory = memory || require('../AgentMemory')
  const queryFn = queryOllamaFn || require('../ollama').queryOllama

  const contextKey = channelId ? `${isThread ? 'thread' : 'channel'}.${channelId}.context` : null
  const existingThreadContext = contextKey ? agentMemory.get(contextKey, guildId) : null
  const existingServerTopics = guildId ? agentMemory.get('server.recent_topics', guildId) : null
  const existingUserFacts = getExistingUserFactsBlock(agentMemory, guildId, userName)

  const todayStr = new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
  const prompt = `You are passively observing Discord chat in ${isThread ? `thread "${channelName || channelId}"` : `#${channelName || channelId || 'chat'}`}.
CURRENT DATE: ${todayStr}
Extract high-signal personal facts, travel/life events, games/shows/hobbies, schedules, ongoing projects, preferences, thread decisions, or notable server plans. Ignore fleeting banter/memes.
Prefer specific atomic "user_facts" entries (one per distinct fact/trip/game/project) over dumping personal facts only into "thread_context".

DEDUPLICATION, TEMPORAL & TTL RULES:
- If a user fact is ALREADY captured in EXISTING USER FACTS, either omit it or reuse that EXACT topic slug to update it. NEVER invent a synonym key.
- Always resolve relative time references ("tomorrow", "next Friday", "this weekend", "yesterday") into absolute dates using CURRENT DATE so memories remain accurate weeks later.
- Set "permanent": true ONLY for enduring identity/traits (preferred name, location, timezone, OS/hardware, communication/tone preference, long-term main game/class). Set "permanent": false (30-day rolling TTL) for current goals, sessions, or temporary projects.
${existingThreadContext ? `\nEXISTING THREAD/CHANNEL CONTEXT:\n${existingThreadContext}\n` : ''}${existingUserFacts ? `\nEXISTING USER FACTS:\n${existingUserFacts}\n` : ''}${existingServerTopics ? `\nEXISTING SERVER RECENT TOPICS:\n${existingServerTopics}\n` : ''}
OBSERVED CHAT:
${cleanState.slice(0, 1400)}

Return ONLY a single valid JSON object (set null/[] if nothing is genuinely worth persisting):
{
  "thread_context": "Updated concise 1-3 sentence summary of thread/channel premise, key facts, and tone (or null)",
  "user_facts": [
    { "user": "lowercase_username", "topic": "short_snake_slug", "value": "concise durable fact or preference", "permanent": false }
  ],
  "server_event": "Concise 1-sentence notable server-wide plan or event (or null)"
}`

  let parsed = null
  try {
    const res = await queryFn('/api/generate', { prompt, think: false, format: 'json' }, 0, null, { preferSecondary: true })
    const raw = (res?.response || res?.message?.content || '').trim()
    const firstBrace = raw.indexOf('{')
    const lastBrace = raw.lastIndexOf('}')
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      return { distilled: false, reason: 'invalid_json' }
    }
    parsed = JSON.parse(jsonrepair(raw.substring(firstBrace, lastBrace + 1)))
  } catch (err) {
    logger.warn(`MemoryDistiller: Ambient extraction failed: ${err.message}`)
    return { distilled: false, reason: 'extraction_error' }
  }

  const written = []

  if (contextKey && typeof parsed.thread_context === 'string' && parsed.thread_context.trim().length > 10) {
    agentMemory.set(contextKey, parsed.thread_context.trim().slice(0, 600), 7, guildId, channelId)
    written.push(contextKey)
  }

  if (Array.isArray(parsed.user_facts)) {
    for (const fact of parsed.user_facts.slice(0, 2)) {
      const userSlug = slugify(fact?.user || userName)
      const topicSlug = slugify(fact?.topic)
      const val = typeof fact?.value === 'string' ? fact.value.trim() : ''
      if (!userSlug || !topicSlug || val.length < 2) continue
      const key = `user.${userSlug}.${topicSlug}`
      const ttl = fact.permanent === false ? 30 : -1
      agentMemory.set(key, val.slice(0, 300), ttl, null, null)
      written.push(key)
    }
  }

  if (guildId && typeof parsed.server_event === 'string' && parsed.server_event.trim().length > 10) {
    const newEvent = parsed.server_event.trim().slice(0, 240)
    const combined = existingServerTopics
      ? `${existingServerTopics}\n• ${newEvent}`.slice(-900)
      : `• ${newEvent}`
    agentMemory.set('server.recent_topics', combined, 7, guildId, null)
    written.push('server.recent_topics')
  }

  if (written.length > 0) {
    logger.info(`MemoryDistiller: Ambient capture persisted ${written.length} memory update(s): ${written.join(', ')}`)
  }

  return { distilled: written.length > 0, written }
}

/**
 * Non-blocking fire-and-forget wrapper for ambient passive memory capture.
 */
function distillAmbientMessageAsync (opts) {
  if (process.env.NODE_ENV === 'test') return
  const chKey = opts?.channelId || 'global'
  const now = Date.now()
  const lastRun = _lastAmbientByChannel.get(chKey) || 0
  if (now - lastRun < AMBIENT_COOLDOWN_MS) return
  _lastAmbientByChannel.set(chKey, now)

  setImmediate(() => {
    distillAmbientMessage(opts).catch(err => {
      logger.warn(`MemoryDistiller: Ambient background distillation error: ${err.message}`)
    })
  })
}

/**
 * Non-blocking fire-and-forget wrapper called after a turn completes.
 */
function distillTurnAsync (opts) {
  if (process.env.NODE_ENV === 'test') return
  setImmediate(() => {
    distillTurn(opts).catch(err => {
      logger.warn(`MemoryDistiller: Background distillation error: ${err.message}`)
    })
  })
}

module.exports = {
  distillTurn,
  distillTurnAsync,
  distillAmbientMessage,
  distillAmbientMessageAsync,
  DISTILL_THRESHOLD
}
