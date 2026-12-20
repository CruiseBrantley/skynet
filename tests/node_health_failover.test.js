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
})
