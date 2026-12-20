const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const axios = require('axios')
const nodeHealth = require('./nodeHealth')
const logger = require('../logger')

const EMBEDDINGS_FILE = path.join(__dirname, '..', 'data', 'memory_embeddings.json')
const DEFAULT_EMBED_MODEL = 'nomic-embed-text'
const EMBED_TIMEOUT_MS = 3000
const BATCH_EMBED_TIMEOUT_MS = 15000
const ENDPOINT_COOLDOWN_MS = 60 * 1000
const QUERY_CACHE_MAX = 128
const SAVE_DEBOUNCE_MS = 500

function hashText (text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex')
}

function formatMemoryForEmbedding (key, value) {
  const valStr = (typeof value === 'object' && value !== null) ? JSON.stringify(value) : String(value ?? '')
  const readableKey = String(key || '').replace(/[._]+/g, ' ').trim()
  return `${readableKey}: ${valStr}`.slice(0, 1000)
}

function cosineSimilarity (a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const va = a[i]
    const vb = b[i]
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (!denom) return 0
  return dot / denom
}

class MemoryEmbeddings {
  constructor ({ filePath = EMBEDDINGS_FILE } = {}) {
    this.filePath = filePath
    this._index = {}
    this._queryCache = new Map()
    this._endpointCooldownUntil = new Map()
    this._saveTimer = null
    this._syncInFlight = null
    this._load()
  }

  _load () {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8')
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') {
          this._index = parsed
        }
      }
    } catch (err) {
      logger.warn(`MemoryEmbeddings: Failed to load sidecar index, starting fresh: ${err.message}`)
      this._index = {}
    }
  }

  _scheduleSave () {
    if (this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this._saveNow()
    }, SAVE_DEBOUNCE_MS)
    if (this._saveTimer.unref) this._saveTimer.unref()
  }

  _saveNow () {
    try {
      const dir = path.dirname(this.filePath)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(this.filePath, JSON.stringify(this._index), 'utf8')
    } catch (err) {
      logger.warn(`MemoryEmbeddings: Failed to persist sidecar index: ${err.message}`)
    }
  }

  _getCandidateEndpoints () {
    const endpoints = []
    const addHost = (host, port) => {
      if (!host) return
      const clean = String(host).trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
      if (!clean) return
      const url = clean.includes(':') ? `http://${clean}` : `http://${clean}:${port || 11434}`
      if (!endpoints.includes(url)) endpoints.push(url)
    }

    if (process.env.OLLAMA_EMBED_HOST) {
      addHost(process.env.OLLAMA_EMBED_HOST, process.env.OLLAMA_EMBED_PORT || 11434)
    }
    if (process.env.OLLAMA_SECONDARY_HOST) {
      addHost(process.env.OLLAMA_SECONDARY_HOST, process.env.OLLAMA_SECONDARY_PORT || 11434)
    }
    if (process.env.OLLAMA_REMOTE_HOST) {
      addHost(process.env.OLLAMA_REMOTE_HOST, process.env.OLLAMA_REMOTE_PORT || 11434)
    }
    if (process.env.OLLAMA_EMBED_FALLBACK_HOST) {
      addHost(process.env.OLLAMA_EMBED_FALLBACK_HOST, process.env.OLLAMA_EMBED_FALLBACK_PORT || 11434)
    }
    return endpoints
  }

  async embedBatch (texts, { timeoutMs = EMBED_TIMEOUT_MS } = {}) {
    if (!Array.isArray(texts) || texts.length === 0) return null
    const endpoints = this._getCandidateEndpoints()
    if (endpoints.length === 0) return null

    const now = Date.now()
    const model = process.env.OLLAMA_EMBED_MODEL || DEFAULT_EMBED_MODEL
    for (const baseUrl of endpoints) {
      const cooldownUntil = this._endpointCooldownUntil.get(baseUrl) || 0
      if (now < cooldownUntil) continue
      if (process.env.NODE_ENV !== 'test') {
        try {
          const u = new URL(baseUrl)
          if (nodeHealth.isHostOnline(u.hostname, u.port || 11434) === false) continue
        } catch (_) {}
      }
      try {
        const res = await axios.post(
          `${baseUrl}/api/embed`,
          {
            model,
            input: texts,
            keep_alive: -1
          },
          { timeout: timeoutMs }
        )
        const embeddings = res?.data?.embeddings
        if (Array.isArray(embeddings) && embeddings.length === texts.length) {
          this._endpointCooldownUntil.delete(baseUrl)
          return embeddings
        }
      } catch (err) {
        this._endpointCooldownUntil.set(baseUrl, Date.now() + ENDPOINT_COOLDOWN_MS)
        logger.debug?.(`MemoryEmbeddings: Endpoint ${baseUrl} failed (cooling down 60s): ${err.message}`)
      }
    }
    return null
  }

  async embedText (text) {
    const clean = String(text || '').trim().slice(0, 1000)
    if (!clean) return null

    const key = hashText(clean)
    if (this._queryCache.has(key)) {
      return this._queryCache.get(key)
    }

    const batch = await this.embedBatch([clean])
    const vec = batch?.[0] || null
    if (vec) {
      this._queryCache.set(key, vec)
      if (this._queryCache.size > QUERY_CACHE_MAX) {
        const oldest = this._queryCache.keys().next().value
        this._queryCache.delete(oldest)
      }
    }
    return vec
  }

  async upsert (key, value) {
    if (!key) return false
    const text = formatMemoryForEmbedding(key, value)
    const hash = hashText(text)
    if (this._index[key]?.hash === hash && Array.isArray(this._index[key]?.vector)) {
      return true
    }

    const vector = await this.embedText(text)
    if (!vector) return false

    this._index[key] = { hash, vector }
    this._scheduleSave()
    return true
  }

  remove (key) {
    if (this._index[key]) {
      delete this._index[key]
      this._scheduleSave()
      return true
    }
    return false
  }

  async syncEntries (entriesMap) {
    if (!entriesMap || typeof entriesMap !== 'object') return 0
    if (this._syncInFlight) return this._syncInFlight

    this._syncInFlight = (async () => {
      const toEmbed = []
      const activeKeys = new Set(Object.keys(entriesMap))

      for (const [key, entry] of Object.entries(entriesMap)) {
        const val = entry && typeof entry === 'object' && 'value' in entry ? entry.value : entry
        const text = formatMemoryForEmbedding(key, val)
        const hash = hashText(text)
        if (this._index[key]?.hash !== hash || !Array.isArray(this._index[key]?.vector)) {
          toEmbed.push({ key, text, hash })
        }
      }

      let removed = false
      for (const indexedKey of Object.keys(this._index)) {
        if (!activeKeys.has(indexedKey)) {
          delete this._index[indexedKey]
          removed = true
        }
      }

      let updatedCount = 0
      const CHUNK_SIZE = 25
      for (let i = 0; i < toEmbed.length; i += CHUNK_SIZE) {
        const chunk = toEmbed.slice(i, i + CHUNK_SIZE)
        const vectors = await this.embedBatch(chunk.map(c => c.text), { timeoutMs: BATCH_EMBED_TIMEOUT_MS })
        if (!vectors) break
        for (let j = 0; j < chunk.length; j++) {
          if (Array.isArray(vectors[j])) {
            this._index[chunk[j].key] = { hash: chunk[j].hash, vector: vectors[j] }
            updatedCount++
          }
        }
      }

      if (updatedCount > 0 || removed) {
        this._scheduleSave()
      }
      return updatedCount
    })()

    try {
      return await this._syncInFlight
    } finally {
      this._syncInFlight = null
    }
  }

  async semanticSearch (query, entriesMap, { topK = 5, minScore = 0.45, excludeKeys = null } = {}) {
    const cleanQuery = String(query || '').trim()
    if (!cleanQuery || !entriesMap || typeof entriesMap !== 'object') return []

    // Ensure missing/updated entries are indexed before scoring
    const needsSync = Object.entries(entriesMap).some(([k, entry]) => {
      const val = entry && typeof entry === 'object' && 'value' in entry ? entry.value : entry
      const hash = hashText(formatMemoryForEmbedding(k, val))
      return this._index[k]?.hash !== hash
    })
    if (needsSync) {
      await this.syncEntries(entriesMap)
    }

    const queryVec = await this.embedText(cleanQuery)
    if (!queryVec) return []

    const scored = []
    for (const [key, entry] of Object.entries(entriesMap)) {
      if (excludeKeys && excludeKeys.has(key)) continue
      const rec = this._index[key]
      if (!rec || !Array.isArray(rec.vector)) continue

      const score = cosineSimilarity(queryVec, rec.vector)
      if (score >= minScore) {
        const val = entry && typeof entry === 'object' && 'value' in entry ? entry.value : entry
        scored.push({
          key,
          value: val,
          score,
          entry
        })
      }
    }

    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, topK)
  }
}

const instance = new MemoryEmbeddings()
instance.MemoryEmbeddings = MemoryEmbeddings
instance.cosineSimilarity = cosineSimilarity
instance.formatMemoryForEmbedding = formatMemoryForEmbedding
module.exports = instance
