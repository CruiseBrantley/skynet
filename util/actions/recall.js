const agentMemory = require('../AgentMemory')
const logger = require('../../logger')

module.exports = {
  name: 'recall',
  description: 'Retrieves memories, rules, or user preferences from persistent long-term memory by exact key, prefix, or natural-language semantic query (e.g. "Japan trip", "gaming schedule"). If key is omitted, lists all active memories in scope.',
  schema: {
    key: {
      type: 'string',
      description: 'The memory key (e.g. "user.cruise.preference"), prefix (e.g. "user.cruise"), or natural-language search query (e.g. "Osaka travel plans"). Optional: leave empty to list all memories.'
    },
    guildId: {
      type: 'string',
      description: 'Optional Snowflake guild ID to scope server memories to. Use "all" to search across all guilds (e.g. when reviewing server configs in DM).'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const key = (params.key || '').trim()
    const isOwner = (context.userId === process.env.OWNER_ID || context.user?.id === process.env.OWNER_ID)
    const isDM = !channel?.guild && (context.channelId === 'dm' || !context.guildId)
    const effectiveGuildId = params.guildId || context.guildId || channel?.guild?.id || channel?.guildId || (isDM && isOwner ? 'all' : null)

    try {
      if (key) {
        let directValue = agentMemory.get(key, effectiveGuildId)
        if ((directValue === null || directValue === undefined) && (effectiveGuildId === null || isOwner)) {
          directValue = agentMemory.get(key, 'all')
        }

        if (directValue !== null && directValue !== undefined) {
          const entry = agentMemory.getEntry ? agentMemory.getEntry(key) : null
          const entryGuild = entry?.guildId || 'global'
          return {
            success: true,
            key,
            value: directValue,
            guildId: entryGuild,
            ttlDays: entry ? entry.ttlDays : undefined,
            message: `Memory found: "${key}" = "${directValue}"`
          }
        }

        // Search for prefix or substring matches in active memories
        const allMemories = Object.entries(agentMemory.getAll(effectiveGuildId)).map(([k, v]) => ({
          key: k,
          value: v.value,
          updatedAt: v.updatedAt,
          ttlDays: v.ttlDays,
          guildId: v.guildId || 'global'
        }))
        const matching = allMemories.filter(m => m.key.toLowerCase().includes(key.toLowerCase()))

        if (matching.length > 0) {
          return {
            success: true,
            query: key,
            count: matching.length,
            matches: matching,
            message: `Found ${matching.length} matching memories for "${key}".`
          }
        }

        // Semantic vector fallback for natural-language queries across keys & values
        if (typeof agentMemory.semanticSearch === 'function') {
          const channelId = context.channelId || channel?.id || null
          const semanticHits = await agentMemory.semanticSearch(key, effectiveGuildId, {
            channelId,
            topK: 5,
            minScore: 0.40
          }).catch(() => [])

          if (semanticHits.length > 0) {
            return {
              success: true,
              query: key,
              semantic: true,
              count: semanticHits.length,
              matches: semanticHits.map(h => ({
                key: h.key,
                value: h.value,
                similarity: Number(h.score.toFixed(3)),
                guildId: h.entry?.guildId || 'global',
                ttlDays: h.entry?.ttlDays
              })),
              message: `Found ${semanticHits.length} semantically related memories for "${key}".`
            }
          }
        }

        return {
          success: false,
          key,
          error: `No memory found matching key "${key}".`
        }
      }

      // No key provided — return list of active memories
      const memories = Object.entries(agentMemory.getAll(effectiveGuildId)).map(([k, v]) => ({
        key: k,
        value: v.value,
        updatedAt: v.updatedAt,
        ttlDays: v.ttlDays,
        guildId: v.guildId || 'global'
      }))
      return {
        success: true,
        count: memories.length,
        memories,
        message: `Retrieved ${memories.length} memories for current scope.`
      }
    } catch (err) {
      logger.error(`recall failed: ${err.message}`)
      return { success: false, error: `Failed to recall memory: ${err.message}` }
    }
  }
}
