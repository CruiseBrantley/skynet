jest.mock('@discordjs/voice', () => ({
  createAudioResource: jest.fn().mockReturnValue('mock-audio-resource'),
  StreamType: { Raw: 'Raw' }
}))
jest.mock('child_process', () => ({
  spawn: jest.fn(),
  execFile: jest.fn(),
  execSync: jest.fn()
}))
jest.mock('fs')
jest.mock('play-dl')
jest.mock('../logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn()
}))

const playVideo = require('../util/playVideo')
const { createAudioResource } = require('@discordjs/voice')
const { spawn, execFile, execSync } = require('child_process')
const fs = require('fs')
const play = require('play-dl')
const logger = require('../logger')

describe('playVideo utilities', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    fs.existsSync.mockReturnValue(false) // default to file doesn't exist
  })

  describe('extractVideoId', () => {
    test('extracts ID from standard youtube URL', () => {
      expect(playVideo.extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ')
    })
    test('extracts ID from youtu.be URL', () => {
      expect(playVideo.extractVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ')
    })
    test('returns null for invalid url', () => {
      expect(playVideo.extractVideoId('https://example.com')).toBeNull()
    })
  })

  describe('downloadVideo', () => {
    test('resolves target path if file already exists', async () => {
      fs.existsSync.mockImplementation((path) => {
        if (path.includes('.opus')) return true
        return false
      })

      const path = await playVideo.downloadVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
      expect(path).toContain('dQw4w9WgXcQ.opus')
      expect(execFile).not.toHaveBeenCalled()
    })

    test('downloads video via yt-dlp if not exist', async () => {
      execFile.mockImplementation((bin, args, opts, cb) => {
        cb(null) // simulate success
      })
      fs.existsSync.mockReturnValue(false)

      const path = await playVideo.downloadVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
      expect(path).toContain('dQw4w9WgXcQ.opus')
      expect(execFile).toHaveBeenCalled()
    })

    test('retries without cookies on first error', async () => {
      let attempt = 0
      execFile.mockImplementation((bin, args, opts, cb) => {
        if (attempt === 0) {
          attempt++
          cb(new Error('Rate restricted'))
        } else {
          cb(null) // Success on second try
        }
      })
      fs.existsSync.mockReturnValue(false) // Make sure fs checks don't block
      fs.unlinkSync.mockReturnValue(undefined)

      const promise = playVideo.downloadVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
      const path = await promise

      expect(execFile).toHaveBeenCalledTimes(2)
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Retrying without cookies'))
    })

    test('attempts automatic yt-dlp update when 403 Forbidden is encountered', async () => {
      let attempt = 0
      execFile.mockImplementation((bin, args, opts, cb) => {
        if (attempt === 0) {
          attempt++
          cb(new Error('ERROR: unable to download video data: HTTP Error 403: Forbidden'))
        } else {
          cb(null)
        }
      })
      fs.existsSync.mockReturnValue(false)
      fs.unlinkSync.mockReturnValue(undefined)
      execSync.mockReturnValue(Buffer.from('Updated'))

      const path = await playVideo.downloadVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
      expect(path).toContain('dQw4w9WgXcQ.opus')
      expect(execSync).toHaveBeenCalledWith(expect.stringContaining('yt-dlp'), expect.any(Object))
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('YouTube 403 Forbidden'))
    })

    test('attempts automatic cookie re-sync when bot detection is triggered', async () => {
      let attempt = 0
      execFile.mockImplementation((bin, args, opts, cb) => {
        if (attempt === 0) {
          attempt++
          cb(new Error('Sign in to confirm you’re not a bot'))
        } else {
          cb(null)
        }
      })
      fs.existsSync.mockReturnValue(false)
      fs.unlinkSync.mockReturnValue(undefined)
      execSync.mockReturnValue(Buffer.from('Synced'))

      const path = await playVideo.downloadVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
      expect(path).toContain('dQw4w9WgXcQ.opus')
      expect(execSync).toHaveBeenCalledWith('bash scripts/sync-youtube-cookies.sh')
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('YouTube bot detection triggered'))
    })
  })

  describe('analyzeLoudness', () => {
    test('returns null if file does not exist', async () => {
      fs.existsSync.mockReturnValue(false)
      const res = await playVideo.analyzeLoudness('mock.opus')
      expect(res).toBeNull()
    })

    test('returns parsed json stats on success', async () => {
      fs.existsSync.mockReturnValue(true)
      const mockProc = {
        stderr: { on: jest.fn((ev, cb) => { cb('{"input_i": "-14.0", "target_offset": "2.0"}') }) },
        on: jest.fn((ev, cb) => { if (ev === 'close') cb(0) })
      }
      spawn.mockReturnValue(mockProc)

      const res = await playVideo.analyzeLoudness('valid.opus')
      expect(res).toEqual(expect.objectContaining({ input_i: '-14.0' }))
    })
  })

  describe('playVideo main function', () => {
    let mockProc

    beforeEach(() => {
      mockProc = {
        stderr: { on: jest.fn() },
        stdout: { pipe: jest.fn() }
      }
      spawn.mockReturnValue(mockProc)
      play.stream.mockResolvedValue({ stream: 'mock-stream', type: 'mock-type' })
    })

    test('streams directly via play-dl if non-youtube URL', async () => {
      const res = await playVideo('https://soundcloud.com/track')
      expect(play.stream).toHaveBeenCalled()
      expect(createAudioResource).toHaveBeenCalledWith('mock-stream', expect.any(Object))
    })

    test('downloads and transcodes youtube video with ffmpeg', async () => {
      fs.existsSync.mockImplementation((path) => path.includes('.opus')) // mimic cached file
      const res = await playVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ', { seekSeconds: 10 })

      expect(spawn).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['-i', expect.stringContaining('dQw4w9WgXcQ.opus')]), expect.any(Object))
      expect(mockProc.stdout.pipe).toHaveBeenCalled()
      expect(createAudioResource).toHaveBeenCalled()
    })

    test('applies linear two-pass loudnorm filter when stats are provided', async () => {
      fs.existsSync.mockImplementation((path) => path.includes('.opus'))
      await playVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        loudnorm: {
          input_i: '-14.0',
          input_tp: '-1.0',
          input_lra: '6.5',
          input_thresh: '-24.0',
          target_offset: '-2.0'
        }
      })

      const ffmpegArgs = spawn.mock.calls[0][1]
      const afIdx = ffmpegArgs.indexOf('-af')
      expect(afIdx).toBeGreaterThan(-1)
      expect(ffmpegArgs[afIdx + 1]).toContain('loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=-14.0')
      expect(ffmpegArgs[afIdx + 1]).toContain(':linear=true')
    })

    test('passes -ss and -t to ffmpeg when playing a clipped section', async () => {
      fs.existsSync.mockImplementation((path) => path.includes('.opus'))
      await playVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ', { seekSeconds: 80, endSeconds: 115 })

      const ffmpegArgs = spawn.mock.calls[0][1]
      expect(ffmpegArgs[ffmpegArgs.indexOf('-ss') + 1]).toBe('80')
      expect(ffmpegArgs[ffmpegArgs.indexOf('-t') + 1]).toBe('35')
    })
  })

  describe('timestamp parsing helpers', () => {
    test('parseTimestamp handles seconds, mm:ss, hh:mm:ss, and YouTube shorthand', () => {
      expect(playVideo.parseTimestamp(83)).toBe(83)
      expect(playVideo.parseTimestamp('83')).toBe(83)
      expect(playVideo.parseTimestamp('1:23')).toBe(83)
      expect(playVideo.parseTimestamp('1:02:15')).toBe(3735)
      expect(playVideo.parseTimestamp('1m23s')).toBe(83)
      expect(playVideo.parseTimestamp('45s')).toBe(45)
      expect(playVideo.parseTimestamp('invalid')).toBeNull()
      expect(playVideo.parseTimestamp(-5)).toBeNull()
    })

    test('extractTimestampsFromUrl parses t, start, and end query params', () => {
      expect(playVideo.extractTimestampsFromUrl('https://youtu.be/dQw4w9WgXcQ?t=1m23s')).toEqual({
        startSeconds: 83,
        endSeconds: null
      })
      expect(playVideo.extractTimestampsFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&start=30&end=75')).toEqual({
        startSeconds: 30,
        endSeconds: 75
      })
    })
  })
})
