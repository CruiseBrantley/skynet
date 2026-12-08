const EventEmitter = require('events')
const askUserAction = require('../util/actions/ask_user')

function createMockCollector () {
  const emitter = new EventEmitter()
  emitter.ended = false
  emitter.stop = jest.fn((reason) => {
    if (emitter.ended) return
    emitter.ended = true
    emitter.emit('end', new Map(), reason || 'user')
  })
  return emitter
}

function createMockChannel () {
  const btnCollector = createMockCollector()
  const msgCollector = createMockCollector()

  const promptMsg = {
    edit: jest.fn().mockResolvedValue(undefined),
    createMessageComponentCollector: jest.fn(() => btnCollector)
  }

  const channel = {
    id: 'chan-123',
    send: jest.fn().mockResolvedValue(promptMsg),
    createMessageCollector: jest.fn(() => msgCollector)
  }

  return { channel, promptMsg, btnCollector, msgCollector }
}

describe('ask_user action', () => {
  test('returns error when question is missing', async () => {
    const { channel } = createMockChannel()
    const res = await askUserAction.execute({}, channel, {}, { userId: 'u1' })
    expect(res.success).toBe(false)
    expect(res.error).toMatch(/question/i)
  })

  test('resolves when requester clicks a button and ignores non-requester clicks', async () => {
    const { channel, promptMsg, btnCollector, msgCollector } = createMockChannel()

    const execPromise = askUserAction.execute(
      {},
      channel,
      {
        question: 'Which time works best?',
        options: ['6:30 PM CST', '7:30 PM CST', '8:00 PM CST'],
        default_option: '7:30 PM CST'
      },
      { userId: 'user-1' }
    )

    // Let channel.send settle
    await new Promise(resolve => setImmediate(resolve))

    expect(channel.send).toHaveBeenCalledTimes(1)
    const sentPayload = channel.send.mock.calls[0][0]
    expect(sentPayload.embeds[0].data.footer.text).toContain('defaults to "7:30 PM CST"')

    // Non-requester clicks button
    const intruderBtn = {
      user: { id: 'user-2' },
      customId: 'ask_user_nonce_0',
      reply: jest.fn().mockResolvedValue(undefined),
      deferUpdate: jest.fn().mockResolvedValue(undefined)
    }
    btnCollector.emit('collect', intruderBtn)
    await new Promise(resolve => setImmediate(resolve))
    expect(intruderBtn.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: [64] }))
    expect(intruderBtn.deferUpdate).not.toHaveBeenCalled()

    // Requester clicks option 2
    const requesterBtn = {
      user: { id: 'user-1' },
      customId: 'ask_user_nonce_2',
      reply: jest.fn().mockResolvedValue(undefined),
      deferUpdate: jest.fn().mockResolvedValue(undefined)
    }
    btnCollector.emit('collect', requesterBtn)

    const result = await execPromise
    expect(result).toEqual({
      success: true,
      answered: true,
      answer: '8:00 PM CST',
      via: 'button',
      selectedIndex: 2
    })
    expect(requesterBtn.deferUpdate).toHaveBeenCalledTimes(1)
    expect(msgCollector.stop).toHaveBeenCalledWith('answered')
    expect(promptMsg.edit).toHaveBeenCalledTimes(1)
  })

  test('resolves when requester replies via chat message', async () => {
    const { channel, promptMsg, msgCollector } = createMockChannel()

    const execPromise = askUserAction.execute(
      {},
      channel,
      {
        question: 'What playlist name should I use?'
      },
      { userId: 'user-1' }
    )

    await new Promise(resolve => setImmediate(resolve))

    msgCollector.emit('collect', {
      author: { id: 'user-1', bot: false },
      content: 'Chill Synthwave'
    })

    const result = await execPromise
    expect(result).toEqual({
      success: true,
      answered: true,
      answer: 'Chill Synthwave',
      via: 'message'
    })
    expect(promptMsg.edit).toHaveBeenCalledTimes(1)
  })

  test('applies default_option automatically on timeout when provided', async () => {
    const { channel, promptMsg, btnCollector } = createMockChannel()

    const execPromise = askUserAction.execute(
      {},
      channel,
      {
        question: 'Which format do you want?',
        options: ['Summary', 'Detailed'],
        default_option: 'Summary',
        timeout_seconds: 30
      },
      { userId: 'user-1' }
    )

    await new Promise(resolve => setImmediate(resolve))

    btnCollector.emit('end', new Map(), 'time')

    const result = await execPromise
    expect(result).toMatchObject({
      success: true,
      answered: false,
      timedOut: true,
      defaultUsed: true,
      answer: 'Summary',
      via: 'default',
      selectedIndex: 0
    })
    expect(result.message).toContain('Summary')
    expect(promptMsg.edit).toHaveBeenCalledTimes(1)
    const editedEmbed = promptMsg.edit.mock.calls[0][0].embeds[0].data
    expect(editedEmbed.footer.text).toContain('using default: Summary')
  })

  test('does not invent a default on timeout when default_option is omitted', async () => {
    const { channel, promptMsg, btnCollector } = createMockChannel()

    const execPromise = askUserAction.execute(
      {},
      channel,
      {
        question: 'Delete all queued reminders?',
        options: ['Yes, delete all', 'Cancel'],
        timeout_seconds: 20
      },
      { userId: 'user-1' }
    )

    await new Promise(resolve => setImmediate(resolve))

    btnCollector.emit('end', new Map(), 'time')

    const result = await execPromise
    expect(result).toMatchObject({
      success: true,
      answered: false,
      timedOut: true,
      defaultUsed: false
    })
    expect(result.answer).toBeUndefined()
    expect(result.message).toMatch(/cancel safely/i)
    expect(promptMsg.edit).toHaveBeenCalledTimes(1)
  })

  test('tracks active prompt and consumed message IDs via isAwaitingReply', async () => {
    const { channel, msgCollector } = createMockChannel()

    expect(askUserAction.isAwaitingReply('chan-123', 'user-1', 'msg-99')).toBe(false)

    const execPromise = askUserAction.execute(
      {},
      channel,
      { question: 'Which city?' },
      { userId: 'user-1' }
    )

    await new Promise(resolve => setImmediate(resolve))

    expect(askUserAction.isAwaitingReply('chan-123', 'user-1', 'msg-99')).toBe(true)
    expect(askUserAction.isAwaitingReply('chan-123', 'user-2', 'msg-99')).toBe(false)
    expect(askUserAction.isAwaitingReply('chan-other', 'user-1', 'msg-99')).toBe(false)

    msgCollector.emit('collect', {
      id: 'msg-99',
      author: { id: 'user-1', bot: false },
      content: 'Fayetteville, AR'
    })

    await execPromise

    // Channel/user is no longer awaiting a new reply, but the consumed message ID stays flagged
    expect(askUserAction.isAwaitingReply('chan-123', 'user-1', 'msg-100')).toBe(false)
    expect(askUserAction.isAwaitingReply('chan-123', 'user-1', 'msg-99')).toBe(true)
  })
})
