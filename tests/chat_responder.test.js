const DiscordResponder = require('../util/chat/DiscordResponder')

describe('DiscordResponder', () => {
  let responder
  let mockInteraction
  let sharedState

  beforeEach(() => {
    responder = new DiscordResponder({ botName: 'Skynet' })
    mockInteraction = {
      editReply: jest.fn().mockResolvedValue(),
      deleteReply: jest.fn().mockResolvedValue(),
      fetchReply: jest.fn().mockResolvedValue({
        react: jest.fn().mockResolvedValue()
      }),
      followUp: jest.fn().mockResolvedValue()
    }
    sharedState = {
      primaryResponseUsed: false,
      primaryContent: null,
      visualActionExecuted: false
    }
  })

  test('Sends informative fallback reply if AI is silent and no actions were taken on interactive turn', async () => {
    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: '',
      sharedState
    })
    expect(mockInteraction.editReply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('I encountered an error formulating a response')
    }))
  })

  test('Preserves unicode bullet lists and sentences starting with bot name as a noun', async () => {
    const replyWithBullets = 'Skynet is online:\n• First item\n• Second item'
    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: replyWithBullets,
      sharedState
    })
    expect(mockInteraction.editReply).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Skynet is online:\n• First item\n• Second item'
    }))
  })

  test('Reacts with ✅ if AI is silent but a background action happened', async () => {
    sharedState.primaryResponseUsed = true
    sharedState.visualActionExecuted = false // Background task like 'remember'

    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: '', // Empty text
      sharedState
    })

    expect(mockInteraction.fetchReply).toHaveBeenCalled()
    const reply = await mockInteraction.fetchReply()
    expect(reply.react).toHaveBeenCalledWith('✅')
  })

  test('Does NOT react if a visual action was already executed (proof is there)', async () => {
    sharedState.primaryResponseUsed = true
    sharedState.visualActionExecuted = true // Like a Poll or Embed

    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: '',
      sharedState
    })

    // Should NOT react
    const reply = await mockInteraction.fetchReply()
    expect(reply.react).not.toHaveBeenCalled()
    // Should NOT delete if we want to preserve the visual?
    // Actually, if replyContent is empty, the logic at line 12 might trigger.
  })

  test('Preserves original text when merging AI followup', async () => {
    sharedState.primaryResponseUsed = true
    sharedState.primaryContent = 'Some original status'

    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: 'AI says hello',
      sharedState
    })

    expect(mockInteraction.editReply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('AI says hello')
    }))
  })

  test('Recovers streamed message via fetchReply().edit() and still delivers chunks 1+', async () => {
    const mockExistingMsg = {
      edit: jest.fn().mockResolvedValue()
    }
    mockInteraction.editReply.mockRejectedValueOnce(new Error('Rate limited'))
    mockInteraction.fetchReply = jest.fn().mockResolvedValue(mockExistingMsg)
    mockInteraction.followUp = jest.fn().mockResolvedValue()
    mockInteraction.streamToken = { hasEdited: jest.fn().mockReturnValue(true) }

    const longMessage = 'First chunk of text\n\n' + 'A'.repeat(1950) + '\n\nSecond chunk of text: ' + 'B'.repeat(500)

    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: longMessage,
      sharedState
    })

    expect(mockExistingMsg.edit).toHaveBeenCalled()
    expect(mockInteraction.followUp).toHaveBeenCalled()
  })

  test('splitMessage safely splits code blocks without orphan fences', () => {
    const { splitMessage } = require('../util/chat/splitMessage')
    const codeBlock = '```javascript\n' + 'const x = 1;\n'.repeat(200) + '```'
    const chunks = splitMessage(codeBlock)

    expect(chunks.length).toBeGreaterThan(1)
    // Chunk 0 must be closed with ```
    expect(chunks[0].trim().endsWith('```')).toBe(true)
    // Chunk 1 must be reopened with ```javascript
    expect(chunks[1].startsWith('```javascript')).toBe(true)
    // Final chunk must end with ```
    expect(chunks[chunks.length - 1].trim().endsWith('```')).toBe(true)
  })

  test('Falls back to channel.send when wasStreamed is false and editReply fails', async () => {
    mockInteraction.editReply.mockRejectedValueOnce(new Error('Network failure'))
    mockInteraction.channel = { send: jest.fn().mockResolvedValue() }
    mockInteraction.streamToken = { hasEdited: jest.fn().mockReturnValue(false) }

    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: 'Non-streamed fallback text',
      sharedState
    })

    expect(mockInteraction.channel.send).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Non-streamed fallback text'
    }))
  })

  test('Preserves markdown blockquotes while scrubbing internal thinking', async () => {
    const quoteText = 'Here is what it looks like:\n\n> Hey @LushyLee! Day 14 of your September mile.\n\nThat is all.'
    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: quoteText,
      sharedState
    })

    expect(mockInteraction.editReply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('> Hey @LushyLee! Day 14 of your September mile.')
    }))
  })

  test('splitMessage safely splits oversized single-line responses into <= 1900-char chunks', () => {
    const { splitMessage } = require('../util/chat/splitMessage')
    // Continuous 5000-char line without newlines
    const continuousLine = 'word '.repeat(1000) // 5000 chars
    const chunks = splitMessage(continuousLine)

    expect(chunks.length).toBeGreaterThanOrEqual(3)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(1900)
      expect(chunk.trim().length).toBeGreaterThan(0)
    }

    // 17,000 char line (similar to thermodynamics incident)
    const longString = '2 a e o a a i e a e i a i o a e e '.repeat(500)
    const longChunks = splitMessage(longString)
    expect(longChunks.length).toBeGreaterThanOrEqual(9)
    for (const chunk of longChunks) {
      expect(chunk.length).toBeLessThanOrEqual(1900)
      expect(chunk.trim().length).toBeGreaterThan(0)
    }
  })

  test('DiscordResponder scrubs thinking and status messages from final response', async () => {
    const thinkingText = '*Skynet is thinking...*\nHere is the real answer.'
    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: thinkingText,
      sharedState
    })

    expect(mockInteraction.editReply).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Here is the real answer.'
    }))
  })

  test('Proactive interjection: truncates to 400 chars, sends single editReply, never calls followUp', async () => {
    mockInteraction.isProactive = true
    const massiveText = 'This is a casual comment. ' + 'Very long text '.repeat(50)

    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: massiveText,
      sharedState
    })

    expect(mockInteraction.editReply).toHaveBeenCalledTimes(1)
    const callArg = mockInteraction.editReply.mock.calls[0][0]
    expect(callArg.content.length).toBeLessThanOrEqual(400)
    expect(callArg.content.startsWith('This is a casual comment.')).toBe(true)
    expect(mockInteraction.followUp).not.toHaveBeenCalled()
  })

  test('Proactive interjection: deletes reply when AI output is empty or whitespace', async () => {
    mockInteraction.isProactive = true

    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: '   <think>internal thought only</think>   ',
      sharedState
    })

    expect(mockInteraction.deleteReply).toHaveBeenCalledTimes(1)
    expect(mockInteraction.editReply).not.toHaveBeenCalled()
    expect(mockInteraction.followUp).not.toHaveBeenCalled()
  })

  test('Proactive interjection: deletes reply when AI output is NOOP or NONE', async () => {
    mockInteraction.isProactive = true

    await responder.sendFinalResponse({
      interaction: mockInteraction,
      replyContent: 'NOOP',
      sharedState
    })

    expect(mockInteraction.deleteReply).toHaveBeenCalledTimes(1)
    expect(mockInteraction.editReply).not.toHaveBeenCalled()
    expect(mockInteraction.followUp).not.toHaveBeenCalled()
  })
})



