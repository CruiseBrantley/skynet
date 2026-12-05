jest.mock('../util/MusicManager', () => ({
  uiStates: new Map(),
  enqueue: jest.fn(),
  enqueueBatch: jest.fn(),
  getQueue: jest.fn(),
  getUpcoming: jest.fn().mockReturnValue([]),
  startUIUpdate: jest.fn(),
  skip: jest.fn(),
  stop: jest.fn(),
  pause: jest.fn(),
  resume: jest.fn(),
  setVolume: jest.fn()
}))

jest.mock('../util/MusicUI', () => ({
  buildFullDisplayState: jest.fn().mockReturnValue({ content: '', embeds: [], components: [] })
}))

jest.mock('../util/YouTubeMetadata', () => ({
  isYouTubeURL: jest.fn().mockReturnValue(false),
  isPlaylistURL: jest.fn().mockReturnValue(false),
  search: jest.fn(),
  getVideoInfo: jest.fn(),
  expandPlaylist: jest.fn()
}))

jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}))

const ActionExecutor = require('../util/ActionExecutor')
const musicManager = require('../util/MusicManager')
const youtube = require('../util/YouTubeMetadata')

describe('music Built-In Action', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    musicManager.uiStates.clear()
  })

  test('registers music as a protected built-in action', () => {
    expect(ActionExecutor.isBuiltInAction('music')).toBe(true)
    const schemas = ActionExecutor.getOllamaToolsSchema()
    expect(schemas.some(s => s.function.name === 'music')).toBe(true)
  })

  test('plays a song in the requester voice channel via YouTube search', async () => {
    youtube.search.mockResolvedValueOnce([
      { title: 'Avenged Sevenfold - Mattel', url: 'https://www.youtube.com/watch?v=CXHeBwGInMw' }
    ])
    youtube.getVideoInfo.mockResolvedValueOnce({
      title: 'Avenged Sevenfold - Mattel',
      url: 'https://www.youtube.com/watch?v=CXHeBwGInMw'
    })
    musicManager.enqueue.mockResolvedValueOnce({
      isPlaying: () => false,
      isPaused: () => false,
      queue: [],
      volume: 0.5,
      bitrate: 64000,
      autoplay: false
    })

    const mockMsg = { id: 'msg-1' }
    const mockChannel = {
      id: 'text-1',
      guild: {
        id: 'guild-1',
        channels: { cache: new Map() }
      },
      send: jest.fn().mockResolvedValue(mockMsg)
    }

    const res = await ActionExecutor.executeAction('music', {
      operation: 'play',
      query: 'Avenged Sevenfold Mattel'
    }, {
      channel: mockChannel,
      member: { voice: { channel: { id: 'vc-1', name: 'General VC' } } },
      user: { id: 'user-1', username: 'Sirian' }
    })

    expect(res.success).toBe(true)
    expect(res.output).toEqual(expect.objectContaining({
      operation: 'playing',
      title: 'Avenged Sevenfold - Mattel',
      voiceChannel: 'General VC'
    }))
    expect(musicManager.enqueue).toHaveBeenCalled()
    expect(mockChannel.send).toHaveBeenCalled()
    expect(musicManager.startUIUpdate).toHaveBeenCalledWith('guild-1', mockMsg, mockChannel)
  })

  test('returns a clear error when no voice channel is available', async () => {
    const mockChannel = {
      id: 'text-1',
      guild: {
        id: 'guild-1',
        channels: { cache: new Map() },
        members: { cache: new Map() }
      }
    }

    const res = await ActionExecutor.executeAction('music', {
      operation: 'play',
      query: 'Avenged Sevenfold Mattel'
    }, {
      channel: mockChannel,
      userId: 'user-1'
    })

    expect(res.success).toBe(false)
    expect(res.error).toContain('voice channel')
  })

  test('skips current track when queue is active', async () => {
    musicManager.getQueue.mockReturnValueOnce({
      currentTrack: { title: 'Current Song' }
    })

    const mockChannel = {
      id: 'text-1',
      guild: { id: 'guild-1' }
    }

    const res = await ActionExecutor.executeAction('music', { operation: 'skip' }, { channel: mockChannel })
    expect(res.success).toBe(true)
    expect(musicManager.skip).toHaveBeenCalledWith('guild-1')
  })

  test('passes startSeconds and endSeconds when playing a clip section', async () => {
    youtube.search.mockResolvedValueOnce([
      { title: 'Avenged Sevenfold - Mattel', url: 'https://www.youtube.com/watch?v=CXHeBwGInMw' }
    ])
    youtube.getVideoInfo.mockResolvedValueOnce({
      title: 'Avenged Sevenfold - Mattel',
      url: 'https://www.youtube.com/watch?v=CXHeBwGInMw'
    })
    musicManager.enqueue.mockResolvedValueOnce({
      isPlaying: () => false,
      isPaused: () => false,
      queue: [],
      volume: 0.5,
      bitrate: 64000,
      autoplay: false
    })

    const mockMsg = { id: 'ui-msg-2' }
    const mockChannel = {
      id: 'text-1',
      guild: { id: 'guild-1', channels: { cache: new Map() }, members: { cache: new Map() } },
      send: jest.fn().mockResolvedValue(mockMsg)
    }

    const res = await ActionExecutor.executeAction('music', {
      operation: 'play',
      query: 'Avenged Sevenfold Mattel',
      start: '1:20',
      end: '1:55'
    }, {
      channel: mockChannel,
      member: { voice: { channel: { id: 'vc-1', name: 'General VC' } } },
      user: { id: 'user-1', username: 'Sirian' }
    })

    expect(res.success).toBe(true)
    expect(res.output.clip).toEqual({ startSeconds: 80, endSeconds: 115 })
    expect(musicManager.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ startSeconds: 80, endSeconds: 115 }),
      expect.anything()
    )
  })

  test('rejects invalid clip range where end <= start', async () => {
    const mockChannel = {
      id: 'text-1',
      guild: { id: 'guild-1', channels: { cache: new Map() }, members: { cache: new Map() } }
    }

    const res = await ActionExecutor.executeAction('music', {
      operation: 'play',
      query: 'Avenged Sevenfold Mattel',
      start: '2:00',
      end: '1:30'
    }, {
      channel: mockChannel,
      member: { voice: { channel: { id: 'vc-1', name: 'General VC' } } }
    })

    expect(res.success).toBe(false)
    expect(res.error).toContain('End timestamp')
  })

  test('computes endSeconds from URL ?t= timestamp plus duration', async () => {
    youtube.isYouTubeURL.mockReturnValueOnce(true).mockReturnValueOnce(true)
    youtube.getVideoInfo.mockResolvedValue({
      title: 'Clip Video',
      url: 'https://youtu.be/dQw4w9WgXcQ?t=83'
    })
    musicManager.enqueue.mockResolvedValueOnce({
      isPlaying: () => false,
      isPaused: () => false,
      queue: [],
      volume: 0.5,
      bitrate: 64000,
      autoplay: false
    })

    const mockChannel = {
      id: 'text-1',
      guild: { id: 'guild-1', channels: { cache: new Map() }, members: { cache: new Map() } },
      send: jest.fn().mockResolvedValue({ id: 'ui-msg-3' })
    }

    const res = await ActionExecutor.executeAction('music', {
      operation: 'play',
      query: 'https://youtu.be/dQw4w9WgXcQ?t=83',
      duration: '15s'
    }, {
      channel: mockChannel,
      member: { voice: { channel: { id: 'vc-1', name: 'General VC' } } },
      user: { id: 'user-1', username: 'Sirian' }
    })

    expect(res.success).toBe(true)
    expect(res.output.clip).toEqual({ startSeconds: 83, endSeconds: 98 })
    expect(musicManager.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ startSeconds: 83, endSeconds: 98 }),
      expect.anything()
    )
  })
})
