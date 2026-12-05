process.env.STEAM_SSH_HOST = 'cruis@192.168.50.100'
process.env.STEAM_SSH_KEY = '/test/key'

jest.mock('child_process')
jest.mock('dgram')
jest.mock('../logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn()
}))
jest.mock('../util/gameServerDetector', () => ({
  clearCache: jest.fn(),
  areGameServersActive: jest.fn().mockResolvedValue(false)
}))

const { execFile } = require('child_process')
const dgram = require('dgram')
const { clearCache } = require('../util/gameServerDetector')
const watchdog = require('../util/gameServerWatchdog')

function stubSSH (stubs) {
  let callIndex = 0
  execFile.mockImplementation((bin, args, opts, cb) => {
    const stub = stubs[callIndex++]
    if (!stub) return cb(null, '', '')
    if (stub.error) return cb(stub.error, stub.stdout || '', stub.stderr || '')
    cb(null, stub.stdout || '', stub.stderr || '')
  })
}

function stubServerInfo (info) {
  const mockSocket = {
    on: jest.fn(),
    close: jest.fn(),
    send: jest.fn((query, port, host, cb) => {
      if (cb) cb()
      if (info !== undefined) {
        const onMessageCall = mockSocket.on.mock.calls.find(c => c[0] === 'message')
        if (onMessageCall) {
          const onMessage = onMessageCall[1]
          if (info === null) return // times out
          const header = Buffer.from([0xFF, 0xFF, 0xFF, 0xFF, 0x49, 0x11])
          const sName = Buffer.from((info.name || 'Server') + '\0')
          const sMap = Buffer.from((info.map || 'Map') + '\0')
          const folder = Buffer.from('folder\0')
          const game = Buffer.from('game\0')
          const rest = Buffer.from([
            0x01, 0x00,
            info.players || 0,
            info.maxPlayers || 16,
            0x00, 0x64, 0x77, 0x00, 0x01
          ])
          const version = Buffer.from((info.version || '1.0') + '\0')
          const fakeMsg = Buffer.concat([header, sName, sMap, folder, game, rest, version])
          onMessage(fakeMsg)
        }
      }
    })
  }
  dgram.createSocket.mockReturnValue(mockSocket)
}

describe('gameServerWatchdog', () => {
  const testApp = {
    name: 'Test Game',
    key: 'test_game',
    processName: 'test_server.exe',
    executable: 'test_server.exe -log',
    installDir: 'C:\\test',
    guildId: '123456789',
    queryPort: 27015,
    idleMinutes: 30
  }

  beforeEach(() => {
    jest.clearAllMocks()
    watchdog.resetIdleState(testApp.key)
    watchdog.stopWatchdog()
  })

  describe('isServerRunning', () => {
    test('returns true when process is listed in tasklist', async () => {
      stubSSH([{ stdout: '"test_server.exe","1234","Services","0","100,000 K"' }])
      const running = await watchdog.isServerRunning('test_server.exe')
      expect(running).toBe(true)
    })

    test('returns false when process is not listed', async () => {
      stubSSH([{ stdout: '"other_process.exe","1234","Services","0","100,000 K"' }])
      const running = await watchdog.isServerRunning('test_server.exe')
      expect(running).toBe(false)
    })

    test('returns false on SSH error', async () => {
      stubSSH([{ error: new Error('SSH failed') }])
      const running = await watchdog.isServerRunning('test_server.exe')
      expect(running).toBe(false)
    })
  })

  describe('startServerProcess', () => {
    test('returns alreadyRunning: true if process is currently active', async () => {
      stubSSH([{ stdout: '"test_server.exe","1234","Services","0","100,000 K"' }])
      const res = await watchdog.startServerProcess(testApp)
      expect(res).toEqual({ success: true, alreadyRunning: true })
    })

    test('launches process via Invoke-CimMethod, clears cache, and sets state', async () => {
      stubSSH([
        { stdout: '' }, // tasklist (not running)
        { stdout: 'ProcessId ReturnValue\n1234 0' } // powershell start
      ])

      const res = await watchdog.startServerProcess(testApp)
      expect(res).toEqual({ success: true, alreadyRunning: false })
      expect(clearCache).toHaveBeenCalled()

      const state = watchdog.getIdleState(testApp.key)
      expect(state).toBeDefined()
      expect(state.startedAt).toBeGreaterThan(0)
      expect(state.idleSince).toBeNull()
    })
  })

  describe('stopServerProcess', () => {
    test('returns alreadyStopped: true if process is not running', async () => {
      stubSSH([{ stdout: '' }])
      const res = await watchdog.stopServerProcess(testApp, { waitMs: 0 })
      expect(res).toEqual({ success: true, alreadyStopped: true })
      expect(clearCache).toHaveBeenCalled()
    })

    test('aborts shutdown if players are online and force is false', async () => {
      stubSSH([{ stdout: '"test_server.exe","1234","Services","0","100,000 K"' }])
      stubServerInfo({ players: 2 })

      const res = await watchdog.stopServerProcess(testApp, { force: false, waitMs: 0 })
      expect(res.success).toBe(false)
      expect(res.reason).toBe('players_online')
      expect(res.playerCount).toBe(2)
    })

    test('stops process if force: true even if players are online', async () => {
      stubSSH([
        { stdout: '"test_server.exe","1234","Services","0","100,000 K"' }, // initial tasklist
        { stdout: 'SUCCESS: Sent termination signal.' }, // taskkill graceful
        { stdout: '' } // checkAgain tasklist (stopped)
      ])

      const res = await watchdog.stopServerProcess(testApp, { force: true, waitMs: 0 })
      expect(res).toEqual({ success: true, alreadyStopped: false })
      expect(clearCache).toHaveBeenCalled()
      expect(watchdog.getIdleState(testApp.key)).toBeNull()
    })

    test('uses force taskkill fallback if process is still running after graceful signal', async () => {
      stubSSH([
        { stdout: '"test_server.exe","1234","Services","0","100,000 K"' }, // initial tasklist
        { stdout: '' }, // taskkill /IM
        { stdout: '"test_server.exe","1234"' }, // checkAgain tasklist (still running)
        { stdout: 'SUCCESS: Process terminated.' } // taskkill /F /IM /T
      ])

      const res = await watchdog.stopServerProcess(testApp, { force: true, waitMs: 0 })
      expect(res).toEqual({ success: true, alreadyStopped: false })
      expect(clearCache).toHaveBeenCalled()
    })
  })

  describe('notifyIdleShutdown', () => {
    test('sends shutdown embed directly to the channel the server was started from', async () => {
      const originChannel = {
        id: 'origin-channel-999',
        isTextBased: () => true,
        isThread: () => false,
        name: 'bot-commands',
        permissionsFor: jest.fn().mockReturnValue({ has: () => true }),
        send: jest.fn().mockResolvedValue()
      }

      const otherChannel = {
        id: 'other-channel-111',
        isTextBased: () => true,
        isThread: () => false,
        name: 'test_game',
        permissionsFor: jest.fn().mockReturnValue({ has: () => true }),
        send: jest.fn().mockResolvedValue()
      }

      const mockGuild = {
        id: testApp.guildId,
        channels: {
          cache: {
            get: jest.fn((id) => id === 'origin-channel-999' ? originChannel : otherChannel),
            filter: jest.fn().mockReturnValue([otherChannel, originChannel])
          }
        }
      }

      const mockClient = {
        guilds: {
          cache: {
            get: jest.fn().mockReturnValue(mockGuild)
          }
        },
        user: { id: 'bot-id' }
      }

      // Track that the server was started from origin-channel-999
      watchdog.trackServerChannel(testApp.key, 'origin-channel-999', testApp.guildId)

      await watchdog.notifyIdleShutdown(mockClient, testApp)
      expect(originChannel.send).toHaveBeenCalled()
      expect(otherChannel.send).not.toHaveBeenCalled()
      const sendArg = originChannel.send.mock.calls[0][0]
      expect(sendArg.embeds[0].data.title).toContain('Test Game Server Idle Shutdown')
    })

    test('falls back to channel discovery heuristics when no origin channel is tracked', async () => {
      const mockChannel = {
        isTextBased: () => true,
        isThread: () => false,
        name: 'test_game',
        permissionsFor: jest.fn().mockReturnValue({ has: () => true }),
        send: jest.fn().mockResolvedValue()
      }

      const mockGuild = {
        id: testApp.guildId,
        channels: {
          cache: {
            get: jest.fn().mockReturnValue(null),
            filter: jest.fn().mockReturnValue([mockChannel])
          }
        }
      }

      const mockClient = {
        guilds: {
          cache: {
            get: jest.fn().mockReturnValue(mockGuild)
          }
        },
        user: { id: 'bot-id' }
      }

      await watchdog.notifyIdleShutdown(mockClient, testApp)
      expect(mockChannel.send).toHaveBeenCalled()
      const sendArg = mockChannel.send.mock.calls[0][0]
      expect(sendArg.embeds[0].data.title).toContain('Test Game Server Idle Shutdown')
      expect(sendArg.embeds[0].data.description).toContain('/server start test_game')
    })
  })

  describe('checkIdleServers', () => {
    test('initiates idle countdown when server is running with 0 players', async () => {
      stubSSH([
        { stdout: '"enshrouded_server.exe","1234"' } // tasklist contains enshrouded
      ])
      stubServerInfo({ players: 0 })

      await watchdog.checkIdleServers(null, { forceNow: true })
      const state = watchdog.getIdleState('enshrouded')
      expect(state).toBeDefined()
      expect(state.idleSince).toBeGreaterThan(0)
    })

    test('resets idle countdown if players join', async () => {
      stubSSH([
        { stdout: '"enshrouded_server.exe","1234"' }
      ])
      stubServerInfo({ players: 3 })

      // Pre-seed an idle state
      watchdog.resetIdleState('enshrouded')

      await watchdog.checkIdleServers(null, { forceNow: true })
      const state = watchdog.getIdleState('enshrouded')
      expect(state).toBeDefined()
      expect(state.idleSince).toBeNull()
      expect(state.lastPlayerCount).toBe(3)
    })

    test('stops server and notifies Discord when idle duration exceeds threshold', async () => {
      const mockSend = jest.fn().mockResolvedValue()
      const mockChannel = {
        isTextBased: () => true,
        isThread: () => false,
        name: 'enshrouded',
        permissionsFor: () => ({ has: () => true }),
        send: mockSend
      }
      const mockGuild = {
        id: '111277280432508928',
        channels: {
          cache: {
            get: () => mockChannel,
            filter: () => [mockChannel]
          }
        }
      }
      const mockClient = {
        guilds: {
          cache: {
            get: () => mockGuild
          }
        },
        user: { id: 'bot' }
      }

      // Pre-seed an idle state that expired 31 minutes ago
      const thirtyOneMinutesAgo = Date.now() - (31 * 60 * 1000)
      watchdog.resetIdleState('enshrouded')

      // Set internal state directly by running first check
      stubSSH([
        { stdout: '"enshrouded_server.exe","1234"' }, // checkIdleServers tasklist
        { stdout: '"enshrouded_server.exe","1234"' }, // stopServerProcess isServerRunning
        { stdout: 'Graceful kill' }, // taskkill /IM
        { stdout: '' } // checkAgain isServerRunning (stopped)
      ])
      stubServerInfo({ players: 0 })

      // First check: sets idleSince
      await watchdog.checkIdleServers(mockClient, { forceNow: true })

      // Manually wind back idleSince to 31 minutes ago
      const state = watchdog.getIdleState('enshrouded')
      state.idleSince = thirtyOneMinutesAgo

      // Second check: threshold reached, triggers stop
      stubSSH([
        { stdout: '"enshrouded_server.exe","1234"' }, // checkIdleServers tasklist
        { stdout: '"enshrouded_server.exe","1234"' }, // stopServerProcess isServerRunning
        { stdout: 'Graceful kill' }, // taskkill /IM
        { stdout: '' } // checkAgain isServerRunning
      ])
      stubServerInfo({ players: 0 })

      await watchdog.checkIdleServers(mockClient, { forceNow: true, stopOptions: { waitMs: 0 } })

      // Check that clearCache was called and notification sent
      expect(clearCache).toHaveBeenCalled()
      expect(mockSend).toHaveBeenCalled()
    })
  })

  describe('startWatchdog and stopWatchdog', () => {
    test('starts and clears interval timer cleanly', () => {
      jest.useFakeTimers()
      watchdog.startWatchdog(null, 60000)
      watchdog.stopWatchdog()
      jest.useRealTimers()
    })
  })
})
