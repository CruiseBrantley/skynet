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

  test('disambiguates ceiling fan target from combo ceiling-fan light entity', async () => {
    axios.get.mockResolvedValueOnce({
      data: [
        {
          entity_id: 'light.office_unnamed_ks240_office_ceiling_fan_office_lights',
          state: 'on',
          attributes: { friendly_name: 'Office Ceiling Fan Office Lights' }
        },
        {
          entity_id: 'fan.office_unnamed_ks240_office_ceiling_fan_office_ceiling_fan',
          state: 'on',
          attributes: { friendly_name: 'Office Ceiling Fan Office Ceiling Fan' }
        }
      ]
    })
    axios.post.mockResolvedValueOnce({
      data: [{ entity_id: 'fan.office_unnamed_ks240_office_ceiling_fan_office_ceiling_fan', state: 'off' }]
    })

    const res = await homeAssistant.execute(
      null,
      null,
      { operation: 'turn_off', target: 'office ceiling fan' },
      { isOwner: true }
    )
    expect(res.success).toBe(true)
    expect(axios.post).toHaveBeenCalledWith(
      'http://192.168.50.60/api/services/fan/turn_off',
      { entity_id: 'fan.office_unnamed_ks240_office_ceiling_fan_office_ceiling_fan' },
      expect.any(Object)
    )
  })

  test('excludes _segment_NNN entities from default list results', async () => {
    axios.get.mockResolvedValueOnce({
      data: [
        { entity_id: 'light.office_floor_lamp', state: 'on', attributes: { friendly_name: 'Office Floor Lamp' } },
        { entity_id: 'light.office_floor_lamp_segment_001', state: 'on', attributes: { friendly_name: 'Office Floor Lamp Segment 001' } }
      ]
    })

    const res = await homeAssistant.execute(null, null, { operation: 'list', search: 'office' }, { isOwner: true })
    expect(res.success).toBe(true)
    expect(res.entities.map(e => e.entity_id)).toEqual(['light.office_floor_lamp'])
  })
})

describe('Home Command Assist fast-path gating', () => {
  const {
    isSafeHaAssistFastPath,
    isSystem1AssistCandidate,
    evaluateHomeCommandWithSystem1,
    formatHomeEntityContext,
    buildDeviceTelemetry
  } = require('../server/routes/home')

  test('allows simple read-only smart-home status queries', () => {
    expect(isSafeHaAssistFastPath('What is the hallway temperature?')).toBe(true)
    expect(isSafeHaAssistFastPath('What lights are on?')).toBe(true)
    expect(isSafeHaAssistFastPath('Is the garage door open?')).toBe(true)
  })

  test('blocks mutating, compound, follow-up, and general queries from HA Assist', () => {
    expect(isSafeHaAssistFastPath('Turn off the office ceiling fan and the lamp in the office.')).toBe(false)
    expect(isSafeHaAssistFastPath('Turn off my bedroom light')).toBe(false)
    expect(isSafeHaAssistFastPath('Set hallway to 70')).toBe(false)
    expect(isSafeHaAssistFastPath('What day is it tomorrow')).toBe(false)
    expect(isSafeHaAssistFastPath('Is it on?', true)).toBe(false)
  })

  test('identifies single-target smart-home mutations as System 1 candidates and skips compound/combo/general prompts', () => {
    expect(isSystem1AssistCandidate('Turn off my bedroom light')).toBe(true)
    expect(isSystem1AssistCandidate('Turn off garage lights')).toBe(true)
    expect(isSystem1AssistCandidate('Turn off the office ceiling fan')).toBe(false)
    expect(isSystem1AssistCandidate('Turn off the office ceiling fan and the lamp in the office.')).toBe(false)
    expect(isSystem1AssistCandidate('What day is it tomorrow')).toBe(false)
    expect(isSystem1AssistCandidate('Turn it off', true)).toBe(false)
  })

  test('evaluateHomeCommandWithSystem1 requires choice A with >= 0.90 confidence', async () => {
    const highConfClient = {
      systemOne: jest.fn().mockResolvedValue({
        answers: { route: { choice: 'A', probabilities: { A: 0.96, B: 0.04 } } }
      })
    }
    const lowConfClient = {
      systemOne: jest.fn().mockResolvedValue({
        answers: { route: { choice: 'A', probabilities: { A: 0.65, B: 0.35 } } }
      })
    }
    expect((await evaluateHomeCommandWithSystem1('Turn off bedroom light', highConfClient)).allowAssist).toBe(true)
    expect((await evaluateHomeCommandWithSystem1('Turn off office ceiling fan', lowConfClient)).allowAssist).toBe(false)
  })

  test('formats compact live home device context without segments or hidden entities', () => {
    const out = formatHomeEntityContext(
      [
        { entity_id: 'fan.office_fan', state: 'on', attributes: { friendly_name: 'Office Ceiling Fan', percentage: 50 } },
        { entity_id: 'light.office_lights', state: 'on', attributes: { friendly_name: 'Office Lights', brightness: 255 } },
        { entity_id: 'light.office_floor_lamp_segment_001', state: 'off', attributes: { friendly_name: 'Segment 1' } },
        { entity_id: 'light.hidden_light', state: 'off', attributes: { friendly_name: 'Hidden' } }
      ],
      { 'fan.office_fan': 'Office', 'light.office_lights': 'Office' },
      new Set(['light.hidden_light'])
    )
    expect(out).toContain('[LIVE HOME DEVICES]:')
    expect(out).toContain('Office Ceiling Fan [fan] (fan.office_fan) = on 50%')
    expect(out).toContain('Office Lights [light] (light.office_lights) = on 100%')
    expect(out).not.toContain('segment_001')
    expect(out).not.toContain('hidden_light')
  })

  test('buildDeviceTelemetry aggregates washer timers, fridge temps/filter, climate humidity, and roborock dock alerts', () => {
    const rawStates = [
      { entity_id: 'sensor.laundry_room_front_load_washer_current_status', state: 'washing', attributes: {} },
      { entity_id: 'sensor.laundry_room_front_load_washer_remaining_time', state: '2026-12-24T01:45:00+00:00', attributes: { device_class: 'timestamp' } },
      { entity_id: 'number.kitchen_refrigerator_fridge_temperature', state: '37', attributes: {} },
      { entity_id: 'number.kitchen_refrigerator_freezer_temperature', state: '0', attributes: {} },
      { entity_id: 'sensor.kitchen_refrigerator_water_filter', state: 'replace', attributes: {} },
      { entity_id: 'binary_sensor.kitchen_refrigerator_door', state: 'on', attributes: { device_class: 'door' } },
      { entity_id: 'sensor.hallway_hallway_humidity', state: '50', attributes: { device_class: 'humidity' } },
      { entity_id: 'vacuum.living_room_roborock_s7_maxv', state: 'cleaning', attributes: {} },
      { entity_id: 'sensor.living_room_roborock_s7_maxv_main_brush_time_left', state: '-8.5', attributes: {} },
      { entity_id: 'binary_sensor.living_room_roborock_s7_maxv_dock_dirty_water_box', state: 'on', attributes: { device_class: 'problem' } }
    ]
    const devMap = {
      'sensor.laundry_room_front_load_washer_current_status': 'dev-washer',
      'sensor.laundry_room_front_load_washer_remaining_time': 'dev-washer',
      'number.kitchen_refrigerator_fridge_temperature': 'dev-fridge',
      'number.kitchen_refrigerator_freezer_temperature': 'dev-fridge',
      'sensor.kitchen_refrigerator_water_filter': 'dev-fridge',
      'binary_sensor.kitchen_refrigerator_door': 'dev-fridge',
      'sensor.hallway_hallway_humidity': 'dev-climate',
      'vacuum.living_room_roborock_s7_maxv': 'dev-vac',
      'sensor.living_room_roborock_s7_maxv_main_brush_time_left': 'dev-vac',
      'binary_sensor.living_room_roborock_s7_maxv_dock_dirty_water_box': 'dev-dock'
    }
    const telemetry = buildDeviceTelemetry(rawStates, devMap)
    expect(telemetry['dev-washer']).toEqual({
      cycle_status: 'Washing',
      remaining_at: '2026-12-24T01:45:00+00:00'
    })
    expect(telemetry['dev-fridge']).toMatchObject({
      fridge_temp: 37,
      fridge_temp_entity_id: 'number.kitchen_refrigerator_fridge_temperature',
      freezer_temp: 0,
      freezer_temp_entity_id: 'number.kitchen_refrigerator_freezer_temperature',
      alerts: [
        { label: 'Replace filter', severity: 'warn' },
        { label: 'Door open', severity: 'error' }
      ]
    })
    expect(telemetry['dev-climate']).toEqual({ humidity_pct: 50 })
    expect(telemetry['dev-vac'].alerts).toEqual([
      { label: 'Main Brush due', severity: 'warn' },
      { label: 'Dirty water full', severity: 'error' }
    ])
  })
})
