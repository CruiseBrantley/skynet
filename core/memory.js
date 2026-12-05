const fs = require('fs')
const path = require('path')
const logger = require('../logger')

const DATA_DIR = path.join(__dirname, '../data')
const MEMORY_FILE = path.join(DATA_DIR, 'agent_memory.json')

// Max entries before oldest non-permanent entries are pruned
const MAX_ENTRIES = 500

// Key prefixes that are always global (not tied to any guild)
const GLOBAL_PREFIXES = ['user.', 'preference.', 'global.']

// Declarative configuration prefixes strictly immune to cognitive memory decay
const CONFIG_PREFIXES = ['server.proactive.', 'server.config.', 'config.']

// Internal bookkeeping / game-state prefixes hidden from LLM prompt memory summaries
const INTERNAL_SYSTEM_PREFIXES = [
  'proactive.',
  'server.proactive.',
  'server.config.',
  'config.',
  'minesweeper.',
  'self_improvement.'
]

/**
 * Checks if a key represents a deterministic declarative configuration.
 */
function isDeclarativeConfig (key) {
  if (!key || typeof key !== 'string') return false
  return CONFIG_PREFIXES.some(prefix => key.startsWith(prefix))
}

/**
 * Checks if a key is internal system/bookkeeping state that should not clutter LLM prompts.
 */
function isInternalSystemKey (key) {
  if (!key || typeof key !== 'string') return false
  return INTERNAL_SYSTEM_PREFIXES.some(prefix => key.startsWith(prefix))
}

// Access frequency threshold for engram maturation (Microsoft model)
const MATURATION_ACCESS_THRESHOLD = 5

/**
 * Determine the scope of a key based on its prefix.
 * Returns 'global' or 'server'.
 */
function scopeFor (key) {
  for (const prefix of GLOBAL_PREFIXES) {
    if (key.startsWith(prefix)) return 'global'
  }
  return 'server' // server.*, channel.*, behavior.*, or any unknown prefix
}

/**
 * Singleton long-term key/value memory store for the agent.
 * Persisted to local disk at data/agent_memory.json and synced to Firebase.
 * TTL-aware: entries expire after ttlDays. -1 = permanent.
 */
function formatRecordedDate (ts) {
  if (!ts || typeof ts !== 'number') return ''
  try {
    return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  } catch {
    return ''
  }
}

class AgentMemory {
  constructor () {
    this._database = null
    this._syncTimer = null
    this._saveTimer = null
    this._ensureDataDir()
    this._data = this._load()
  }

  /**
   * Initializes Firebase cloud sync for long-term agent memories.
   */
  init (database) {
    this._database = database
    if (!this._database || typeof this._database.ref !== 'function') return

    try {
      const memRef = this._database.ref('agent_memory')
      memRef.once('value').then(snapshot => {
        if (snapshot && typeof snapshot.exists === 'function' && snapshot.exists()) {
          const remoteMem = snapshot.val()
          if (Array.isArray(remoteMem)) {
            for (const item of remoteMem) {
              if (item && item.key && !this._data[item.key]) {
                const { key, ...rest } = item
                this._data[key] = {
                  ...rest,
                  guildId: rest.guildId !== undefined ? rest.guildId : null
                }
              }
            }
            this._saveLocalOnly()
            logger.info(`AgentMemory: Hydrated ${remoteMem.length} memories from Firebase.`)
          } else if (remoteMem && typeof remoteMem === 'object') {
            for (const [k, v] of Object.entries(remoteMem)) {
              if (!this._data[k]) {
                this._data[k] = {
                  ...v,
                  guildId: v.guildId !== undefined ? v.guildId : null
                }
              }
            }
            this._saveLocalOnly()
            logger.info(`AgentMemory: Hydrated ${Object.keys(remoteMem).length} memories from Firebase.`)
          }
        } else if (Object.keys(this._data).length > 0) {
          this._syncRemote()
          logger.info('AgentMemory: Seeded Firebase with initial local memories.')
        }
      }).catch(err => {
        logger.warn(`AgentMemory: Firebase initial sync warning: ${err.message}`)
      })
    } catch (err) {
      logger.warn(`AgentMemory: Failed to setup Firebase sync: ${err.message}`)
    }
  }

  _syncRemote () {
    if (!this._database || typeof this._database.ref !== 'function') return
    if (this._syncTimer) clearTimeout(this._syncTimer)

    this._syncTimer = setTimeout(() => {
      try {
        const list = []
        for (const [k, v] of Object.entries(this._data)) {
          list.push({ key: k, ...v })
        }
        this._database.ref('agent_memory').set(list)
          .then(() => logger.debug('AgentMemory: Successfully synced memories to Firebase.'))
          .catch(e => logger.warn(`AgentMemory: Firebase sync error: ${e.message}`))
      } catch (err) {
        logger.warn(`AgentMemory: Failed to dispatch Firebase sync: ${err.message}`)
      }
    }, 500)
    if (this._syncTimer.unref) this._syncTimer.unref()
  }

  _ensureDataDir () {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true })
    }
  }

  _load () {
    try {
      if (fs.existsSync(MEMORY_FILE)) {
        return JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'))
      }
    } catch (e) {
      logger.warn(`AgentMemory: Failed to load memory file, starting fresh: ${e.message}`)
    }
    return {}
  }

  _saveLocalOnly () {
    if (process.env.NODE_ENV === 'test') return
    try {
      fs.writeFileSync(MEMORY_FILE, JSON.stringify(this._data, null, 2))
    } catch (e) {
      logger.error(`AgentMemory: Failed to save memory: ${e.message}`)
    }
  }

  _save () {
    this._saveLocalOnly()
    this._syncRemote()
  }

  _scheduleSave () {
    if (process.env.NODE_ENV === 'test') return
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this._save()
    }, 2000)
    if (this._saveTimer.unref) this._saveTimer.unref()
  }

  /**
   * Remove any entries whose TTL has expired.
   * Excludes declarative configs and permanent engrams.
   * Anchors expiry to the latest access or update (Microsoft reconsolidation).
   */
  _pruneExpired () {
    const now = Date.now()
    let pruned = 0
    for (const [key, entry] of Object.entries(this._data)) {
      if (isDeclarativeConfig(key) || entry.ttlDays === -1) continue
      if (entry.ttlDays > 0) {
        const anchorTime = Math.max(entry.lastAccessedAt || 0, entry.updatedAt || 0)
        const expiresAt = anchorTime + (entry.ttlDays * 86400 * 1000)
        if (now > expiresAt) {
          delete this._data[key]
          pruned++
        }
      }
    }
    if (pruned > 0) {
      logger.info(`AgentMemory: Pruned ${pruned} expired entries.`)
    }
  }

  /**
   * When we exceed MAX_ENTRIES, evict oldest non-permanent, least recently accessed entries first.
   */
  _pruneOldest () {
    const entries = Object.entries(this._data)
    if (entries.length <= MAX_ENTRIES) return

    const evictable = entries
      .filter(([k, e]) => e.ttlDays !== -1 && !isDeclarativeConfig(k))
      .sort((a, b) => {
        const timeA = a[1].lastAccessedAt || a[1].updatedAt || 0
        const timeB = b[1].lastAccessedAt || b[1].updatedAt || 0
        return timeA - timeB
      })

    const toRemove = entries.length - MAX_ENTRIES
    for (let i = 0; i < toRemove && i < evictable.length; i++) {
      delete this._data[evictable[i][0]]
    }
    logger.info(`AgentMemory: Evicted ${Math.min(toRemove, evictable.length)} oldest unaccessed entries to stay under MAX_ENTRIES.`)
  }

  /**
   * Store a value under a key.
   */
  set (key, value, ttlDays = 30, guildId = null, channelId = null) {
    const scope = scopeFor(key)
    const entryGuildId = scope === 'global' ? null : (guildId || null)
    const entryChannelId = scope === 'global' ? null : (channelId || null)
    let storedValue
    if (typeof value === 'object' && value !== null) {
      try {
        storedValue = JSON.stringify(value)
      } catch (_) {
        storedValue = String(value)
      }
    } else {
      storedValue = String(value)
    }

    const now = Date.now()
    const existing = this._data[key]
    this._data[key] = {
      value: storedValue,
      updatedAt: now,
      lastAccessedAt: now,
      accessCount: existing?.accessCount !== undefined ? existing.accessCount : 0,
      ttlDays,
      guildId: entryGuildId, // null = global, string = server-specific
      ...(entryChannelId ? { channelId: entryChannelId } : {})
    }
    this._pruneExpired()
    this._pruneOldest()
    this._save()
    const scopeLabel = entryChannelId
      ? `guild:${entryGuildId || 'none'}/ch:${entryChannelId}`
      : (entryGuildId ? `guild:${entryGuildId}` : 'global')
    const ttlLabel = ttlDays === -1
      ? 'permanent'
      : ttlDays < 1
        ? `${Math.round(ttlDays * 24 * 60)}m`
        : `${+ttlDays.toFixed(4)} days`
    logger.info(`AgentMemory: Stored "${key}" [${scopeLabel}] (TTL: ${ttlLabel})`)

    if (!isInternalSystemKey(key) && process.env.NODE_ENV !== 'test') {
      try {
        const memoryEmbeddings = require('../util/MemoryEmbeddings')
        memoryEmbeddings.upsert(key, storedValue).catch(() => {})
      } catch (_) {}
    }

    return true
  }

  /**
   * Retrieve the value for a key, respecting scope.
   */
  get (key, guildId = null) {
    this._pruneExpired()
    const entry = this._data[key]
    if (!entry) return null
    if (guildId !== 'all' && entry.guildId !== null && entry.guildId !== guildId) return null

    // Track access metrics (reconsolidation upon retrieval)
    entry.lastAccessedAt = Date.now()
    entry.accessCount = (entry.accessCount || 0) + 1

    // Microsoft Engram Maturation:
    // If a non-permanent cognitive entry is accessed repeatedly across sessions,
    // mature it to permanent (-1 TTL).
    if (entry.ttlDays > 0 && entry.accessCount >= MATURATION_ACCESS_THRESHOLD && !isDeclarativeConfig(key)) {
      entry.ttlDays = -1
      entry.matured = true
      logger.info(`AgentMemory: Engram "${key}" matured with ${entry.accessCount} accesses -> upgraded to permanent.`)
    }

    this._scheduleSave()

    if (typeof entry.value === 'string' && (entry.value.startsWith('{') || entry.value.startsWith('['))) {
      try {
        return JSON.parse(entry.value)
      } catch (_) {
        return entry.value
      }
    }
    return entry.value
  }

  /**
   * Updates access metrics without necessarily returning the deserialized value.
   */
  touch (key) {
    const entry = this._data[key]
    if (entry) {
      entry.lastAccessedAt = Date.now()
      entry.accessCount = (entry.accessCount || 0) + 1
      this._scheduleSave()
    }
  }

  /**
   * Retrieve the full raw entry (including ttlDays and guildId) for a key.
   */
  getEntry (key) {
    this._pruneExpired()
    return this._data[key] || null
  }

  /**
   * Delete a key from memory.
   */
  delete (key) {
    if (this._data[key]) {
      delete this._data[key]
      this._save()
      try {
        const memoryEmbeddings = require('../util/MemoryEmbeddings')
        memoryEmbeddings.remove(key)
      } catch (_) {}
      logger.info(`AgentMemory: Deleted "${key}"`)
      return true
    }
    return false
  }

  /**
   * Semantic vector recall across all memories visible in the given guild/channel scope.
   * Automatically touches matched entries so frequently recalled memories mature into permanent engrams.
   */
  async semanticSearch (query, guildId = null, { channelId = null, topK = 5, minScore = 0.45, excludeKeys = null } = {}) {
    this._pruneExpired()
    const cleanQuery = String(query || '').trim()
    if (!cleanQuery) return []

    const visible = {}
    for (const [key, e] of Object.entries(this._data)) {
      if (isInternalSystemKey(key)) continue
      if (guildId !== 'all' && e.guildId !== null && e.guildId !== undefined && e.guildId !== guildId) continue
      if (e.channelId && guildId !== 'all' && e.channelId !== channelId) continue
      visible[key] = e
    }

    if (Object.keys(visible).length === 0) return []

    const memoryEmbeddings = require('../util/MemoryEmbeddings')
    const hits = await memoryEmbeddings.semanticSearch(cleanQuery, visible, { topK, minScore, excludeKeys })
    for (const hit of hits) {
      this.touch(hit.key)
    }
    return hits
  }

  /**
   * Returns a compact, structured summary of memory visible in the current context.
   * Supports optional channel/thread scoping, active-participant filtering, and internal-key exclusion.
   */
  getSummary (guildId = null, maxChars = 8000, options = {}) {
    this._pruneExpired()
    const {
      channelId = null,
      activeUsers = null,
      includeInternal = false
    } = (options && typeof options === 'object') ? options : {}

    const activeUserSet = Array.isArray(activeUsers) && activeUsers.length > 0
      ? new Set(
        activeUsers.flatMap(u => {
          const clean = String(u || '').toLowerCase().replace(/^@/, '').trim()
          if (!clean) return []
          const slug = clean.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
          return slug && slug !== clean ? [clean, slug] : [clean]
        })
      )
      : null

    const entries = Object.entries(this._data).filter(([key, e]) => {
      if (!includeInternal && isInternalSystemKey(key)) return false

      // Guild visibility
      if (guildId !== 'all' && e.guildId !== null && e.guildId !== undefined && e.guildId !== guildId) {
        return false
      }

      // Channel / Thread visibility: channel-scoped entries only surface in their own channel/thread
      if (e.channelId && guildId !== 'all' && e.channelId !== channelId) {
        return false
      }

      // Active participant filtering for user.<subject>.* entries (prevents global user tone bleed)
      if (activeUserSet && key.startsWith('user.')) {
        const parts = key.split('.')
        if (parts.length >= 3) {
          const subject = parts[1].toLowerCase()
          if (!activeUserSet.has(subject)) return false
        }
      }

      return true
    })
    if (entries.length === 0) return null

    const formatLine = ([k, v]) => {
      const valStr = (typeof v.value === 'object' && v.value !== null) ? JSON.stringify(v.value) : v.value
      const dateStr = !isDeclarativeConfig(k) ? formatRecordedDate(v.updatedAt) : ''
      return dateStr ? `- ${k}: ${valStr} [recorded ${dateStr}]` : `- ${k}: ${valStr}`
    }

    const sortByRecency = (a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)

    const channelScoped = entries
      .filter(([k, e]) => (e.channelId && e.channelId === channelId) || (channelId && (k.startsWith(`thread.${channelId}.`) || k.startsWith(`channel.${channelId}.`))))
      .sort(sortByRecency)

    const channelKeySet = new Set(channelScoped.map(([k]) => k))
    const participantEntries = entries
      .filter(([k]) => !channelKeySet.has(k) && k.startsWith('user.'))
      .sort(sortByRecency)

    const otherEntries = entries
      .filter(([k]) => !channelKeySet.has(k) && !k.startsWith('user.'))
      .sort(sortByRecency)

    const sections = []
    if (channelScoped.length > 0) {
      sections.push('[ACTIVE THREAD / CHANNEL MEMORY]\n' + channelScoped.map(formatLine).join('\n'))
    }
    if (participantEntries.length > 0) {
      sections.push('[ACTIVE PARTICIPANTS]\n' + participantEntries.map(formatLine).join('\n'))
    }
    if (otherEntries.length > 0) {
      sections.push('[SERVER RULES, LESSONS & KNOWLEDGE]\n' + otherEntries.map(formatLine).join('\n'))
    }

    let summary = sections.join('\n\n')
    if (summary.length > maxChars) {
      summary = summary.substring(0, maxChars) + '\n...(truncated)'
    }
    return summary
  }

  /**
   * Returns the raw data map, optionally filtered by guildId visibility.
   */
  getAll (guildId = null) {
    this._pruneExpired()
    if (guildId === 'all' || guildId === undefined) return { ...this._data }
    return Object.fromEntries(
      Object.entries(this._data).filter(([, e]) =>
        e.guildId === null || e.guildId === undefined || e.guildId === guildId
      )
    )
  }

  /**
   * Returns total number of stored entries.
   */
  size () {
    return Object.keys(this._data).length
  }
}

const memoryInstance = new AgentMemory()
memoryInstance.isDeclarativeConfig = isDeclarativeConfig
memoryInstance.isInternalSystemKey = isInternalSystemKey
memoryInstance.formatRecordedDate = formatRecordedDate
memoryInstance.MATURATION_ACCESS_THRESHOLD = MATURATION_ACCESS_THRESHOLD

module.exports = memoryInstance
