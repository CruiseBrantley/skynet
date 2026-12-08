const mockBrowserContext = {
  overridePermissions: jest.fn().mockResolvedValue(undefined)
}

const mockPage = {
  setUserAgent: jest.fn().mockResolvedValue(undefined),
  setViewport: jest.fn().mockResolvedValue(undefined),
  setRequestInterception: jest.fn().mockResolvedValue(undefined),
  setGeolocation: jest.fn().mockResolvedValue(undefined),
  browserContext: jest.fn(() => mockBrowserContext),
  on: jest.fn(),
  off: jest.fn(),
  goto: jest.fn().mockResolvedValue(undefined),
  url: jest.fn(() => 'https://example.com/menu'),
  title: jest.fn().mockResolvedValue('Example Menu'),
  evaluate: jest.fn(),
  waitForSelector: jest.fn().mockResolvedValue(undefined),
  waitForFunction: jest.fn().mockResolvedValue(undefined),
  waitForNetworkIdle: jest.fn().mockResolvedValue(undefined),
  click: jest.fn().mockResolvedValue(undefined),
  type: jest.fn().mockResolvedValue(undefined),
  mouse: { click: jest.fn().mockResolvedValue(undefined) },
  keyboard: { press: jest.fn().mockResolvedValue(undefined) },
  close: jest.fn().mockResolvedValue(undefined),
  isClosed: jest.fn(() => false)
}

const mockBrowser = {
  connected: true,
  newPage: jest.fn().mockResolvedValue(mockPage),
  on: jest.fn(),
  close: jest.fn().mockResolvedValue(undefined)
}

jest.mock('puppeteer', () => ({
  launch: jest.fn().mockResolvedValue(mockBrowser)
}))

const browsePage = require('../util/actions/browse_page')

describe('browse_page action', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    mockBrowser.connected = true
    mockPage.isClosed.mockReturnValue(false)
    mockPage.url.mockReturnValue('https://example.com/menu')
    mockPage.title.mockResolvedValue('Example Menu')
    await browsePage.closeAllSessions()
  })

  afterAll(async () => {
    await browsePage.closeAllSessions()
  })

  test('validatePublicUrl blocks private/local URLs and non-http protocols', () => {
    expect(browsePage.validatePublicUrl('http://localhost:3000').ok).toBe(false)
    expect(browsePage.validatePublicUrl('http://127.0.0.1:11434').ok).toBe(false)
    expect(browsePage.validatePublicUrl('http://192.168.50.182:11434').ok).toBe(false)
    expect(browsePage.validatePublicUrl('http://10.0.0.5/api').ok).toBe(false)
    expect(browsePage.validatePublicUrl('http://169.254.169.254/latest').ok).toBe(false)
    expect(browsePage.validatePublicUrl('file:///etc/passwd').ok).toBe(false)
    expect(browsePage.validatePublicUrl('https://order.wendys.com/location').ok).toBe(true)
  })

  test('detectAntiBotBlock identifies CAPTCHA/bot walls and ignores normal pages', () => {
    expect(browsePage.detectAntiBotBlock('Just a moment...', 'Checking your browser')).toBeTruthy()
    expect(browsePage.detectAntiBotBlock('Access Denied', 'Please verify you are human')).toBeTruthy()
    expect(browsePage.detectAntiBotBlock('Restaurant Menu', 'Dave Double\nHoliday Box\nSmall Fry')).toBeNull()
  })

  test('searchLinesWithContext supports single and multi-term searches', () => {
    const text = 'Burgers\nDave Double\nHoliday Box - Mystery Knit Hat\n$9.99\nDrinks\nFrosty'
    const single = browsePage.searchLinesWithContext(text, 'holiday box')
    expect(single).toHaveLength(1)
    expect(single[0]).toContain('Holiday Box - Mystery Knit Hat')

    const multi = browsePage.searchLinesWithContext(text, ['knit hat', 'frosty'])
    expect(multi).toHaveLength(2)
  })

  test('navigates, auto-dismisses banners, searches comma-separated terms, and closes page', async () => {
    // Call 1: dismissCookieBanners, Call 2: page.evaluate extraction
    mockPage.evaluate
      .mockResolvedValueOnce('accept all')
      .mockResolvedValueOnce({
        text: 'Menu\nHoliday Box\nIncludes Mystery Knit Hat\n$9.99',
        elements: null,
        links: [{ text: 'Store #1', href: 'https://example.com/store/1' }]
      })

    const res = await browsePage.execute({}, {}, {
      url: 'https://example.com/menu',
      search_text: 'Holiday Box, Knit Hat',
      extract_links: true
    })

    expect(res.success).toBe(true)
    expect(res.title).toBe('Example Menu')
    expect(res.search_match_count).toBe(1)
    expect(res.search_matches[0]).toContain('Holiday Box')
    expect(res.search_matches[0]).toContain('Knit Hat')
    expect(res.links).toEqual([{ text: 'Store #1', href: 'https://example.com/store/1' }])
    expect(res.session_id).toBeUndefined()
    expect(mockPage.close).toHaveBeenCalledTimes(1)
  })

  test('supports geolocation, press_key, select, and multi-step session reuse', async () => {
    mockPage.evaluate
      .mockResolvedValueOnce(null) // dismissCookieBanners
      .mockResolvedValueOnce({
        text: 'Select a store location',
        elements: [{ tag: 'input', label: 'Enter ZIP', selector: '#zip', type: 'text' }],
        links: null
      })
      .mockResolvedValueOnce('Fayetteville, AR') // select step
      .mockResolvedValueOnce({
        text: 'Fayetteville Store #1234\nHoliday Box Available',
        elements: null,
        links: null
      })

    const step1 = await browsePage.execute({}, {}, {
      url: 'https://example.com/locator',
      geolocation: { latitude: 36.0626, longitude: -94.1574 },
      keep_open: true
    })

    expect(step1.success).toBe(true)
    expect(step1.session_id).toBeTruthy()
    expect(mockBrowserContext.overridePermissions).toHaveBeenCalledWith('https://example.com', ['geolocation'])
    expect(mockPage.setGeolocation).toHaveBeenCalledWith({ latitude: 36.0626, longitude: -94.1574 })
    expect(mockPage.close).not.toHaveBeenCalled()

    const step2 = await browsePage.execute({}, {}, {
      session_id: step1.session_id,
      steps: [
        { action: 'type', selector: '#zip', text: '72701' },
        { action: 'press_key', key: 'ArrowDown' },
        { action: 'press_key', key: 'Enter' },
        { action: 'select', selector: '#store', value: 'Fayetteville, AR' }
      ],
      keep_open: false
    })

    expect(step2.success).toBe(true)
    expect(mockBrowser.newPage).toHaveBeenCalledTimes(1)
    expect(mockPage.type).toHaveBeenCalledWith('#zip', '72701', expect.any(Object))
    expect(mockPage.keyboard.press).toHaveBeenCalledWith('ArrowDown')
    expect(mockPage.keyboard.press).toHaveBeenCalledWith('Enter')
    expect(step2.step_results.every(s => s.ok)).toBe(true)
    expect(mockPage.close).toHaveBeenCalledTimes(1)
  })

  test('returns blocked=true cleanly when anti-bot wall is detected', async () => {
    mockPage.title.mockResolvedValueOnce('Just a moment...')
    mockPage.evaluate
      .mockResolvedValueOnce(null) // dismissCookieBanners
      .mockResolvedValueOnce({
        text: 'Please verify you are human to continue.',
        elements: null,
        links: null
      })

    const res = await browsePage.execute({}, {}, {
      url: 'https://example.com/protected'
    })

    expect(res.success).toBe(false)
    expect(res.blocked).toBe(true)
    expect(res.error).toMatch(/captcha|anti-bot/i)
    expect(mockPage.close).toHaveBeenCalledTimes(1)
  })
})
