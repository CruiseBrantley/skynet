jest.mock('axios', () => ({
  get: jest.fn(),
  post: jest.fn()
}))

const axios = require('axios')
const nodeHealth = require('../util/nodeHealth')
const webSearch = require('../util/actions/web_search')

describe('NodeHealth & SearXNG instant failover', () => {
  const origPrimary = process.env.SEARXNG_URL
  const origFallback = process.env.SEARXNG_FALLBACK_URL

  beforeEach(() => {
    jest.clearAllMocks()
    nodeHealth._state.clear()
    process.env.SEARXNG_URL = 'http://192.168.50.60:8888'
    process.env.SEARXNG_FALLBACK_URL = 'http://127.0.0.1:8888'
  })

  afterAll(() => {
    if (origPrimary === undefined) delete process.env.SEARXNG_URL
    else process.env.SEARXNG_URL = origPrimary
    if (origFallback === undefined) delete process.env.SEARXNG_FALLBACK_URL
    else process.env.SEARXNG_FALLBACK_URL = origFallback
  })

  test('skips offline primary SearXNG in 0ms and queries backup immediately', async () => {
    nodeHealth.markStatus('search', false)
    nodeHealth.markStatus('search_backup', true)

    axios.get.mockResolvedValueOnce({
      data: {
        results: [
          { title: 'Vortex Crossfire HD', url: 'https://vortexoptics.com/crossfire-hd', content: 'Spotting scope' }
        ]
      }
    })

    const res = await webSearch.searchViaSearXNG('vortex crossfire hd')
    expect(res).not.toBeNull()
    expect(res.results).toHaveLength(1)
    expect(res.results[0].link).toBe('https://vortexoptics.com/crossfire-hd')
    // Primary should never have been called
    expect(axios.get).toHaveBeenCalledTimes(1)
    expect(axios.get.mock.calls[0][0]).toBe('http://127.0.0.1:8888/search')
  })

  test('marks primary offline on runtime failure and fails over to backup', async () => {
    axios.get
      .mockRejectedValueOnce(new Error('connect EHOSTUNREACH'))
      .mockResolvedValueOnce({
        data: {
          results: [
            { title: 'Backup Result', url: 'https://example.com/item', content: 'From backup' }
          ]
        }
      })

    const res = await webSearch.searchViaSearXNG('test query')
    expect(res).not.toBeNull()
    expect(res.results[0].title).toBe('Backup Result')
    expect(axios.get).toHaveBeenCalledTimes(2)
    expect(axios.get.mock.calls[0][0]).toBe('http://192.168.50.60:8888/search')
    expect(axios.get.mock.calls[1][0]).toBe('http://127.0.0.1:8888/search')
    expect(nodeHealth.isOnline('search')).toBe(false)
    expect(nodeHealth.isOnline('search_backup')).toBe(true)
  })

  test('isHostOnline and markHostStatus track nodes by host and port', () => {
    nodeHealth.markStatus('primary', false)
    const primaryHost = process.env.OLLAMA_REMOTE_HOST || '192.168.50.182'
    const primaryPort = parseInt(process.env.OLLAMA_REMOTE_PORT, 10) || 11434

    expect(nodeHealth.isHostOnline(primaryHost, primaryPort)).toBe(false)
    nodeHealth.markHostStatus(primaryHost, primaryPort, true)
    expect(nodeHealth.isHostOnline(primaryHost, primaryPort)).toBe(true)
  })

  test('routes System 1 to RTX 3070 when 5090 is online and 3070 has nimble:9b-q4_K_M installed', () => {
    nodeHealth._installedCache.clear()
    nodeHealth.markStatus('primary', true)
    nodeHealth.markStatus('secondary', true)
    nodeHealth._installedCache.set('secondary', {
      models: ['nomic-embed-text:latest', 'qwen3.5:9b', 'nimble:9b-q4_K_M'],
      fetchedAt: Date.now()
    })

    const target = nodeHealth.getActiveSystem1Target()
    expect(target.id).toBe('secondary')
    expect(target.model).toBe('nimble:9b-q4_K_M')
    expect(target.baseURL).toContain('192.168.50.100:11434')
    expect(target.fallbackBaseURL).toBe('http://127.0.0.1:11434')

    // When 5090 goes offline, System 1 falls back to Mac Mini
    nodeHealth.markStatus('primary', false)
    const fallbackTarget = nodeHealth.getActiveSystem1Target()
    expect(fallbackTarget.id).toBe('local')
    expect(fallbackTarget.baseURL).toBe('http://127.0.0.1:11434')
  })

  test('reconcileWarmModels shifts 3070 to nimble via /v1/systemone when 5090 is online and back to qwen3.5:9b when offline', async () => {
    nodeHealth._installedCache.clear()
    nodeHealth._lastWarmAttempt.clear()
    axios.post.mockResolvedValue({ data: { ok: true } })

    nodeHealth._state.set('primary', { id: 'primary', name: 'RTX 5090 (Primary)', model: 'qwen4:35b-a3b', host: '192.168.50.182', port: 11434, online: true, warm: true, loadedModels: ['qwen4:35b-a3b'], checkedAt: Date.now() })
    nodeHealth._state.set('secondary', { id: 'secondary', name: 'RTX 3070', model: 'qwen3.5:9b', host: '192.168.50.100', port: 11434, online: true, warm: true, loadedModels: ['qwen3.5:9b'], checkedAt: Date.now() })
    nodeHealth._installedCache.set('secondary', { models: ['qwen3.5:9b', 'nimble:9b-q4_K_M'], fetchedAt: Date.now() })

    await nodeHealth.reconcileWarmModels()
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.100:11434/api/generate',
      expect.objectContaining({ model: 'qwen3.5:9b', keep_alive: 0 }),
      expect.any(Object)
    )
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.100:11434/v1/systemone',
      expect.objectContaining({ model: 'nimble:9b-q4_K_M', keep_alive: -1 }),
      expect.any(Object)
    )

    // Now simulate 5090 going offline with nimble loaded on 3070
    jest.clearAllMocks()
    nodeHealth._lastWarmAttempt.clear()
    nodeHealth._state.get('primary').online = false
    nodeHealth._state.get('secondary').loadedModels = ['nimble:9b-q4_K_M']

    await nodeHealth.reconcileWarmModels()
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.100:11434/v1/systemone',
      expect.objectContaining({ model: 'nimble:9b-q4_K_M', keep_alive: 0 }),
      expect.any(Object)
    )
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.100:11434/api/generate',
      expect.objectContaining({ model: 'qwen3.5:9b', keep_alive: -1, options: { num_ctx: 16384 } }),
      expect.any(Object)
    )
  })

  test('auto-warms RTX 5090 with matching num_ctx=65536 only after 2 consecutive cold polls', async () => {
    nodeHealth._lastWarmAttempt.clear()
    nodeHealth._coldPolls.clear()
    axios.post.mockResolvedValue({ data: { ok: true } })

    nodeHealth._state.set('primary', {
      id: 'primary',
      name: 'RTX 5090 (Primary)',
      model: 'qwen4:35b-a3b',
      host: '192.168.50.182',
      port: 11434,
      online: true,
      warm: false,
      loadedModels: [],
      checkedAt: Date.now()
    })

    // First cold poll (e.g. transient empty /api/ps during reload) should NOT trigger auto-warm
    nodeHealth._coldPolls.set('primary', 1)
    await nodeHealth.reconcileWarmModels()
    expect(axios.post).not.toHaveBeenCalled()

    // Second consecutive cold poll SHOULD trigger auto-warm with num_ctx: 65536
    nodeHealth._coldPolls.set('primary', 2)
    await nodeHealth.reconcileWarmModels()
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.182:11434/api/generate',
      expect.objectContaining({
        model: 'qwen4:35b-a3b',
        keep_alive: -1,
        options: { num_ctx: 65536 }
      }),
      expect.any(Object)
    )
  })
})
