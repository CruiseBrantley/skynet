const gatekeeper = require('../util/System1Gatekeeper')
const configManager = require('../util/config_manager')
const inFlightChannels = require('../util/inFlightChannels')
const proactivePersonality = require('../util/chat/proactivePersonality')
const proactiveInsight = require('../util/chat/proactiveInsight')

jest.mock('../util/config_manager')
jest.mock('../util/inFlightChannels')
jest.mock('../util/chat/proactivePersonality')
jest.mock('../util/chat/proactiveInsight')

describe('System1Gatekeeper (Real-time System 1 Sentry)', () => {
  const botId = '558428214805135370'
  const mockClient = { user: { id: botId } }

  beforeEach(() => {
    jest.clearAllMocks()
    gatekeeper.resetCooldowns()
    gatekeeper.reactionCooldownMs = 0
    gatekeeper.interjectCooldownMs = 0
    gatekeeper.insightCooldownMs = 0
    configManager.isProactiveChannelAllowed.mockReturnValue(true)
    inFlightChannels.isChannelInFlight.mockReturnValue(false)
  })

  describe('shouldEvaluate guards', () => {
    test('rejects null message or missing author', () => {
      expect(gatekeeper.shouldEvaluate(null, botId)).toBe(false)
      expect(gatekeeper.shouldEvaluate({}, botId)).toBe(false)
    })

    test('rejects messages from bots', () => {
      const msg = { author: { bot: true, id: '123' }, guildId: 'g1', guild: {}, channel: { id: 'c1' }, content: 'hello' }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(false)
    })

    test('rejects messages from Skynet self', () => {
      const msg = { author: { bot: false, id: botId }, guildId: 'g1', guild: {}, channel: { id: 'c1' }, content: 'hello' }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(false)
    })

    test('rejects DMs or messages without guild', () => {
      const msg = { author: { bot: false, id: 'user1' }, guildId: null, guild: null, channel: { id: 'c1' }, content: 'hello' }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(false)
    })

    test('rejects direct user mentions', () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1' },
        content: `<@${botId}> what is the weather?`,
        mentions: { has: jest.fn().mockReturnValue(true) }
      }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(false)
    })

    test('rejects replies to bot', () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1' },
        content: 'thanks bot',
        reference: { messageId: 'm1' },
        mentions: { repliedUser: { id: botId } }
      }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(false)
    })

    test('rejects in-flight channels', () => {
      inFlightChannels.isChannelInFlight.mockReturnValue(true)
      const msg = { author: { bot: false, id: 'user1' }, guildId: 'g1', guild: {}, channel: { id: 'c1' }, content: 'hello world' }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(false)
    })

    test('rejects disallowed proactive channels', () => {
      configManager.isProactiveChannelAllowed.mockReturnValue(false)
      const msg = { author: { bot: false, id: 'user1' }, guildId: 'g1', guild: {}, channel: { id: 'c1', name: 'spam' }, content: 'hello world' }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(false)
    })

    test('rejects empty or whitespace-only messages', () => {
      const msg1 = { author: { bot: false, id: 'user1' }, guildId: 'g1', guild: {}, channel: { id: 'c1' }, content: '' }
      const msg2 = { author: { bot: false, id: 'user1' }, guildId: 'g1', guild: {}, channel: { id: 'c1' }, content: '   ' }
      expect(gatekeeper.shouldEvaluate(msg1, botId)).toBe(false)
      expect(gatekeeper.shouldEvaluate(msg2, botId)).toBe(false)
    })

    test('allows short conversational messages for context evaluation', () => {
      const msg = { author: { bot: false, id: 'user1' }, guildId: 'g1', guild: {}, channel: { id: 'c1' }, content: 'yea' }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(true)
    })

    test('rejects when reaction, interjection, and insight cooldowns are all active', () => {
      gatekeeper.reactionCooldownMs = 60000
      gatekeeper.interjectCooldownMs = 60000
      gatekeeper.insightCooldownMs = 60000
      gatekeeper.lastReactionTimeByChannel.set('c1', Date.now())
      gatekeeper.lastInterjectTimeByChannel.set('c1', Date.now())
      gatekeeper.lastInsightTimeByChannel.set('c1', Date.now())
      const msg = { author: { bot: false, id: 'user1' }, guildId: 'g1', guild: {}, channel: { id: 'c1' }, content: 'this is a full message' }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(false)
    })

    test('allows valid unmentioned message when at least one cooldown is available', () => {
      gatekeeper.reactionCooldownMs = 60000
      gatekeeper.interjectCooldownMs = 60000
      gatekeeper.insightCooldownMs = 60000
      gatekeeper.lastReactionTimeByChannel.set('c1', Date.now())
      gatekeeper.lastInterjectTimeByChannel.set('c1', Date.now())
      // insight is NOT on cooldown
      const msg = { author: { bot: false, id: 'user1' }, guildId: 'g1', guild: {}, channel: { id: 'c1' }, content: 'this is a valid message' }
      expect(gatekeeper.shouldEvaluate(msg, botId)).toBe(true)
    })
  })

  describe('evaluateMessage', () => {
    test('ignores messages with low probability scores', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'just drinking some coffee'
      }

      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reaction: { noul: 0.12 },
          interject: { noul: 0.05 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'ignore' })
      expect(proactivePersonality.selectProactiveEmoji).not.toHaveBeenCalled()
      expect(proactivePersonality.executeProactiveInterjection).not.toHaveBeenCalled()
    })

    test('triggers reaction when reaction probability exceeds threshold', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'BRO I JUST ACCIDENTALLY DELETED PROD LMAOOOO'
      }

      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reaction: { noul: 0.92 },
          interject: { noul: 0.10 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'react', score: 0.92 })
      expect(gatekeeper.lastReactionTimeByChannel.has('c1')).toBe(true)
      // Allow async setImmediate to tick
      await new Promise(resolve => setImmediate(resolve))
      expect(proactivePersonality.selectProactiveEmoji).toHaveBeenCalledWith(msg)
    })

    test('triggers interjection when interject probability exceeds threshold', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'Hey can someone tell me what commands Skynet has available?'
      }

      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reaction: { noul: 0.05 },
          interject: { noul: 0.88 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'interject', score: 0.88 })
      expect(gatekeeper.lastInterjectTimeByChannel.has('c1')).toBe(true)
      await new Promise(resolve => setImmediate(resolve))
      expect(proactivePersonality.executeProactiveInterjection).toHaveBeenCalled()
    })

    test('triggers both reaction and interjection when both probabilities exceed threshold', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'Skynet, did you really just delete the database? LMAOOOO'
      }

      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reaction: { noul: 0.95 },
          interject: { noul: 0.90 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'interject+react', actions: ['interject', 'react'] })
      expect(gatekeeper.lastReactionTimeByChannel.has('c1')).toBe(true)
      expect(gatekeeper.lastInterjectTimeByChannel.has('c1')).toBe(true)
      await new Promise(resolve => setImmediate(resolve))
      expect(proactivePersonality.selectProactiveEmoji).toHaveBeenCalledWith(msg)
      expect(proactivePersonality.executeProactiveInterjection).toHaveBeenCalled()
    })

    test('evaluates short response using recent channel message history for context', async () => {
      const channelMessagesCache = new Map()
      channelMessagesCache.set('m1', {
        id: 'm1',
        content: 'Would you like me to check the schedule?',
        createdTimestamp: 1000,
        author: { id: botId, username: 'Skynet' }
      })
      channelMessagesCache.set('m2', {
        id: 'm2',
        content: 'yea',
        createdTimestamp: 2000,
        author: { id: 'user1', username: 'sirian' }
      })

      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general', messages: { cache: channelMessagesCache } },
        content: 'yea'
      }

      const spy = jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          interject: { noul: 0.92 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'interject', score: 0.92 })
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        state: '[RECENT CONTEXT]:\n[Skynet (bot)]: Would you like me to check the schedule?\n\n[LATEST MESSAGE TO EVALUATE]:\n[sirian]: yea'
      }))
    })

    test('triggers topic insight when insight probability exceeds threshold', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'tech-chat' },
        content: 'Anyone know why my node server crashes with ERR_HTTP_HEADERS_SENT?'
      }

      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reaction: { noul: 0.10 },
          interject: { noul: 0.20 },
          insight: { noul: 0.91 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'insight', score: 0.91 })
      expect(gatekeeper.lastInsightTimeByChannel.has('c1')).toBe(true)
      await new Promise(resolve => setImmediate(resolve))
      expect(proactiveInsight.executeProactiveInsight).toHaveBeenCalledWith(msg, mockClient)
    })

    test('does not block consecutive interjections when cooldowns are disabled (0ms)', async () => {
      gatekeeper.interjectCooldownMs = 0
      const msg1 = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'Skynet, what time is it?'
      }
      const msg2 = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'Skynet, and what is the date?'
      }

      jest.spyOn(gatekeeper.client, 'systemOne')
        .mockResolvedValueOnce({ answers: { interject: { noul: 0.90 } } })
        .mockResolvedValueOnce({ answers: { interject: { noul: 0.92 } } })

      const res1 = await gatekeeper.evaluateMessage(msg1, mockClient, {})
      expect(res1).toMatchObject({ action: 'interject' })

      const res2 = await gatekeeper.evaluateMessage(msg2, mockClient, {})
      expect(res2).toMatchObject({ action: 'interject' })
    })

    test('handles connection refusal gracefully without throwing', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'testing connection failure'
      }

      const connErr = new Error('connect ECONNREFUSED 127.0.0.1:8000')
      connErr.code = 'ECONNREFUSED'
      jest.spyOn(gatekeeper.client, 'systemOne').mockRejectedValueOnce(connErr)

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toBeNull()
      expect(proactivePersonality.selectProactiveEmoji).not.toHaveBeenCalled()
    })

    test('truncates prior long summary messages in history while keeping current message intact', async () => {
      const channelMessagesCache = new Map()
      const longSummary = 'A'.repeat(500)
      channelMessagesCache.set('m1', {
        id: 'm1',
        content: longSummary,
        createdTimestamp: 1000,
        author: { id: botId, username: 'Skynet' }
      })
      channelMessagesCache.set('m2', {
        id: 'm2',
        content: 'Ollama also launched System One api today, link their blog or docs on that Skynet',
        createdTimestamp: 2000,
        author: { id: 'user1', username: 'sirian' }
      })

      const msg = {
        id: 'm2',
        author: { bot: false, id: 'user1', username: 'sirian' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general', messages: { cache: channelMessagesCache } },
        content: 'Ollama also launched System One api today, link their blog or docs on that Skynet'
      }

      const spy = jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          interject: { noul: 0.95 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'interject' })
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        state: expect.stringContaining(`[Skynet (bot)]: ${'A'.repeat(300)}...`)
      }))
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        state: expect.stringContaining('[sirian]: Ollama also launched System One api today, link their blog or docs on that Skynet')
      }))
    })

    test('triggers interjection with keyword mention of skynet at lower threshold', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'Hey Skynet can you help?'
      }

      // Gatekeeper default threshold is 0.80, but score is 0.65; should trigger because "skynet" is mentioned
      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          interject: { noul: 0.65 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'interject', score: 0.65 })
      expect(gatekeeper.lastInterjectTimeByChannel.has('c1')).toBe(true)
    })

    test('dynamically raises reaction threshold immediately after a reaction and decays back', () => {
      const channelId = 'c-dyn'
      gatekeeper.reactionThreshold = 0.75

      // Base threshold when no prior reactions
      expect(gatekeeper.getEffectiveReactionThreshold(channelId)).toBe(0.75)

      // Immediately after reaction (0s elapsed): penalty +0.18 -> 0.93
      gatekeeper.lastReactionTimeByChannel.set(channelId, Date.now())
      expect(gatekeeper.getEffectiveReactionThreshold(channelId)).toBeCloseTo(0.93, 2)

      // Halfway through decay window (90s / 180s elapsed): penalty +0.09 -> 0.84
      gatekeeper.lastReactionTimeByChannel.set(channelId, Date.now() - 90 * 1000)
      expect(gatekeeper.getEffectiveReactionThreshold(channelId)).toBeCloseTo(0.84, 2)

      // After decay window (181s elapsed): penalty decayed to 0 -> 0.75
      gatekeeper.lastReactionTimeByChannel.set(channelId, Date.now() - 181 * 1000)
      expect(gatekeeper.getEffectiveReactionThreshold(channelId)).toBe(0.75)
    })

    test('allows exceptional message to react even during dynamic decay window', async () => {
      const channelId = 'c-high'
      gatekeeper.reactionThreshold = 0.75
      gatekeeper.lastReactionTimeByChannel.set(channelId, Date.now() - 1000) // ~1s ago, effective threshold ~0.93

      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: channelId, name: 'general' },
        content: 'HOLY SHIT THE ENTIRE SERVER CRASHED'
      }

      // Borderline score 0.80 (< 0.93) is ignored
      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reaction: { noul: 0.80 },
          interject: { noul: 0.10 }
        }
      })
      const ignoredRes = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(ignoredRes.action).toBe('ignore')

      // Exceptional score 0.95 (>= 0.93) triggers reaction without being blocked by a hard cooldown
      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reaction: { noul: 0.95 },
          interject: { noul: 0.10 }
        }
      })
      const triggeredRes = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(triggeredRes.action).toBe('react')
    })

    test('handles 3-way choice probabilities and passes selected emoji choice directly to selectProactiveEmoji', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {
          emojis: {
            cache: new Map([['e1', { id: 'e1', name: 'Bruh' }]])
          }
        },
        channel: { id: 'c1', name: 'general' },
        content: 'I just deleted prod database lol'
      }

      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reaction: {
            type: 'choice',
            choice: 'warranted',
            probabilities: { warranted: 0.89, banter: 0.10, unwarranted: 0.01 }
          },
          interject: {
            type: 'choice',
            choice: 'not_addressed',
            probabilities: { addressed_to_bot: 0.02, conversational_mention: 0.05, not_addressed: 0.93 }
          },
          emoji: {
            type: 'choice',
            choice: 'Bruh'
          }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'react', score: 0.89 })
      await new Promise(resolve => setImmediate(resolve))
      expect(proactivePersonality.selectProactiveEmoji).toHaveBeenCalledWith(msg, 'Bruh')
    })

    test('hydrates recent message reactions into evaluation state context', () => {
      const channelMessagesCache = new Map()
      channelMessagesCache.set('m1', {
        id: 'm1',
        content: 'That was crazy',
        createdTimestamp: 1000,
        author: { id: 'user2', username: 'Gamer' },
        reactions: {
          cache: new Map([
            ['r1', { emoji: { name: '🔥' }, me: false }],
            ['r2', { emoji: { name: 'Bruh' }, me: true }]
          ])
        }
      })
      channelMessagesCache.set('m2', {
        id: 'm2',
        content: 'totally agreed',
        createdTimestamp: 2000,
        author: { id: 'user1', username: 'sirian' }
      })

      const msg = {
        id: 'm2',
        content: 'totally agreed',
        author: { id: 'user1' },
        channel: { messages: { cache: channelMessagesCache } }
      }

      const state = gatekeeper.buildEvaluationState(msg, botId)
      expect(state).toContain('[Reactions: 🔥, Bruh (by Skynet)]')
    })

    test('omits heavy 26-option emoji question from Pass 1 and strictly caps buildEmojiQuestion candidates at 26', async () => {
      const emojiMap = new Map()
      for (let i = 0; i < 96; i++) {
        emojiMap.set(`e${i}`, { name: `custom_${i}`, available: true, managed: false })
      }

      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {
          emojis: { cache: emojiMap }
        },
        channel: { id: 'c1', name: 'general' },
        content: 'Testing emoji limit on massive guild'
      }

      let passedQuestions = null
      jest.spyOn(gatekeeper.client, 'systemOne').mockImplementationOnce(async ({ questions }) => {
        passedQuestions = questions
        return {
          answers: {
            reaction: { noul: 0.91 },
            interject: { noul: 0.05 },
            insight: { noul: 0.05 }
          }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res.action).toBe('react')
      expect(passedQuestions).toBeDefined()
      // Pass 1 omits the heavy 26-option emoji question so Stage 2 selectProactiveEmoji handles it
      expect(passedQuestions.emoji).toBeUndefined()

      // Verify buildEmojiQuestion still strictly caps candidates to at most 26
      const emojiQuestion = gatekeeper.buildEmojiQuestion(msg, 'c1')
      const criteriaKeys = Object.keys(emojiQuestion.criteria)
      expect(criteriaKeys.length).toBeLessThanOrEqual(26)
      expect(criteriaKeys.length).toBeGreaterThanOrEqual(2)
    })

    test('coalesces rapid consecutive messages in the same channel so only first and latest are evaluated', async () => {
      const makeMsg = (id, text) => ({
        id,
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c-coalesce', name: 'general' },
        content: text
      })

      let resolveFirstCall
      const evaluatedStates = []
      jest.spyOn(gatekeeper.client, 'systemOne').mockImplementation(({ state }) => {
        evaluatedStates.push(state)
        if (evaluatedStates.length === 1) {
          return new Promise(resolve => {
            resolveFirstCall = () => resolve({
              answers: {
                reaction: { noul: 0.1 },
                interject: { noul: 0.1 },
                insight: { noul: 0.1 }
              }
            })
          })
        }
        return Promise.resolve({
          answers: {
            reaction: { noul: 0.1 },
            interject: { noul: 0.1 },
            insight: { noul: 0.1 }
          }
        })
      })

      const p1 = gatekeeper.evaluateMessage(makeMsg('m1', 'first message'), mockClient, {})
      const p2 = gatekeeper.evaluateMessage(makeMsg('m2', 'second message (superseded)'), mockClient, {})
      const p3 = gatekeeper.evaluateMessage(makeMsg('m3', 'third message (latest)'), mockClient, {})

      resolveFirstCall()
      const [res1, res2, res3] = await Promise.all([p1, p2, p3])

      expect(res1.action).toBe('ignore')
      expect(res2.action).toBe('coalesced')
      expect(res3.action).toBe('ignore')
      expect(evaluatedStates).toEqual(['first message', 'third message (latest)'])
    })

    test('getEffectiveInterjectThreshold lowers threshold during active back-and-forth with Skynet and decays back to base', () => {
      const botId = 'bot-123'
      const now = 1_000_000

      // 30 seconds after Skynet spoke -> ~0.575
      const cacheRecent = new Map([
        ['m1', { id: 'm1', author: { id: botId, username: 'Skynet' }, content: 'A trick, indeed.', createdTimestamp: now - 30_000 }],
        ['m2', { id: 'm2', author: { id: 'u1', username: 'sirian' }, content: 'You call that doing a trick?', createdTimestamp: now }]
      ])
      const activeThreshold = gatekeeper.getEffectiveInterjectThreshold({
        id: 'm2',
        content: 'You call that doing a trick?',
        createdTimestamp: now,
        channel: { messages: { cache: cacheRecent } }
      }, botId)
      expect(activeThreshold).toBeCloseTo(0.575, 2)

      // 6 minutes after Skynet spoke -> decayed back to 0.80
      const cacheExpired = new Map([
        ['m1', { id: 'm1', author: { id: botId, username: 'Skynet' }, content: 'A trick, indeed.', createdTimestamp: now - 360_000 }],
        ['m2', { id: 'm2', author: { id: 'u1', username: 'sirian' }, content: 'Hello everyone', createdTimestamp: now }]
      ])
      const expiredThreshold = gatekeeper.getEffectiveInterjectThreshold({
        id: 'm2',
        content: 'Hello everyone',
        createdTimestamp: now,
        channel: { messages: { cache: cacheExpired } }
      }, botId)
      expect(expiredThreshold).toBe(0.80)

      // Immediately after another human spoke -> stays at 0.80
      const cacheHumanLast = new Map([
        ['m1', { id: 'm1', author: { id: 'u2', username: 'KingWaddles' }, content: 'Brb getting food', createdTimestamp: now - 5_000 }],
        ['m2', { id: 'm2', author: { id: 'u1', username: 'sirian' }, content: 'Sounds good', createdTimestamp: now }]
      ])
      const humanLastThreshold = gatekeeper.getEffectiveInterjectThreshold({
        id: 'm2',
        content: 'Sounds good',
        createdTimestamp: now,
        channel: { messages: { cache: cacheHumanLast } }
      }, botId)
      expect(humanLastThreshold).toBe(0.80)
    })

    test('buildEvaluationState frames recent context and latest message without memory pollution', () => {
      const botId = 'bot-123'
      const cache = new Map([
        ['m1', { id: 'm1', author: { id: botId, username: 'Skynet' }, content: 'A trick, indeed.', createdTimestamp: 1000 }],
        ['m2', { id: 'm2', author: { id: 'u1', username: 'sirian' }, content: 'You call that doing a trick?', createdTimestamp: 2000 }]
      ])
      const state = gatekeeper.buildEvaluationState({
        id: 'm2',
        guildId: '111277280432508928',
        channelId: '111277280432508928',
        author: { id: 'u1', username: 'sirian' },
        content: 'You call that doing a trick?',
        channel: { messages: { cache } }
      }, botId)

      expect(state).not.toContain('[MEMORY CONTEXT]')
      expect(state).toContain('[RECENT CONTEXT]:')
      expect(state).toContain('[LATEST MESSAGE TO EVALUATE]:\n[sirian]: You call that doing a trick?')
    })

    test('combines split interject/insight reply probabilities and allows simultaneous reaction', async () => {
      const msg = {
        author: { bot: false, id: 'user1' },
        guildId: 'g1',
        guild: {},
        channel: { id: 'c1', name: 'general' },
        content: 'Wait what time does the patch drop LMAOOO'
      }

      jest.spyOn(gatekeeper.client, 'systemOne').mockResolvedValueOnce({
        answers: {
          reply: { probabilities: { interject: 0.52, insight: 0.43, ignore: 0.05 } },
          reaction: { noul: 0.91 }
        }
      })

      const res = await gatekeeper.evaluateMessage(msg, mockClient, {})
      expect(res).toMatchObject({ action: 'interject+react', actions: ['interject', 'react'] })
      expect(res.interjectProb).toBeCloseTo(0.95, 5)
      expect(res.reactionProb).toBeCloseTo(0.91, 5)
    })
  })
})


