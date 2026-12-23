jest.mock('axios', () => ({
  get: jest.fn(),
  post: jest.fn()
}))

const axios = require('axios')
const homeAssistant = require('../util/actions/home_assistant')

describe('home_assistant action', () => {
  const origUrl = process.env.HOME_ASSISTANT_URL
  const origToken = process.env.HOME_ASSISTANT_TOKEN

  beforeEach(() => {
    jest.clearAllMocks()
    homeAssistant._clearCache()
    process.env.HOME_ASSISTANT_URL = 'http://192.168.50.60'
    process.env.HOME_ASSISTANT_TOKEN = 'test-ha-token'
  })

  afterAll(() => {
    if (origUrl === undefined) delete process.env.HOME_ASSISTANT_URL
    else process.env.HOME_ASSISTANT_URL = origUrl
    if (origToken === undefined) delete process.env.HOME_ASSISTANT_TOKEN
    else process.env.HOME_ASSISTANT_TOKEN = origToken
  })

  test('blocks non-owner users strictly', async () => {
    const res = await homeAssistant.execute(null, null, { operation: 'list' }, { isOwner: false, userId: 'random-user' })
    expect(res.success).toBe(false)
    expect(res.error).toContain('restricted to the bot owner')
    expect(axios.get).not.toHaveBeenCalled()
  })

  test('lists and filters entities by search term', async () => {
    axios.get.mockResolvedValueOnce({
      data: [
        { entity_id: 'light.office_lamp', state: 'on', attributes: { friendly_name: 'Office Lamp', brightness: 128 } },
        { entity_id: 'light.kitchen', state: 'off', attributes: { friendly_name: 'Kitchen Ceiling' } },
        { entity_id: 'sensor.uptime', state: '10', attributes: { friendly_name: 'Uptime' } }
      ]
    })

    const res = await homeAssistant.execute(null, null, { operation: 'list', search: 'office' }, { isOwner: true })
    expect(res.success).toBe(true)
    expect(res.entities).toHaveLength(1)
    expect(res.entities[0]).toMatchObject({
      entity_id: 'light.office_lamp',
      state: 'on',
      brightness_pct: 50
    })
  })

  test('turns off a light via convenience operation', async () => {
    axios.post.mockResolvedValueOnce({
      data: [{ entity_id: 'light.office_lamp', state: 'off' }]
    })

    const res = await homeAssistant.execute(null, null, { operation: 'turn_off', entity_id: 'light.office_lamp' }, { isOwner: true })
    expect(res.success).toBe(true)
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.60/api/services/light/turn_off',
      { entity_id: 'light.office_lamp' },
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-ha-token' })
      })
    )
  })

  test('fast-path assist operation calls /api/conversation/process directly', async () => {
    axios.post.mockResolvedValueOnce({
      data: {
        response: {
          response_type: 'query_answer',
          speech: { plain: { speech: '71 degrees' } }
        }
      }
    })

    const res = await homeAssistant.execute(
      null,
      null,
      { operation: 'assist', text: 'what is the hallway temperature' },
      { isOwner: true }
    )
    expect(res.success).toBe(true)
    expect(res.speech).toBe('71 degrees')
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.60/api/conversation/process',
      { text: 'what is the hallway temperature' },
      expect.any(Object)
    )
  })

  test('resolves target friendly name from cached states in one turn', async () => {
    axios.get.mockResolvedValueOnce({
      data: [
        { entity_id: 'light.office_lamp', state: 'on', attributes: { friendly_name: 'Office Lamp' } }
      ]
    })
    axios.post.mockResolvedValueOnce({
      data: [{ entity_id: 'light.office_lamp', state: 'off' }]
    })

    const res = await homeAssistant.execute(
      null,
      null,
      { operation: 'turn_off', target: 'office lamp' },
      { isOwner: true }
    )
    expect(res.success).toBe(true)
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.60/api/services/light/turn_off',
      { entity_id: 'light.office_lamp' },
      expect.any(Object)
    )
  })

  test('auto-selects sole climate entity for set_temperature', async () => {
    axios.get.mockResolvedValueOnce({
      data: [
        { entity_id: 'climate.main_thermostat', state: 'heat', attributes: { current_temperature: 68 } }
      ]
    })
    axios.post.mockResolvedValueOnce({
      data: [{ entity_id: 'climate.main_thermostat', state: 'heat' }]
    })

    const res = await homeAssistant.execute(null, null, { operation: 'set_temperature', temperature: 71 }, { isOwner: true })
    expect(res.success).toBe(true)
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.60/api/services/climate/set_temperature',
      { entity_id: 'climate.main_thermostat', temperature: 71 },
      expect.any(Object)
    )
  })
})
