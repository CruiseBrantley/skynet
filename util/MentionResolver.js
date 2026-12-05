const fs = require('fs')
const path = require('path')
const logger = require('../logger')

class MentionResolver {
  constructor () {
    this.filePath = path.join(__dirname, '../data/mentions.json')
    this.mentionMap = {} // { guildId: { name: id } }
    this.load()
  }

  load () {
    try {
      if (fs.existsSync(this.filePath)) {
        this.mentionMap = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
      }
    } catch (e) {
      logger.error(`Failed to load mentions.json: ${e.message}`)
    }
  }

  save () {
    try {
      fs.writeFileSync(this.filePath, JSON.stringify(this.mentionMap, null, 2))
    } catch (e) {
      logger.error(`Failed to save mentions.json: ${e.message}`)
    }
  }

  /**
   * Records a username/nickname to ID mapping for a specific guild.
   * @param {string} name
   * @param {string} id
   * @param {string} guildId
   */
  record (name, id, guildId) {
    if (!name || !id || !guildId) return
    const botName = (process.env.BOT_NAME || 'skynet').toLowerCase()
    if (name.toLowerCase() === 'skynet' || name.toLowerCase() === botName) return
    if (!this.mentionMap[guildId]) this.mentionMap[guildId] = {}

    const lowerName = name.toLowerCase()
    let changed = false
    if (this.mentionMap[guildId][lowerName] !== id) {
      this.mentionMap[guildId][lowerName] = id
      changed = true
    }

    // Strip parenthetical notes, e.g. "xayde (his/him/god)" -> "xayde"
    const cleanParenthesis = name.replace(/\s*\(.*?\)\s*/g, ' ').trim()

    // Also handle comma-separated notes or suffixes, e.g. "dr. sean, phbee." -> "dr. sean"
    const cleanComma = cleanParenthesis.split(',')[0].trim()

    // Also handle trailing punctuation / dots, e.g. "candiiz." -> "candiiz"
    const cleanDots = name.replace(/\.+$/, '').trim()

    const cleanNames = [cleanParenthesis, cleanComma, cleanDots].filter(n => n && n.length > 0 && n.toLowerCase() !== lowerName)

    for (const cName of cleanNames) {
      const lowerClean = cName.toLowerCase()
      if (this.mentionMap[guildId][lowerClean] !== id) {
        this.mentionMap[guildId][lowerClean] = id
        changed = true
      }
    }

    if (changed) {
      this.save()
    }
  }

  /**
   * Helper to record all identifiable names for a Discord user/member:
   * username, globalName, displayName, and nickname.
   */
  recordUser (user, member, guildId) {
    if (!user || !guildId) return
    const id = user.id || member?.id
    if (!id) return
    if (user.username) this.record(user.username, id, guildId)
    if (user.globalName) this.record(user.globalName, id, guildId)
    if (member?.displayName) this.record(member.displayName, id, guildId)
    if (member?.nickname) this.record(member.nickname, id, guildId)
  }

  /**
   * Resolves all @usernames in the text to Discord mentions using the stored map for a guild.
   * @param {string} text
   * @param {string} guildId
   * @returns {string} resolved text
   */
  resolve (text, guildId) {
    if (!text || !guildId || !this.mentionMap[guildId]) return text
    let resolved = text

    // Sort keys by length descending to prevent partial matches
    const names = Object.keys(this.mentionMap[guildId]).sort((a, b) => b.length - a.length)
    const botName = (process.env.BOT_NAME || 'skynet').toLowerCase()

    for (const name of names) {
      if (name.toLowerCase() === 'skynet' || name.toLowerCase() === botName) continue
      try {
        const id = this.mentionMap[guildId][name]
        const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const regex = new RegExp(`@${escapedName}(?![\\w])`, 'gi')
        resolved = resolved.replace(regex, `<@${id}>`)
      } catch (err) {
        logger.error(`Failed to resolve mention for name "${name}" in guild ${guildId}: ${err.message}`)
      }
    }
    return resolved
  }

  /**
   * Replaces raw Discord mentions <@ID> or <@!ID> in text with human-readable @username
   * using the stored mapping or discord client cache when available.
   * @param {string} text
   * @param {string} [guildId]
   * @param {object} [client]
   * @returns {string} text with mentions converted to @username
   */
  unresolve (text, guildId, client) {
    if (!text || typeof text !== 'string') return text
    return text.replace(/<@!?(\d+)>/g, (match, id) => {
      // 1. Try Discord client member/user cache first if provided (preferring human display names)
      if (client) {
        if (guildId && client.guilds?.cache?.has(guildId)) {
          const guild = client.guilds.cache.get(guildId)
          const member = guild.members?.cache?.get(id)
          if (member?.displayName) return `@${member.displayName}`
        }
        if (client.users?.cache?.has(id)) {
          const user = client.users.cache.get(id)
          const name = user.displayName || user.globalName || user.username
          if (name) return `@${name}`
        }
      }
      // 2. Try guild-specific mention map
      if (guildId && this.mentionMap[guildId]) {
        for (const [name, storedId] of Object.entries(this.mentionMap[guildId])) {
          if (storedId === id) return `@${name}`
        }
      }
      // 3. Fallback to any known guild in mention map
      for (const map of Object.values(this.mentionMap)) {
        if (map && typeof map === 'object') {
          for (const [name, storedId] of Object.entries(map)) {
            if (storedId === id) return `@${name}`
          }
        }
      }
      return match
    })
  }
}

module.exports = new MentionResolver()
