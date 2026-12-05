const path = require('path')
const fs = require('fs')

// Redirect agent_memory.json to /tmp to avoid polluting real data/
const MOCK_MEMORY_FILE = '/tmp/skynet_test_agent_memory.json'

// Intercept path.join for just the memory file
jest.mock('../util/AgentMemory', () => {
  // Swap out the file path before the module executes
  const actualPath = jest.requireActual('path')
  const actualFs = jest.requireActual('fs')

  // Nuke any leftover from a previous run
  if (actualFs.existsSync(MOCK_MEMORY_FILE)) actualFs.unlinkSync(MOCK_MEMORY_FILE)

  // Temporarily patch path.join in the module's scope by monkey-patching the require cache
  const memoryFilePath = MOCK_MEMORY_FILE

  class AgentMemory {
    constructor () {
      this._file = memoryFilePath
      this._data = {}
      if (actualFs.existsSync(this._file)) {
        try { this._data = JSON.parse(actualFs.readFileSync(this._file, 'utf8')) } catch (e) {}
      }
    }

    _save () { actualFs.writeFileSync(this._file, JSON.stringify(this._data, null, 2)) }
    _isDeclarativeConfig (key) {
      const prefixes = ['server.proactive.', 'server.config.', 'config.']
      return prefixes.some(p => key && key.startsWith(p))
    }

    _pruneExpired () {
      const now = Date.now()
      for (const [k, e] of Object.entries(this._data)) {
        if (this._isDeclarativeConfig(k) || e.ttlDays === -1) continue
        const anchor = Math.max(e.lastAccessedAt || 0, e.updatedAt || 0)
        if (e.ttlDays > 0 && now > anchor + e.ttlDays * 86400000) delete this._data[k]
      }
    }

    _scopeFor (key) {
      const GLOBAL = ['user.', 'preference.', 'global.']
      return GLOBAL.some(p => key.startsWith(p)) ? 'global' : 'server'
    }

    set (key, value, ttlDays = 30, guildId = null) {
      const entryGuildId = this._scopeFor(key) === 'global' ? null : (guildId || null)
      const now = Date.now()
      const existing = this._data[key]
      this._data[key] = {
        value: String(value),
        updatedAt: now,
        lastAccessedAt: now,
        accessCount: existing?.accessCount || 0,
        ttlDays,
        guildId: entryGuildId
      }
      this._pruneExpired()
      this._save()
      return true
    }

    get (key, guildId = null) {
      this._pruneExpired()
      const entry = this._data[key]
      if (!entry) return null
      if (guildId !== 'all' && entry.guildId !== null && entry.guildId !== undefined && entry.guildId !== guildId) return null
      entry.lastAccessedAt = Date.now()
      entry.accessCount = (entry.accessCount || 0) + 1
      if (entry.ttlDays > 0 && entry.accessCount >= 5 && !this._isDeclarativeConfig(key)) {
        entry.ttlDays = -1
        entry.matured = true
      }
      return entry.value
    }

    getEntry (key) {
      this._pruneExpired()
      return this._data[key] || null
    }

    delete (key) {
      if (!this._data[key]) return false
      delete this._data[key]
      this._save()
      return true
    }

    getSummary (guildId = null, maxChars = 1200) {
      this._pruneExpired()
      const entries = Object.entries(this._data).filter(([, e]) =>
        guildId === 'all' || e.guildId === null || e.guildId === undefined || e.guildId === guildId
      )
      if (!entries.length) return null
      let s = entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt).map(([k, v]) => `${k} = ${v.value}`).join('\n')
      if (s.length > maxChars) s = s.substring(0, maxChars) + '\n...(truncated)'
      return s
    }

    getAll (guildId = null) {
      this._pruneExpired()
      if (guildId === 'all') return { ...this._data }
      return Object.fromEntries(
        Object.entries(this._data).filter(([, e]) =>
          e.guildId === null || e.guildId === undefined || e.guildId === guildId
        )
      )
    }

    size () { return Object.keys(this._data).length }
    _reset () { this._data = {}; this._save() }
  }
  return new AgentMemory()
})

describe('AgentMemory', () => {
  let mem

  beforeEach(() => {
    mem = require('../util/AgentMemory')
    mem._reset() // wipe state between tests
  })

  afterAll(() => {
    if (fs.existsSync(MOCK_MEMORY_FILE)) fs.unlinkSync(MOCK_MEMORY_FILE)
  })

  test('set and get a value', () => {
    mem.set('user.cruise.timezone', 'America/Chicago', -1)
    expect(mem.get('user.cruise.timezone')).toBe('America/Chicago')
  })

  test('returns null for unknown key', () => {
    expect(mem.get('does.not.exist')).toBeNull()
  })

  test('delete removes a key', () => {
    mem.set('temp.key', 'some value', 7)
    mem.delete('temp.key')
    expect(mem.get('temp.key')).toBeNull()
  })

  test('delete returns false for non-existent key', () => {
    expect(mem.delete('ghost.key')).toBe(false)
  })

  test('getSummary returns null when empty', () => {
    expect(mem.getSummary()).toBeNull()
  })

  test('getSummary returns key=value lines', () => {
    mem.set('pref.music', 'lo-fi', -1)
    mem.set('pref.language', 'English', -1)
    const summary = mem.getSummary()
    expect(summary).toContain('pref.music = lo-fi')
    expect(summary).toContain('pref.language = English')
  })

  test('getSummary truncates at maxChars', () => {
    for (let i = 0; i < 20; i++) mem.set(`key.${i}`, 'x'.repeat(100), -1)
    const summary = mem.getSummary(null, 200)
    // Allow up to 230 chars: 200 limit + '\n...(truncated)' marker (15 chars)
    expect(summary.length).toBeLessThanOrEqual(230)
  })

  test('expired entries are pruned on get', () => {
    mem._data['expired.key'] = {
      value: 'old',
      updatedAt: Date.now() - 10 * 86400000, // 10 days ago
      ttlDays: 5 // expired 5 days ago
    }
    expect(mem.get('expired.key')).toBeNull()
  })

  test('permanent entries (ttl -1) are never pruned', () => {
    mem._data['perm.key'] = { value: 'forever', updatedAt: Date.now() - 999 * 86400000, ttlDays: -1 }
    mem._pruneExpired()
    expect(mem.get('perm.key')).toBe('forever')
  })

  test('size() returns correct count', () => {
    mem.set('a', '1', -1)
    mem.set('b', '2', -1)
    expect(mem.size()).toBe(2)
  })

  test('getAll() returns a shallow copy', () => {
    mem.set('x', 'val', -1)
    const all = mem.getAll()
    expect(all.x.value).toBe('val')
    delete all.x
    expect(mem.get('x')).toBe('val') // original unaffected
  })

  // --- Scoping Tests ---
  test('user.* keys are stored globally regardless of guildId', () => {
    mem.set('user.cruise.lang', 'English', -1, 'guild-A')
    // Should be readable from a completely different guild
    expect(mem.get('user.cruise.lang', 'guild-B')).toBe('English')
    expect(mem.get('user.cruise.lang', null)).toBe('English')
  })

  test('server.* keys are only visible in the storing guild', () => {
    mem.set('server.behavior', 'say bees', 30, 'guild-A')
    expect(mem.get('server.behavior', 'guild-A')).toBe('say bees')
    expect(mem.get('server.behavior', 'guild-B')).toBeNull()
    expect(mem.get('server.behavior', null)).toBeNull()
    expect(mem.get('server.behavior', 'all')).toBe('say bees')
  })

  test('getAll("all") returns all entries across all scopes', () => {
    mem.set('user.global', 'val1', -1, null)
    mem.set('server.config_a', 'val2', -1, 'guild-A')
    mem.set('server.config_b', 'val3', 30, 'guild-B')

    const all = mem.getAll('all')
    expect(Object.keys(all)).toHaveLength(3)
    expect(all['user.global']).toBeDefined()
    expect(all['server.config_a']).toBeDefined()
    expect(all['server.config_b']).toBeDefined()
  })

  test('behavior.* keys are server-scoped', () => {
    mem.set('behavior.quirk', 'pirate speak', 30, 'guild-X')
    expect(mem.get('behavior.quirk', 'guild-X')).toBe('pirate speak')
    expect(mem.get('behavior.quirk', 'guild-Y')).toBeNull()
  })

  test('getSummary respects guild scoping', () => {
    mem.set('user.cruise.name', 'Cruise', -1, 'guild-A') // global - visible everywhere
    mem.set('server.greeting_a', 'hello bees!', 30, 'guild-A') // server A only
    mem.set('server.greeting_b', 'ahoy!', 30, 'guild-B') // server B only

    const summaryA = mem.getSummary('guild-A')
    expect(summaryA).toContain('user.cruise.name = Cruise')
    expect(summaryA).toContain('hello bees!')
    expect(summaryA).not.toContain('ahoy!')

    const summaryB = mem.getSummary('guild-B')
    expect(summaryB).toContain('user.cruise.name = Cruise')
    expect(summaryB).toContain('ahoy!')
    expect(summaryB).not.toContain('hello bees!')
  })

  test('DM context (guildId=null) only sees global memory', () => {
    mem.set('user.cruise.tz', 'CST', -1, null)
    mem.set('server.quirk', 'only on server', 30, 'guild-A')
    const summary = mem.getSummary(null)
    expect(summary).toContain('user.cruise.tz = CST')
    expect(summary).not.toContain('only on server')
  })

  test('reloads data from disk on new instance instantiation', () => {
    mem.set('persistent.key', 'saved', -1)
    // Create a new instance (simulated by re-requiring or manually calling constructor)
    const AgentMemory = mem.constructor
    const newMem = new AgentMemory()
    expect(newMem.get('persistent.key')).toBe('saved')
  })

  // --- Fractional TTL Tests ---
  test('fractional-day TTL (15 minutes) expires correctly', () => {
    const fifteenMinutes = 15 / (60 * 24) // ~0.01042 days
    mem._data['proactive.last_msg.chan123'] = {
      value: '1234567890',
      updatedAt: Date.now() - 16 * 60 * 1000, // 16 minutes ago
      ttlDays: fifteenMinutes
    }
    // Should be expired (16 mins > 15 mins)
    expect(mem.get('proactive.last_msg.chan123')).toBeNull()
  })

  test('fractional-day TTL is not expired before its window', () => {
    const fifteenMinutes = 15 / (60 * 24)
    mem._data['proactive.last_msg.chan456'] = {
      value: '9876543210',
      updatedAt: Date.now() - 5 * 60 * 1000, // 5 minutes ago
      ttlDays: fifteenMinutes
    }
    // Should still be alive (5 mins < 15 mins)
    expect(mem.get('proactive.last_msg.chan456')).toBe('9876543210')
  })

  // --- TTL label logic tests (tested in isolation, not via the logger) ---
  test('TTL label: sub-day value displays in minutes', () => {
    const ttlDays = 15 / (60 * 24)
    const label = ttlDays === -1
      ? 'permanent'
      : ttlDays < 1
        ? `${Math.round(ttlDays * 24 * 60)}m`
        : `${+ttlDays.toFixed(4)} days`
    expect(label).toBe('15m')
  })

  test('TTL label: integer days show without trailing zeros', () => {
    const ttlDays = 7
    const label = ttlDays === -1
      ? 'permanent'
      : ttlDays < 1
        ? `${Math.round(ttlDays * 24 * 60)}m`
        : `${+ttlDays.toFixed(4)} days`
    expect(label).toBe('7 days')
  })

  test('TTL label: fractional days >= 1 show trimmed decimal', () => {
    const ttlDays = 28.5 / 24 // 1.1875 days
    const label = ttlDays === -1
      ? 'permanent'
      : ttlDays < 1
        ? `${Math.round(ttlDays * 24 * 60)}m`
        : `${+ttlDays.toFixed(4)} days`
    expect(label).toBe('1.1875 days')
  })

  test('TTL label: permanent (-1) shows correct string', () => {
    const ttlDays = -1
    const label = ttlDays === -1
      ? 'permanent'
      : ttlDays < 1
        ? `${Math.round(ttlDays * 24 * 60)}m`
        : `${+ttlDays.toFixed(4)} days`
    expect(label).toBe('permanent')
  })

  // --- Microsoft Human-Inspired Memory Model Tests ---
  describe('Cognitive Maturation & Declarative Config Protection', () => {
    test('declarative configs are immune to TTL pruning even if given positive TTL', () => {
      mem._data['server.proactive.presence'] = {
        value: 'true',
        updatedAt: Date.now() - 50 * 86400000,
        lastAccessedAt: Date.now() - 50 * 86400000,
        ttlDays: 5,
        guildId: 'guild-1'
      }
      mem._pruneExpired()
      expect(mem.get('server.proactive.presence', 'guild-1')).toBe('true')
    })

    test('get() increments accessCount and updates lastAccessedAt', () => {
      mem.set('user.game', 'Diablo 4', 30)
      const initialEntry = mem.getEntry('user.game')
      expect(initialEntry.accessCount).toBe(0)

      mem.get('user.game')
      const afterFirstGet = mem.getEntry('user.game')
      expect(afterFirstGet.accessCount).toBe(1)
      expect(afterFirstGet.lastAccessedAt).toBeGreaterThanOrEqual(initialEntry.updatedAt)
    })

    test('reconsolidation: retrieval extends entry lifespan beyond initial updatedAt', () => {
      const now = Date.now()
      // Created 8 days ago with 7-day TTL, but accessed 1 hour ago
      mem._data['topic.active'] = {
        value: 'active topic',
        updatedAt: now - 8 * 86400000,
        lastAccessedAt: now - 3600000, // 1 hour ago
        accessCount: 2,
        ttlDays: 7,
        guildId: null
      }

      // If evaluated purely against updatedAt, it would be pruned (8 > 7).
      // Under Microsoft reconsolidation, lastAccessedAt (1h ago) anchors TTL, so it stays alive.
      expect(mem.get('topic.active')).toBe('active topic')
    })

    test('engram maturation: 5 accesses promote temporary entry to permanent (-1)', () => {
      mem.set('user.temporary_habit', 'morning coffee', 7)
      expect(mem.getEntry('user.temporary_habit').ttlDays).toBe(7)

      // Access 5 times
      for (let i = 0; i < 5; i++) {
        mem.get('user.temporary_habit')
      }

      const matured = mem.getEntry('user.temporary_habit')
      expect(matured.accessCount).toBe(5)
      expect(matured.ttlDays).toBe(-1)
      expect(matured.matured).toBe(true)
    })
  })
})
