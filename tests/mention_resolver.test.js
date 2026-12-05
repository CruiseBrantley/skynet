const fs = require('fs')
const mentionResolver = require('../util/MentionResolver')

jest.mock('../logger')
jest.mock('fs')

describe('MentionResolver', () => {
  const guildId = '123456789'

  beforeEach(() => {
    jest.clearAllMocks()
    mentionResolver.mentionMap = {}
  })

  test('should record and resolve mentions', () => {
    mentionResolver.record('sirian', '12345', guildId)
    const text = 'Hello @sirian'
    const resolved = mentionResolver.resolve(text, guildId)
    expect(resolved).toBe('Hello <@12345>')
  })

  test('should handle case insensitivity', () => {
    mentionResolver.record('Sirian', '12345', guildId)
    const text = 'Hello @sirian and @SIRIAN'
    const resolved = mentionResolver.resolve(text, guildId)
    expect(resolved).toBe('Hello <@12345> and <@12345>')
  })

  test('should prioritize longer names to avoid partial matches', () => {
    mentionResolver.record('cruise', '1', guildId)
    mentionResolver.record('cruisebrantley', '2', guildId)

    const text = 'Hello @cruisebrantley and @cruise'
    const resolved = mentionResolver.resolve(text, guildId)

    expect(resolved).toBe('Hello <@2> and <@1>')
  })

  test('should not resolve partial word matches', () => {
    mentionResolver.record('sirian', '12345', guildId)
    const text = 'Hello @sirian_test'
    const resolved = mentionResolver.resolve(text, guildId)
    expect(resolved).toBe('Hello @sirian_test')
  })

  test('should record nicknames with spaces and resolve them', () => {
    mentionResolver.record('Cruise Brantley', '101', guildId)
    const text = 'Paging @Cruise Brantley for help'
    const resolved = mentionResolver.resolve(text, guildId)
    expect(resolved).toBe('Paging <@101> for help')
  })

  test('should skip recording if duplicate', () => {
    const writeSpy = jest.spyOn(fs, 'writeFileSync')
    mentionResolver.record('sirian', '12345', guildId) // First write
    mentionResolver.record('sirian', '12345', guildId) // Duplicate, should not write

    // Initial load might have called write or record, so we check the count since restart
    // In our beforeEach we cleared mocks, so it should be exactly 1
    expect(writeSpy).toHaveBeenCalledTimes(1)
  })

  test('should not resolve mentions from a different guild', () => {
    mentionResolver.record('sirian', '12345', guildId)
    const text = 'Hello @sirian'
    const resolved = mentionResolver.resolve(text, 'different_guild')
    expect(resolved).toBe('Hello @sirian')
  })

  test('should handle names with regex characters safely', () => {
    mentionResolver.record('dr. sean, phbee.', '102', guildId)
    const text = 'Paging @dr. sean, phbee. for assistance'
    const resolved = mentionResolver.resolve(text, guildId)
    expect(resolved).toBe('Paging <@102> for assistance')
  })

  test('should strip parenthetical notes from nicknames when recording', () => {
    mentionResolver.record('xayde (his/him/god)', '103', guildId)
    
    // Should resolve the full name with parentheticals
    const text1 = 'Hello @xayde (his/him/god)'
    expect(mentionResolver.resolve(text1, guildId)).toBe('Hello <@103>')

    // Should also resolve the stripped name
    const text2 = 'Hello @xayde'
    expect(mentionResolver.resolve(text2, guildId)).toBe('Hello <@103>')
  })

  test('should not record or resolve the bot itself (skynet) to prevent self-mentions', () => {
    mentionResolver.record('skynet', '558428214805135370', guildId)
    mentionResolver.record('Skynet', '558428214805135370', guildId)
    const text = 'Hello @skynet and @Skynet'
    const resolved = mentionResolver.resolve(text, guildId)
    expect(resolved).toBe('Hello @skynet and @Skynet')
  })

  test('should unresolve raw snowflake mentions to @usernames', () => {
    mentionResolver.record('fireraven101', '196904506770849792', guildId)
    mentionResolver.record('iceraven', '110192893502705664', guildId)

    const text = 'Roster: <@196904506770849792> and <@!110192893502705664>'
    const unresolved = mentionResolver.unresolve(text, guildId)
    expect(unresolved).toBe('Roster: @fireraven101 and @iceraven')
  })

  test('should unresolve using client cache if available', () => {
    const mockClient = {
      users: {
        cache: new Map([
          ['12345', { username: 'cacheduser' }]
        ])
      }
    }
    const text = 'Hello <@12345>'
    const unresolved = mentionResolver.unresolve(text, guildId, mockClient)
    expect(unresolved).toBe('Hello @cacheduser')
  })

  test('should prefer displayName and globalName over raw username when unresolving', () => {
    const mockClient = {
      guilds: {
        cache: new Map([
          [guildId, {
            members: {
              cache: new Map([
                ['142770163387727872', { displayName: 'realiztiq' }]
              ])
            }
          }]
        ])
      },
      users: {
        cache: new Map([
          ['142770163387727872', { username: 'candiiz.', globalName: 'realiztiq', displayName: 'realiztiq' }]
        ])
      }
    }
    const text = 'Can you help <@142770163387727872> update drivers?'
    const unresolved = mentionResolver.unresolve(text, guildId, mockClient)
    expect(unresolved).toBe('Can you help @realiztiq update drivers?')
  })

  test('should record and resolve all user identity aliases with recordUser', () => {
    const user = { id: '999888', username: 'candiiz.', globalName: 'realiztiq' }
    const member = { displayName: 'Realiztiq' }
    mentionResolver.recordUser(user, member, guildId)

    expect(mentionResolver.resolve('Hello @realiztiq', guildId)).toBe('Hello <@999888>')
    expect(mentionResolver.resolve('Hello @candiiz', guildId)).toBe('Hello <@999888>')
    expect(mentionResolver.resolve('Hello @candiiz.', guildId)).toBe('Hello <@999888>')
  })
})
