// Mock environment variables before importing the command
process.env.STEAM_SSH_HOST = 'user@1.2.3.4'
process.env.STEAM_SSH_KEY = 'key_path'
process.env.STEAM_STEAMCMD_PATH = 'steamcmd_path'

jest.mock('child_process')
jest.mock('dgram')
jest.mock('../logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn()
}))

const { execFile } = require('child_process')
const dgram = require('dgram')
const { PermissionFlagsBits } = require('discord.js')

// Now import the command
const serverCommand = require('../commands/server')

// ── Helpers ──

function mockInteraction ({
  subcommand = 'status',
  name = 'icarus',
  guildId = '111277280432508928',
  isAdmin = true,
  force = false
} = {}) {
  return {
    guildId,
    member: {
      permissions: {
        has: jest.fn().mockReturnValue(isAdmin)
      }
    },
    options: {
      getSubcommand: jest.fn().mockReturnValue(subcommand),
      getString: jest.fn().mockReturnValue(name),
      getBoolean: jest.fn().mockReturnValue(force)
    },
    deferReply: jest.fn().mockResolvedValue(),
    editReply: jest.fn().mockResolvedValue()
  }
}

function stubSSH (stubs) {
  let callIndex = 0
  execFile.mockImplementation((bin, args, opts, cb) => {
    const stub = stubs[callIndex++]
    if (!stub) return cb(null, '', '')
    cb(null, stub.stdout || '', stub.stderr || '')
  })
}

function stubServerInfo (info) {
  dgram.createSocket.mockImplementation(() => {
    const mockSocket = {
      on: jest.fn(),
      close: jest.fn(),
      send: jest.fn((query, port, host, cb) => {
        if (cb) cb()
        if (info) {
          process.nextTick(() => {
            const onMessageCall = mockSocket.on.mock.calls.find(c => c[0] === 'message')
            if (onMessageCall) {
              const onMessage = onMessageCall[1]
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
          })
        }
      })
    }
    return mockSocket
  })
}

// ── Tests ──

describe('server command enhanced tests', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('status subcommand', () => {
    test('shows rich embed with player stats and resources', async () => {
      const interaction = mockInteraction({ subcommand: 'status' })
      stubServerInfo({
        name: 'Test Server',
        map: 'Olympus',
        players: 5,
        maxPlayers: 16,
        version: '1.2.3.4'
      })

      // Fixed process name to match config/steam_apps.json: IcarusServer-Win64-Shipping.exe
      stubSSH([
        { stdout: '"IcarusServer-Win64-Shipping.exe","1234","Services","0","550,120 K"' }
      ])

      await serverCommand.execute(interaction)

      const lastCall = interaction.editReply.mock.calls[0][0]
      const embed = lastCall.embeds[0].data

      expect(embed.title).toBe('Icarus Server Status')
      expect(embed.fields.find(f => f.name === 'Players').value).toBe('`5 / 16`')
      expect(embed.fields.find(f => f.name === 'Memory').value).toBe('`550,120 K`')
    })

    test('shows status for Enshrouded when requested in authorized guild', async () => {
      const interaction = mockInteraction({ subcommand: 'status', name: 'enshrouded', guildId: '111277280432508928' })
      stubServerInfo({
        name: 'Skynet | Embervale',
        map: '',
        players: 0,
        maxPlayers: 16,
        version: '0.0.15.0'
      })

      stubSSH([
        { stdout: '"enshrouded_server.exe","20152","Services","0","685,838 K"' }
      ])

      await serverCommand.execute(interaction)

      const lastCall = interaction.editReply.mock.calls[0][0]
      const embed = lastCall.embeds[0].data

      expect(embed.title).toBe('Enshrouded Server Status')
      expect(embed.fields.find(f => f.name === 'Players').value).toBe('`0 / 16`')
      expect(embed.fields.find(f => f.name === 'Memory').value).toBe('`685,838 K`')

      const joinField = embed.fields.find(f => f.name === '🎮 How to Join')
      expect(joinField).toBeDefined()
      expect(joinField.value).toContain('sirian.ddns.net:15636')
      expect(joinField.value).toContain('15637')
      expect(joinField.value).toContain('||`t800`||')
      expect(joinField.value).toContain("Search 'Skynet | Embervale'")
    })

    test('rejects server management for Enshrouded if called from unauthorized guild', async () => {
      const interaction = mockInteraction({ subcommand: 'status', name: 'enshrouded', guildId: '999999999999999999' })

      await serverCommand.execute(interaction)

      const lastCall = interaction.editReply.mock.calls[0][0]
      expect(lastCall).toContain('This server is not authorized to manage the **Enshrouded** game server.')
    })
  })

  describe('update subcommand', () => {
    test('uses playerCount from getServerInfo for restart protection', async () => {
      const interaction = mockInteraction({ subcommand: 'update', isAdmin: false })
      stubServerInfo({ players: 3 })

      await serverCommand.execute(interaction)

      // Check all calls to see if any contain the expected error message
      const calls = interaction.editReply.mock.calls
      const hasError = calls.some(call =>
        call[0].embeds &&
                call[0].embeds[0].data.description.includes('currently **3** player(s) online')
      )
      expect(hasError).toBe(true)
    })

    test('executes update and restarts process via Invoke-CimMethod when 0 players online', async () => {
      const interaction = mockInteraction({ subcommand: 'update', name: 'enshrouded', guildId: '111277280432508928', isAdmin: true })
      stubServerInfo({ players: 0 })

      stubSSH([
        { stdout: 'BuildID 25988414' }, // snapshot current build
        { stdout: '' }, // tasklist check (server stopped)
        { stdout: "Success! App '2278520' fully installed." }, // steamcmd update
        { stdout: 'ProcessId ReturnValue\n20152 0' }, // Invoke-CimMethod start
        { stdout: 'BuildID 25988414' } // verify new build
      ])

      await serverCommand.execute(interaction)

      // Verify ssh call included Invoke-CimMethod
      const sshCalls = execFile.mock.calls.map(c => c[1] && c[1][c[1].length - 1])
      const startCall = sshCalls.find(cmd => cmd && cmd.includes('Invoke-CimMethod'))
      expect(startCall).toBeDefined()
      expect(startCall).toContain('enshrouded_server.exe')
    })
  })

  describe('start subcommand', () => {
    test('starts server when process is offline', async () => {
      const interaction = mockInteraction({ subcommand: 'start', name: 'enshrouded', guildId: '111277280432508928' })
      stubSSH([
        { stdout: '' }, // isServerRunning tasklist
        { stdout: 'ProcessId ReturnValue\n20152 0' }, // Invoke-CimMethod start
        { stdout: '"enshrouded_server.exe","20152","Services","0","150,000 K"' } // fetchStatusPayload tasklist
      ])
      stubServerInfo(null)

      await serverCommand.execute(interaction)

      expect(interaction.editReply).toHaveBeenCalled()
      const call = interaction.editReply.mock.calls[0][0]
      expect(call.content).toContain('Started **Enshrouded** server process')
      expect(call.embeds[0].data.title).toBe('Enshrouded Server Status')
    })

    test('reports already running if server is already active', async () => {
      const interaction = mockInteraction({ subcommand: 'start', name: 'enshrouded', guildId: '111277280432508928' })
      stubSSH([
        { stdout: '"enshrouded_server.exe","20152","Services","0","150,000 K"' }, // isServerRunning
        { stdout: '"enshrouded_server.exe","20152","Services","0","150,000 K"' } // fetchStatusPayload tasklist
      ])
      stubServerInfo({ players: 1 })

      await serverCommand.execute(interaction)

      expect(interaction.editReply).toHaveBeenCalled()
      const call = interaction.editReply.mock.calls[0][0]
      expect(call.content).toContain('server is already running')
    })
  })

  describe('stop subcommand', () => {
    test('stops server when players are 0', async () => {
      const interaction = mockInteraction({ subcommand: 'stop', name: 'enshrouded', guildId: '111277280432508928', isAdmin: false })
      stubServerInfo({ players: 0 })
      stubSSH([
        { stdout: '"enshrouded_server.exe","20152"' }, // isServerRunning
        { stdout: 'Graceful kill' }, // taskkill /IM
        { stdout: '' }, // checkAgain isServerRunning (stopped)
        { stdout: '' } // fetchStatusPayload tasklist (offline)
      ])

      await serverCommand.execute(interaction)

      expect(interaction.editReply).toHaveBeenCalled()
      const call = interaction.editReply.mock.calls[0][0]
      expect(call.content).toContain('Stopped **Enshrouded** server process')
    })

    test('aborts stop when players online and user is not admin', async () => {
      const interaction = mockInteraction({ subcommand: 'stop', name: 'enshrouded', guildId: '111277280432508928', isAdmin: false })
      stubServerInfo({ players: 2 })
      stubSSH([
        { stdout: '"enshrouded_server.exe","20152"' }
      ])

      await serverCommand.execute(interaction)

      expect(interaction.editReply).toHaveBeenCalled()
      const call = interaction.editReply.mock.calls[0][0]
      expect(call).toContain('There are currently **2** player(s) online')
    })

    test('stops server with force option when user is admin', async () => {
      const interaction = mockInteraction({ subcommand: 'stop', name: 'enshrouded', guildId: '111277280432508928', isAdmin: true, force: true })
      stubServerInfo({ players: 4 })
      stubSSH([
        { stdout: '"enshrouded_server.exe","20152"' }, // isServerRunning
        { stdout: 'Graceful kill' }, // taskkill /IM
        { stdout: '' }, // checkAgain isServerRunning
        { stdout: '' } // fetchStatusPayload tasklist
      ])

      await serverCommand.execute(interaction)

      expect(interaction.editReply).toHaveBeenCalled()
      const call = interaction.editReply.mock.calls[0][0]
      expect(call.content).toContain('Stopped **Enshrouded** server process')
    })
  })

  describe('handleButton', () => {
    test('handles server_start button click', async () => {
      const buttonInteraction = {
        customId: 'server_start_enshrouded',
        member: { permissions: { has: () => true } },
        message: {
          embeds: [{ data: { title: 'Enshrouded Server Status' } }],
          components: [{
            components: [
              { data: { custom_id: 'server_refresh_enshrouded', label: 'Refresh', style: 1 } },
              { data: { custom_id: 'server_start_enshrouded', label: 'Start', style: 3 } },
              { data: { custom_id: 'server_update_enshrouded', label: 'Update', style: 4 } }
            ]
          }]
        },
        update: jest.fn().mockResolvedValue(),
        editReply: jest.fn().mockResolvedValue(),
        reply: jest.fn().mockResolvedValue()
      }

      stubSSH([
        { stdout: '' }, // isServerRunning tasklist
        { stdout: 'ProcessId ReturnValue\n20152 0' }, // start
        { stdout: '"enshrouded_server.exe","20152","Services","0","150,000 K"' } // status
      ])
      stubServerInfo(null)

      await serverCommand.handleButton(buttonInteraction)

      expect(buttonInteraction.update).toHaveBeenCalled()
      expect(buttonInteraction.editReply).toHaveBeenCalled()
    })
  })
})
