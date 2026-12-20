const fs = require('fs')
const path = require('path')
const AgentTurnManager = require('../util/chat/AgentTurnManager')
const runCode = require('../util/actions/run_code')
const { DiscordAdapter } = require('../adapters/discord')
const { urlToSearchQuery } = require('../util/actions/web_search')

describe('Turn, URL Verification, Artifact & Mirror Regressions', () => {
  const mockInteraction = {
    user: { id: 'owner_1', username: 'sirian' },
    userId: 'owner_1',
    channel: { id: 'dm_1', type: 1, send: jest.fn().mockResolvedValue({}) },
    guildId: null,
    isDM: true,
    isOwner: true,
    client: { commands: new Map() },
    showStatus: jest.fn().mockResolvedValue(undefined)
  }

  test('UrlVerifier retries do NOT consume pendingPromptCount, and exhausted intent triggers forced synthesis', async () => {
    // Sequence:
    // Step 1: tool call (web_search)
    // Step 2: short "Let me check..." -> caught by System 1 (pendingPromptCount = 1)
    // Step 3: draft with hallucinated URL -> caught by UrlVerifier (urlVerifyCount = 1, pendingPromptCount stays 1!)
    // Step 4: short "Let me try again..." -> caught by System 1 (pendingPromptCount = 2)
    // Step 5: ANOTHER short "Let me look one more time..." -> pendingPromptCount exhausted -> forced tools:[] synthesis!
    // Step 6 (forced synthesis): real complete answer delivered!
    const mockQuery = jest.fn()
      .mockResolvedValueOnce({
        message: {
          content: '',
          tool_calls: [{ function: { name: 'recall', arguments: { key: 'test_key' } } }]
        }
      })
      .mockResolvedValueOnce({
        message: { content: 'Let me check the results for you.' }
      })
      .mockResolvedValueOnce({
        message: { content: 'Check out https://www.amazon.com/dp/B0FAKEASIN1 for the tripod. '.repeat(6) }
      })
      .mockResolvedValueOnce({
        message: { content: 'Let me try searching one more time.' }
      })
      .mockResolvedValueOnce({
        message: { content: 'Let me check another retailer.' }
      })
      .mockResolvedValueOnce({
        message: { content: 'Here is the complete summary of the spotting scope tripods found so far without unverified links.' }
      })

    const mockVerifyUrls = jest.fn(async (draft) => {
      if (draft.includes('B0FAKEASIN1')) {
        return {
          broken: [{ url: 'https://www.amazon.com/dp/B0FAKEASIN1', ok: false, status: 0, reason: 'ungrounded product ID' }],
          checked: 1
        }
      }
      return { broken: [], checked: 0 }
    })

    const mockSystem1 = {
      systemOne: jest.fn().mockResolvedValue({
        answers: { intermediate_intent: { noul: 0.99 } }
      })
    }

    const tm = new AgentTurnManager({
      botName: 'Skynet',
      queryOllamaWithContext: mockQuery,
      system1Client: mockSystem1,
      verifyDraftUrls: mockVerifyUrls
    })

    const res = await tm.executeTurn({
      interaction: mockInteraction,
      database: {},
      channelHistory: { messages: [{ role: 'user', content: 'Find me a tripod link' }] },
      ollamaContext: { tools: [{ type: 'function', function: { name: 'recall' } }] },
      maxSteps: 12
    })

    expect(res.success).toBe(true)
    expect(mockVerifyUrls).toHaveBeenCalled()
    // Forced synthesis ran with tools: [] and replaced the dangling "Let me..." promise
    const lastCallOpts = mockQuery.mock.calls[mockQuery.mock.calls.length - 1][1]
    expect(lastCallOpts.tools).toEqual([])
    expect(res.replyContent).toContain('complete summary of the spotting scope tripods')
    expect(res.replyContent).not.toContain('Let me')
  })

  test('UrlVerifier strips confirmed broken URLs if URL retries are exhausted', async () => {
    const fakeDraft = 'Here is the product page: https://www.amazon.com/dp/B0DEADLINK9 — great tripod with solid reviews and aluminum legs. '.repeat(4)
    const mockQuery = jest.fn()
      .mockResolvedValueOnce({ message: { content: fakeDraft } })
      .mockResolvedValueOnce({ message: { content: fakeDraft } })
      .mockResolvedValueOnce({ message: { content: fakeDraft } })

    const mockVerifyUrls = jest.fn().mockResolvedValue({
      broken: [{ url: 'https://www.amazon.com/dp/B0DEADLINK9', ok: false, status: 404, reason: 'HTTP 404' }],
      checked: 1
    })

    const tm = new AgentTurnManager({
      botName: 'Skynet',
      queryOllamaWithContext: mockQuery,
      verifyDraftUrls: mockVerifyUrls
    })

    const res = await tm.executeTurn({
      interaction: mockInteraction,
      database: {},
      channelHistory: { messages: [{ role: 'user', content: 'Give me the link' }] },
      ollamaContext: {},
      maxSteps: 8
    })

    expect(res.success).toBe(true)
    expect(res.replyContent).not.toContain('B0DEADLINK9')
    expect(res.replyContent).toContain('*(unverified link removed)*')
  })

  test('run_code detects artifacts in subdirectories and rescues /tmp files', async () => {
    const uploaded = []
    const fakeChannel = {
      send: jest.fn(async (payload) => {
        uploaded.push(...payload.files.map(f => ({ name: f.name, size: f.attachment.length })))
      })
    }

    const rSub = await runCode.execute(null, fakeChannel, {
      language: 'javascript',
      code: 'import fs from "fs"; fs.mkdirSync("charts", { recursive: true }); fs.writeFileSync("charts/out.csv", "a,b\\n1,2");'
    })
    expect(rSub.success).toBe(true)
    expect(rSub.uploaded_to_channel).toEqual(['out.csv'])

    const tmpFile = `/tmp/skynet_unit_rescue_${Date.now()}.csv`
    const rTmp = await runCode.execute(null, fakeChannel, {
      language: 'javascript',
      code: `import fs from "fs"; fs.writeFileSync("${tmpFile}", "x,y\\n3,4");`
    })
    expect(rTmp.success).toBe(true)
    expect(rTmp.uploaded_to_channel).toEqual([path.basename(tmpFile)])
    expect(fs.existsSync(tmpFile)).toBe(false) // Cleaned up after upload
  })

  test('urlToSearchQuery extracts query param from blocked search URLs instead of "search"', () => {
    expect(urlToSearchQuery('https://camelcamelcamel.com/search?sq=Vortex+Crossfire+HD+20-60x80'))
      .toBe('Vortex Crossfire HD 20-60x80')
    expect(urlToSearchQuery('https://www.amazon.com/s?k=spotting+scope+tripod'))
      .toBe('spotting scope tripod')
  })

  test('DiscordAdapter.mirrorWebTurnToUser renders prompt above reply chronologically without raw backticks in footer', async () => {
    const sentPayloads = []
    const fakeUser = {
      id: 'owner_1',
      username: 'sirian',
      globalName: 'Sirian',
      displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/1/a.png',
      dmChannel: {
        send: jest.fn(async (p) => {
          sentPayloads.push(p)
          return { id: 'msg_1' }
        })
      }
    }
    const adapter = new DiscordAdapter({ core: null })
    adapter.client = {
      user: { username: 'Skynet', displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/2/b.png' },
      users: { fetch: jest.fn().mockResolvedValue(fakeUser) }
    }

    const longReply = 'Detailed answer section. '.repeat(60)
    await adapter.mirrorWebTurnToUser('owner_1', 'What is the best tripod?', longReply, [{ name: 'web_search' }, { name: 'web_search' }])

    expect(sentPayloads.length).toBe(1)
    const embedData = sentPayloads[0].embeds[0].toJSON()
    // Prompt blockquote appears BEFORE the reply in description
    expect(embedData.description.startsWith('> What is the best tripod?')).toBe(true)
    expect(embedData.description).toContain('Detailed answer section.')
    // Footer has deduplicated tools and no raw markdown backticks
    expect(embedData.footer.text).toBe('Web Chat · web_search')
  })

  test('AgentTurnManager allows intentional SILENT completion after add_reaction and deletes thinking placeholder', async () => {
    const deleteReply = jest.fn().mockResolvedValue(undefined)
    const editReply = jest.fn().mockResolvedValue(undefined)
    const reactInteraction = {
      ...mockInteraction,
      guildId: 'guild_1',
      isDM: false,
      deleteReply,
      editReply,
      channel: {
        id: 'ch_1',
        send: jest.fn().mockResolvedValue({}),
        messages: {
          fetch: jest.fn().mockResolvedValue({ id: 'm1', react: jest.fn().mockResolvedValue({}) })
        }
      }
    }

    const mockQuery = jest.fn()
      .mockResolvedValueOnce({
        message: {
          content: '',
          tool_calls: [{ function: { name: 'add_reaction', arguments: { emoji: '👍', messageId: 'm1' } } }]
        }
      })
      .mockResolvedValueOnce({
        message: { content: 'SILENT' }
      })

    const tm = new AgentTurnManager({
      botName: 'Skynet',
      queryOllamaWithContext: mockQuery
    })

    const res = await tm.executeTurn({
      interaction: reactInteraction,
      database: {},
      channelHistory: { messages: [{ role: 'user', content: "don't forget to claim thissss" }] },
      ollamaContext: { tools: [{ type: 'function', function: { name: 'add_reaction' } }] },
      maxSteps: 5
    })

    expect(res.success).toBe(true)
    expect(res.replyContent).toBe('')
    expect(deleteReply).toHaveBeenCalledTimes(1)
    expect(editReply).not.toHaveBeenCalled()
  })
})
