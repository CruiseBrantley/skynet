const axios = require('axios')
const { ResponsivenessWatchdog } = require('../util/responsivenessWatchdog')

jest.mock('axios')

describe('ResponsivenessWatchdog', () => {
  let wd
  const origEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    wd = new ResponsivenessWatchdog()
    process.env.SYSTEM1_BASE_URL = 'http://127.0.0.1:11434'
    process.env.SYSTEM1_MODEL = 'nimble'
    process.env.HOME_ASSISTANT_URL = 'http://192.168.50.60'
    process.env.HOME_ASSISTANT_TOKEN = 'test-token'
    process.env.OLLAMA_REMOTE_HOST = '192.168.50.182'
    process.env.OLLAMA_REMOTE_MODEL = 'qwen4:35b-a3b'
    process.env.SEARXNG_URL = 'http://127.0.0.1:8888'
    process.env.OWNER_ID = 'owner-1'
  })

  afterAll(() => {
    process.env = origEnv
  })

  test('auto-rewarms System 1 when nimble is not loaded in /api/ps', async () => {
    axios.get.mockResolvedValueOnce({ data: { models: [] } })
    axios.post.mockResolvedValueOnce({ data: { answers: { ok: { noul: 0.9 } } } })

    const res = await wd.checkSystem1()
    expect(res.ok).toBe(true)
    expect(res.repaired).toBe(true)
    expect(res.warm).toBe(true)
    expect(axios.post).toHaveBeenCalledWith(
      'http://127.0.0.1:11434/v1/systemone',
      expect.objectContaining({ model: 'nimble', keep_alive: -1 }),
      expect.any(Object)
    )
  })

  test('detects primary GPU num_ctx drift below 32768', async () => {
    axios.get.mockResolvedValueOnce({
      data: { models: [{ name: 'qwen4:35b-a3b', context_length: 8192 }] }
    })

    const res = await wd.checkPrimaryContextDrift()
    expect(res.ok).toBe(false)
    expect(res.contextLength).toBe(8192)
    expect(res.detail).toMatch(/drifted to num_ctx=8192/)
  })

  test('alerts owner only after 2 consecutive failures and enforces cooldown', async () => {
    const mockSend = jest.fn().mockResolvedValue(true)
    const mockClient = { users: { fetch: jest.fn().mockResolvedValue({ send: mockSend }) } }

    wd.checkSystem1 = jest.fn().mockResolvedValue({ ok: true, latencyMs: 12 })
    wd.checkMacMemory = jest.fn().mockResolvedValue({ ok: true, swapUsedMb: 1200 })
    wd.checkHomeAssistant = jest.fn().mockResolvedValue({ ok: false, latencyMs: 4000, detail: 'HA slow' })
    wd.checkPrimaryContextDrift = jest.fn().mockResolvedValue({ ok: true })
    wd.checkSearxng = jest.fn().mockResolvedValue({ ok: true, latencyMs: 15 })

    // 1st failure: no DM yet
    await wd.runCheck({ discordClient: mockClient })
    expect(mockSend).not.toHaveBeenCalled()

    // 2nd consecutive failure: DM sent once
    await wd.runCheck({ discordClient: mockClient })
    expect(mockSend).toHaveBeenCalledTimes(1)

    // 3rd consecutive failure within cooldown: suppressed
    await wd.runCheck({ discordClient: mockClient })
    expect(mockSend).toHaveBeenCalledTimes(1)
  })
})
