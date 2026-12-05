const fs = require('fs')
const os = require('os')
const path = require('path')

jest.mock('../logger')
jest.mock('axios')

const axios = require('axios')
const { MemoryEmbeddings, cosineSimilarity } = require('../util/MemoryEmbeddings')

describe('MemoryEmbeddings', () => {
  let tmpFile

  beforeEach(() => {
    jest.clearAllMocks()
    tmpFile = path.join(os.tmpdir(), `skynet_emb_test_${Date.now()}_${Math.random().toString(36).slice(2)}.json`)
    process.env.OLLAMA_SECONDARY_HOST = '192.168.50.100'
    process.env.OLLAMA_SECONDARY_PORT = '11434'
  })

  afterEach(() => {
    try { fs.unlinkSync(tmpFile) } catch (_) {}
  })

  test('cosineSimilarity computes exact similarity scores', () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1.0, 5)
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0.0, 5)
    expect(cosineSimilarity([1, 1], [1, 1])).toBeCloseTo(1.0, 5)
    expect(cosineSimilarity([], [])).toBe(0)
  })

  test('syncEntries batch-embeds missing memories and semanticSearch ranks by vector similarity', async () => {
    const emb = new MemoryEmbeddings({ filePath: tmpFile })

    // Map text keywords to orthogonal-ish 3D vectors for deterministic testing
    axios.post.mockImplementation(async (url, body) => {
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      const embeddings = inputs.map(t => {
        const lower = String(t).toLowerCase()
        if (lower.includes('osaka') || lower.includes('japan') || lower.includes('flight')) return [0.95, 0.1, 0.0]
        if (lower.includes('league') || lower.includes('sunday') || lower.includes('ranked')) return [0.05, 0.98, 0.05]
        return [0.0, 0.05, 0.99]
      })
      return { data: { embeddings } }
    })

    const entries = {
      'user.crashdoy.travel': { value: 'Flying to Osaka tomorrow', guildId: null },
      'user.sirian.gaming_schedule': { value: 'Plays ranked League of Legends on Sundays', guildId: null },
      'server.minecraft': { value: 'Server restarts at 4 AM', guildId: 'g1' }
    }

    const hits = await emb.semanticSearch('When is someone going to Japan?', entries, {
      topK: 3,
      minScore: 0.5
    })

    expect(hits.length).toBe(1)
    expect(hits[0].key).toBe('user.crashdoy.travel')
    expect(hits[0].score).toBeGreaterThan(0.9)

    // Second search with unchanged entries should NOT re-embed existing entries (only 1 call for new query)
    axios.post.mockClear()
    const hits2 = await emb.semanticSearch('Who plays ranked on Sundays?', entries, {
      topK: 3,
      minScore: 0.5
    })
    expect(hits2[0].key).toBe('user.sirian.gaming_schedule')
    expect(axios.post).toHaveBeenCalledTimes(1)
  })

  test('degrades gracefully to empty array when embedding host is unreachable', async () => {
    const emb = new MemoryEmbeddings({ filePath: tmpFile })
    axios.post.mockRejectedValue(new Error('ECONNREFUSED'))

    const hits = await emb.semanticSearch('Japan trip', {
      'user.crashdoy.travel': { value: 'Flying to Osaka tomorrow' }
    })

    expect(hits).toEqual([])
  })
})
