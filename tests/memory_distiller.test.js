jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}))

const agentMemory = require('../core/memory')
const { distillTurn, distillAmbientMessage } = require('../util/chat/MemoryDistiller')

describe('AgentMemory Scoped & Structured Summary', () => {
  beforeEach(() => {
    agentMemory._data = {}
  })

  test('hides internal bookkeeping keys from getSummary by default', () => {
    agentMemory.set('server.proactive.proactive_presence', 'true', -1, 'guild-1')
    agentMemory.set('proactive.last_msg.ch1', '12345', 1, 'guild-1')
    agentMemory.set('minesweeper.undefined', '[object Object]', 30, 'guild-1')
    agentMemory.set('behavior.style', 'stay sharp and concise', 30, 'guild-1')

    const summary = agentMemory.getSummary('guild-1', 4000)
    expect(summary).toContain('behavior.style')
    expect(summary).not.toContain('proactive_presence')
    expect(summary).not.toContain('proactive.last_msg')
    expect(summary).not.toContain('minesweeper')
  })

  test('isolates channel/thread-scoped memories to their own channelId', () => {
    agentMemory.set('thread.t1.context', 'Debugging audio latency in voice', 7, 'guild-1', 't1')
    agentMemory.set('thread.t2.context', 'Planning Saturday WoW raid', 7, 'guild-1', 't2')

    const sum1 = agentMemory.getSummary('guild-1', 4000, { channelId: 't1' })
    expect(sum1).toContain('[ACTIVE THREAD / CHANNEL MEMORY]')
    expect(sum1).toContain('Debugging audio latency in voice')
    expect(sum1).not.toContain('Planning Saturday WoW raid')

    const sum2 = agentMemory.getSummary('guild-1', 4000, { channelId: 't2' })
    expect(sum2).toContain('Planning Saturday WoW raid')
    expect(sum2).not.toContain('Debugging audio latency in voice')
  })

  test('filters user.* memories to active participants to prevent global tone bleed', () => {
    agentMemory.set('user.lushylee.tone', 'Warm and soft tone', -1, null)
    agentMemory.set('user.sirian.os', 'macOS Apple Silicon', -1, null)

    const forSirian = agentMemory.getSummary('guild-1', 4000, { activeUsers: ['sirian'] })
    expect(forSirian).toContain('user.sirian.os')
    expect(forSirian).not.toContain('user.lushylee.tone')

    const forLushylee = agentMemory.getSummary('guild-1', 4000, { activeUsers: ['lushylee'] })
    expect(forLushylee).toContain('user.lushylee.tone')
    expect(forLushylee).not.toContain('user.sirian.os')
  })

  test('normalizes leading/trailing punctuation in activeUsers so _sleepyking matches user.sleepyking.*', () => {
    agentMemory.set('user.sleepyking.coaching_focus', 'Duos and 1s rotation', 30, null)

    const summary = agentMemory.getSummary('guild-1', 4000, { activeUsers: ['_sleepyking'] })
    expect(summary).toContain('user.sleepyking.coaching_focus')
  })
})

describe('MemoryDistiller (System-1-Gated Background Distillation)', () => {
  beforeEach(() => {
    agentMemory._data = {}
    jest.clearAllMocks()
  })

  test('skips LLM extraction when all System 1 gate scores are below threshold', async () => {
    const mockS1 = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          has_thread_context: { noul: 0.12 },
          has_user_fact: { noul: 0.08 },
          has_user_correction: { noul: 0.03 },
          has_server_event: { noul: 0.05 }
        }
      })
    }
    const mockOllama = jest.fn()

    const res = await distillTurn({
      userPrompt: 'lol nice',
      assistantReply: 'Indeed.',
      guildId: 'guild-1',
      channelId: 'thread-1',
      isThread: true,
      userName: 'sirian',
      system1Client: mockS1,
      queryOllamaFn: mockOllama,
      memory: agentMemory
    })

    expect(res.distilled).toBe(false)
    expect(res.reason).toBe('below_threshold')
    expect(mockOllama).not.toHaveBeenCalled()
  })

  test('extracts and persists scoped thread context, user facts, lessons, and server events when gated', async () => {
    const mockS1 = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          has_thread_context: { noul: 0.91 },
          has_user_fact: { noul: 0.88 },
          has_user_correction: { noul: 0.85 },
          has_server_event: { noul: 0.80 }
        }
      })
    }
    const mockOllama = jest.fn().mockResolvedValue({
      response: JSON.stringify({
        thread_context: 'Debugging raid roster; keep replies dry and 1-2 lines.',
        user_facts: [
          { user: 'sirian', topic: 'wow_class', value: 'Druid or Priest healer', permanent: true }
        ],
        lessons: [
          { slug: 'no_roster_footer', value: 'Do not append roster summaries unprompted', scope: 'channel' }
        ],
        server_event: 'Group agreed to raid Saturday at 8pm CST.'
      })
    })

    const res = await distillTurn({
      userPrompt: 'Stop adding the roster footer! Also I main Druid or Priest healer, and we are raiding Saturday 8pm.',
      assistantReply: 'Understood. Dropped the footer and noted Saturday 8pm.',
      guildId: 'guild-1',
      channelId: 'thread-99',
      channelName: 'raid-planning',
      isThread: true,
      userName: 'sirian',
      system1Client: mockS1,
      queryOllamaFn: mockOllama,
      memory: agentMemory
    })

    expect(res.distilled).toBe(true)
    expect(res.written).toEqual(expect.arrayContaining([
      'thread.thread-99.context',
      'user.sirian.wow_class',
      'channel.thread-99.lesson_no_roster_footer',
      'server.recent_topics'
    ]))

    // Verify channel isolation via getSummary
    const summaryInThread = agentMemory.getSummary('guild-1', 4000, {
      channelId: 'thread-99',
      activeUsers: ['sirian']
    })
    expect(summaryInThread).toContain('Debugging raid roster')
    expect(summaryInThread).toContain('Druid or Priest healer')
    expect(summaryInThread).toContain('Do not append roster summaries unprompted')
    expect(summaryInThread).toContain('Saturday at 8pm CST')

    const summaryOtherChannel = agentMemory.getSummary('guild-1', 4000, {
      channelId: 'channel-other',
      activeUsers: ['otheruser']
    })
    expect(summaryOtherChannel).not.toContain('Debugging raid roster')
    expect(summaryOtherChannel).not.toContain('Druid or Priest healer')
    expect(summaryOtherChannel).not.toContain('Do not append roster summaries unprompted')
    expect(summaryOtherChannel).toContain('Saturday at 8pm CST')
  })

  test('distillAmbientMessage captures durable facts from regular server chat without @Skynet', async () => {
    const mockOllama = jest.fn().mockResolvedValue({
      response: JSON.stringify({
        thread_context: null,
        user_facts: [
          { user: 'termolian', topic: 'drink_preference', value: 'Rye and ginger ale', permanent: true }
        ],
        server_event: null
      })
    })

    const res = await distillAmbientMessage({
      evaluationState: '[termolian]: Rye and ginger is my go too',
      guildId: 'guild-1',
      channelId: 'ch-1',
      channelName: 'general-chat',
      userName: 'termolian',
      queryOllamaFn: mockOllama,
      memory: agentMemory
    })

    expect(res.distilled).toBe(true)
    expect(res.written).toContain('user.termolian.drink_preference')
    expect(agentMemory.get('user.termolian.drink_preference')).toBe('Rye and ginger ale')
  })
})
