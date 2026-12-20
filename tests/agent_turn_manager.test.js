const AgentTurnManager = require("../util/chat/AgentTurnManager")
const ActionExecutor = require("../util/ActionExecutor")

jest.mock("../logger")
jest.mock("../util/telemetry", () => ({
  trackCommandExecution: jest.fn().mockResolvedValue()
}))

describe("AgentTurnManager - First-Principles ReAct Engine", () => {
  let turnManager
  let mockInteraction
  let mockDatabase

  beforeEach(() => {
    jest.clearAllMocks()
    turnManager = new AgentTurnManager({ botName: "Skynet" })

    mockInteraction = {
      guildId: "guild-123",
      channelId: "chan-456",
      user: { id: "user-789", tag: "user#0001", username: "user" },
      member: { id: "user-789", nickname: "UserNick" },
      client: {
        user: { id: "bot-000" },
        commands: new Map()
      },
      channel: {
        id: "chan-456",
        send: jest.fn().mockResolvedValue({})
      },
      deferReply: jest.fn().mockResolvedValue({}),
      editReply: jest.fn().mockResolvedValue({}),
      followUp: jest.fn().mockResolvedValue({}),
      deleteReply: jest.fn().mockResolvedValue({})
    }

    mockDatabase = {}
  })

  test("getToolCatalogPrompt returns structured schema for registered actions", () => {
    const catalog = AgentTurnManager.getToolCatalogPrompt()
    expect(catalog).toContain("### TOOL-USE PROTOCOL & REGISTERED TOOLS ###")
    expect(catalog).toContain("read_state")
    expect(catalog).toContain("get_host_stats")
  })

  test("extractToolCalls parses multiple formats cleanly", () => {
    // Format 1: tool_calls JSON
    const res1 = turnManager.extractToolCalls(`{
  "tool_calls": [
    {"name": "read_state", "arguments": {"key": "test_key"}}
  ]
}`)
    expect(res1).toHaveLength(1)
    expect(res1[0].name).toBe("read_state")
    expect(res1[0].arguments.key).toBe("test_key")

    // Format 2: XML tool_call
    const res3 = turnManager.extractToolCalls(`<tool_call>{"name": "fetch_feed", "arguments": {"url": "https://example.com"}}</tool_call>`)
    expect(res3).toHaveLength(1)
    expect(res3[0].name).toBe("fetch_feed")
    expect(res3[0].arguments.url).toBe("https://example.com")

    // Format 3: Pure conversational (no tools)
    const res4 = turnManager.extractToolCalls("Hello! How can I assist you today?")
    expect(res4).toHaveLength(0)
  })

  test("executeTurn handles pure conversational response without tool calls", async () => {
    const mockQuery = jest.fn()
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: "The capital of France is Paris."
        }
      })
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: JSON.stringify({ has_pending_work: false })
        }
      })

    turnManager.queryOllamaWithContext = mockQuery

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "What is the capital of France?" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(result.replyContent).toBe("The capital of France is Paris.")
    expect(result.executedTools).toHaveLength(0)
    expect(mockQuery).toHaveBeenCalledTimes(1)
  })

  test("executeTurn handles multi-step tool call execution and observation feedback", async () => {
    const mockQuery = jest.fn()
      // Step 1: Model calls read_state tool
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: `{"tool_calls": [{"name": "read_state", "arguments": {"key": "d4_patch"}}]}`
        }
      })
      // Step 2: Model ingests observation and provides final answer
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: "The latest Diablo 4 patch is version 2.1.0."
        }
      })

    turnManager.queryOllamaWithContext = mockQuery

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "What is the current D4 patch in state?" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(result.replyContent).toBe("The latest Diablo 4 patch is version 2.1.0.")
    expect(result.executedTools).toHaveLength(1)
    expect(result.executedTools[0].name).toBe("read_state")
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  test("executeTurn detects cycle on 3 consecutive identical tool calls and injects warning", async () => {
    const mockQuery = jest.fn()
      // Step 1, 2, 3: Same tool call
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "", tool_calls: [{ function: { name: "get_host_stats", arguments: {} } }] }
      })
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "", tool_calls: [{ function: { name: "get_host_stats", arguments: {} } }] }
      })
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "", tool_calls: [{ function: { name: "get_host_stats", arguments: {} } }] }
      })
      // Step 4: Final resolution
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "System metrics retrieved." }
      })
      // Step 4b: Coordinator evaluation confirming completion
      .mockResolvedValueOnce({
        message: { role: "assistant", content: JSON.stringify({ has_pending_work: false }) }
      })

    turnManager.queryOllamaWithContext = mockQuery

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "Check stats" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(result.replyContent).toBe("System metrics retrieved.")
    expect(mockQuery).toHaveBeenCalledTimes(4)
  })

  test("executeTurn unlocks all tools on demand via load_all_tools meta-tool", async () => {
    const mockQuery = jest.fn()
      // Step 1: Model calls load_all_tools to unlock admin/system tools
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "", tool_calls: [{ function: { name: "load_all_tools", arguments: {} } }] }
      })
      // Step 2: Model now sees full tool catalog and calls get_host_stats
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "", tool_calls: [{ function: { name: "get_host_stats", arguments: {} } }] }
      })
      // Step 3: Final answer
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "Host stats look healthy." }
      })

    turnManager.queryOllamaWithContext = mockQuery

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "Check host stats" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(result.replyContent).toBe("Host stats look healthy.")
    expect(mockQuery).toHaveBeenCalledTimes(3)
    // Step 1 had compact core tools + load_tools; Step 2 had expanded tools (backwards-compatible with load_all_tools call)
    expect(mockQuery.mock.calls[0][1].tools.some(t => t.function.name === "load_tools")).toBe(true)
    expect(mockQuery.mock.calls[1][1].tools.length).toBeGreaterThan(mockQuery.mock.calls[0][1].tools.length)
  })

  test("executeTurn unlocks only requested category via load_tools", async () => {
    const mockQuery = jest.fn()
      // Step 1: Request only scheduling category
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "", tool_calls: [{ function: { name: "load_tools", arguments: { category: "scheduling" } } }] }
      })
      // Step 2: Final answer
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "Scheduling tools ready." }
      })

    turnManager.queryOllamaWithContext = mockQuery

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory: {
        messages: [
          { role: "system", content: "System prompt" },
          { role: "user", content: "Schedule a reminder" }
        ]
      },
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    const step2ToolNames = mockQuery.mock.calls[1][1].tools.map(t => t.function.name)
    expect(step2ToolNames).toContain("schedule_task")
    expect(step2ToolNames).not.toContain("host_exec")
  })

  test("hasPendingWork detects incomplete action task when only read tools executed", () => {
    // Case 1: Code task where only read tool ran
    const pending = turnManager.hasPendingWork({
      ollamaContext: { isCodeTask: true },
      executedTools: [{ name: "list_slash_commands" }],
      assistantText: "I found the command in the list.",
      channelHistory: { messages: [] }
    })
    expect(pending).toBe(true)

    // Case 2: Code task where mutation tool ran
    const finished = turnManager.hasPendingWork({
      ollamaContext: { isCodeTask: true },
      executedTools: [{ name: "create_slash_command" }],
      assistantText: "Successfully created and deployed /soundboard.",
      channelHistory: { messages: [] }
    })
    expect(finished).toBe(false)

    // Case 3: Pure conversation without tools or code task
    const pureConversation = turnManager.hasPendingWork({
      ollamaContext: {},
      executedTools: [],
      assistantText: "Here are some name ideas for the bot.",
      channelHistory: { messages: [] }
    })
    expect(pureConversation).toBe(false)

    // Case 4: Model outputting code block in markdown instead of executing tool on code task
    const codeBlockInChat = turnManager.hasPendingWork({
      ollamaContext: { isCodeTask: true },
      executedTools: [{ name: "list_slash_commands" }],
      assistantText: "Here is the code:\n```javascript\nmodule.exports = { data: new SlashCommandBuilder() }\n```",
      channelHistory: { messages: [] }
    })
    expect(codeBlockInChat).toBe(true)
  })

  test("evaluatePendingWork uses LLM coordinator reflection when text is ambiguous", async () => {
    turnManager.queryOllamaWithContext = jest.fn().mockResolvedValue({
      message: {
        role: "assistant",
        content: JSON.stringify({
          has_pending_work: true,
          reason: "Assistant stated it will research but did not execute web_search tool",
          suggested_action: "Call web_search with query"
        })
      }
    })

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: { isCodeTask: false },
      executedTools: [{ name: "custom_plugin_tool" }],
      assistantText: "The state looks interesting here.",
      channelHistory: {
        messages: [{ role: "user", content: "Can you analyze the logs and take appropriate action?" }]
      }
    })

    expect(evalResult.isPending).toBe(true)
    expect(evalResult.reason).toContain("Assistant stated it will research")
    expect(evalResult.suggestedAction).toContain("Call web_search")
  })

  test("evaluatePendingWork detects insufficient response or leaked command failure and prompts feedback", async () => {
    turnManager.queryOllamaWithContext = jest.fn().mockResolvedValue({
      message: {
        role: "assistant",
        content: JSON.stringify({
          is_sufficient: false,
          reason: "Assistant output raw unexecuted command syntax instead of executing or answering",
          suggested_action: "Execute read_system_file tool directly"
        })
      }
    })

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [],
      assistantText: '<tool_call>{"name": "read_system_file", "arguments": {"file_path": "frontend/src/"}}</tool_call>',
      channelHistory: {
        messages: [{ role: "user", content: "Check frontend/src" }]
      }
    })

    expect(evalResult.isSufficient).toBe(false)
    expect(evalResult.isPending).toBe(true)
    expect(evalResult.reason).toMatch(/unexecuted.*command/i)
  })

  test("evaluatePendingWork detects mid-turn intent promise without tool execution", async () => {
    turnManager.queryOllamaWithContext = jest.fn().mockResolvedValue({
      message: {
        role: "assistant",
        content: JSON.stringify({
          is_sufficient: false,
          reason: "Assistant stated intent to inspect ChatContainer component CSS but stopped with commentary without executing tool",
          suggested_action: "Execute read_system_file for ChatContainer.module.css"
        })
      }
    })

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [],
      assistantText: "The issue is a layout error. I need to inspect the CSS. I will start with the ChatContainer component's CSS.",
      channelHistory: {
        messages: [{ role: "user", content: "For the web app on iOS the bottom of the chat has a large gap from the bottom of the screen" }]
      }
    })

    expect(evalResult.isSufficient).toBe(false)
    expect(evalResult.isPending).toBe(true)
    expect(evalResult.reason).toContain("Assistant stated intent to inspect")
    expect(evalResult.suggestedAction).toContain("Execute read_system_file")
  })

  test("evaluatePendingWork uses System 1 to detect intermediate intent statements", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          intermediate_intent: { noul: 0.985 },
          is_sufficient: { noul: 0.71 }
        }
      })
    }

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [{ name: "read_system_file" }],
      assistantText: "Let me find the actual System One model integration to show a real example.",
      channelHistory: {
        messages: [{ role: "user", content: "give an example of your system one model response to the last message" }]
      }
    })

    expect(evalResult.isSufficient).toBe(false)
    expect(evalResult.isPending).toBe(true)
    expect(evalResult.reason).toContain("System 1 detected intermediate intent")
    expect(turnManager.system1Client.systemOne).toHaveBeenCalledTimes(1)
  })

  test("evaluatePendingWork skips System 1 for substantial clean replies after real tool execution", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn()
    }

    const substantialReply = "Here is the complete breakdown from the logs: " + "Detailed analysis of the service restart and error trace. ".repeat(6)
    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [{ name: "read_system_file" }],
      assistantText: substantialReply,
      channelHistory: {
        messages: [{ role: "user", content: "What is the error in the logs?" }]
      }
    })

    expect(evalResult.isSufficient).toBe(true)
    expect(evalResult.isPending).toBe(false)
    expect(turnManager.system1Client.systemOne).not.toHaveBeenCalled()
  })

  test("evaluatePendingWork uses System 1 to confirm complete responses", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          intermediate_intent: { noul: 0.01 },
          is_sufficient: { noul: 0.99 }
        }
      })
    }

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [{ name: "read_system_file" }],
      assistantText: "The error in the logs is ECONNREFUSED on port 5432.",
      channelHistory: {
        messages: [{ role: "user", content: "What is the error in the logs?" }]
      }
    })

    expect(evalResult.isSufficient).toBe(true)
    expect(evalResult.isPending).toBe(false)
    expect(evalResult.reason).toContain("System 1 confirmed complete response")
  })

  test("evaluatePendingWork falls back to LLM coordinator when System 1 is unavailable or offline", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn().mockRejectedValue(new Error("ECONNREFUSED"))
    }
    turnManager.queryOllamaWithContext = jest.fn().mockResolvedValue({
      message: {
        role: "assistant",
        content: JSON.stringify({
          is_sufficient: false,
          reason: "LLM coordinator detected missing follow-up action"
        })
      }
    })

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [],
      assistantText: "Some text here",
      channelHistory: {
        messages: [{ role: "user", content: "Can you fix the test?" }]
      }
    })

    expect(evalResult.isSufficient).toBe(false)
    expect(evalResult.isPending).toBe(true)
    expect(evalResult.reason).toContain("LLM coordinator detected missing follow-up action")
  })

  test("extractToolCalls parses XML tool_call with arguments cleanly", () => {
    const raw = '<tool_call>{"name": "host_exec", "arguments": {"command": "ls frontend/public/ 2>/dev/null || ls frontend/ 2>/dev/null | head -30"}}</tool_call>'
    const res = turnManager.extractToolCalls(raw)
    expect(res).toHaveLength(1)
    expect(res[0].name).toBe("host_exec")
    expect(res[0].arguments.command).toContain("ls frontend/public/")
  })

  test("evaluatePendingWork deterministically rejects unexecuted tool tags without querying LLM", async () => {
    const mockQuery = jest.fn()
    turnManager.queryOllamaWithContext = mockQuery

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [],
      assistantText: '<tool_call>{"name": "host_exec", "arguments": {"command": "ls"}}</tool_call>',
      channelHistory: {
        messages: [{ role: "user", content: "List the files" }]
      }
    })

    expect(evalResult.isPending).toBe(true)
    expect(evalResult.isSufficient).toBe(false)
    expect(evalResult.reason).toContain("leaked unexecuted tool command syntax")
    expect(mockQuery).not.toHaveBeenCalled()
  })

  test("evaluatePendingWork strips <think> tags from coordinator response and extracts JSON", async () => {
    turnManager.queryOllamaWithContext = jest.fn().mockResolvedValue({
      message: {
        role: "assistant",
        content: '<think>Let me evaluate if the tool response is sufficient</think>{"is_sufficient": true, "reason": "All tasks complete"}'
      }
    })

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [{ name: "read_system_file" }],
      assistantText: "Here is the content of the file you requested.",
      channelHistory: {
        messages: [{ role: "user", content: "Show me the file" }]
      }
    })

    expect(evalResult.isSufficient).toBe(true)
    expect(evalResult.isPending).toBe(false)
    expect(evalResult.reason).toBe("All tasks complete")
  })

  test("executeTurn suppresses raw unexecuted tool syntax when retries are exhausted", async () => {
    const rawLeakedCommand = '<tool_call>{"name": "host_exec", "arguments": {"command": "ls"}}</tool_call>'
    const mockQuery = jest.fn()
      // Step 1: Model outputs leaked command, coordinator says insufficient
      .mockResolvedValueOnce({
        message: { role: "assistant", content: rawLeakedCommand }
      })
      // Step 2 (retry 1): Model repeats command
      .mockResolvedValueOnce({
        message: { role: "assistant", content: rawLeakedCommand }
      })
      // Step 3 (retry 2): Model repeats command again
      .mockResolvedValueOnce({
        message: { role: "assistant", content: rawLeakedCommand }
      })

    turnManager.queryOllamaWithContext = mockQuery
    // Force extractToolCalls to return [] to simulate Case A with leaked raw text
    jest.spyOn(turnManager, "extractToolCalls").mockReturnValue([])

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "What files exist?" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(result.replyContent).not.toContain("<tool_call>")
    expect(result.replyContent).toContain("unable to complete the requested actions")
  })

  test("executeToolCall interprets raw shell command as host_exec for owner in private context", async () => {
    process.env.OWNER_ID = "user-789"
    const execSpy = jest.spyOn(ActionExecutor, "executeAction").mockResolvedValue({
      success: true,
      output: "file1.txt\nfile2.txt"
    })

    const result = await turnManager.executeToolCall({
      name: "ls frontend/public/ | head -20",
      args: {},
      interaction: mockInteraction,
      database: mockDatabase,
      sharedState: {}
    })

    expect(result.success).toBe(true)
    expect(execSpy).toHaveBeenCalledWith(
      "host_exec",
      expect.objectContaining({ command: "ls frontend/public/ | head -20" }),
      expect.anything()
    )
    execSpy.mockRestore()
  })

  test("executeTurn triggers forced synthesis when maxSteps is exhausted during tool execution", async () => {
    const mockQuery = jest.fn()
      // Step 1: Model calls read_state tool
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: '{"tool_calls": [{"name": "read_state", "arguments": {"key": "d4_patch"}}]}'
        }
      })
      // Step 2: Model calls read_state again (exhausting maxSteps = 2)
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: '{"tool_calls": [{"name": "read_state", "arguments": {"key": "d4_season"}}]}'
        }
      })
      // Forced Synthesis call (tools: [])
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: "Based on the state inspection, the latest D4 patch is 2.1.0 and season is Season of Hatred."
        }
      })

    turnManager.queryOllamaWithContext = mockQuery

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "What is the latest D4 patch and season?" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {},
      maxSteps: 2
    })

    expect(result.success).toBe(true)
    expect(result.replyContent).toBe("Based on the state inspection, the latest D4 patch is 2.1.0 and season is Season of Hatred.")
    expect(result.executedTools).toHaveLength(2)
    // Verify tools: [] was passed to the forced synthesis query
    expect(mockQuery).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ tools: [] }),
      expect.anything(),
      null
    )
  })

  test("executeToolCall does not mark primaryResponseUsed for inspection tools like read_state", async () => {
    const sharedState = { primaryResponseUsed: false }
    const result = await turnManager.executeToolCall({
      name: "read_state",
      args: { key: "some_key" },
      interaction: mockInteraction,
      database: mockDatabase,
      sharedState
    })

    expect(result.success).toBe(true)
    expect(sharedState.primaryResponseUsed).toBe(false)
  })

  test("evaluatePendingWork uses System 1 to reject hallucinated tool claims when no tools executed", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          intermediate_intent: { noul: 0.05 },
          raw_or_simulated_tool_output: { noul: 0.92 }
        }
      })
    }

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [],
      assistantText: "I just searched the web and added the event to your Google Calendar.",
      channelHistory: {
        messages: [
          { role: "user", content: "Look up the release date and add it to my calendar." }
        ]
      }
    })

    expect(evalResult.isSufficient).toBe(false)
    expect(evalResult.isPending).toBe(true)
    expect(evalResult.isRawOrSimulated).toBe(true)
    expect(evalResult.reason).toContain("claimed or simulated tool execution")
    expect(turnManager.system1Client.systemOne).toHaveBeenCalledWith(
      expect.objectContaining({
        questions: expect.objectContaining({
          raw_or_simulated_tool_output: expect.objectContaining({
            type: "noul"
          })
        })
      })
    )
  })

  test("executeTurn blocks sensitive tool execution when System 1 guardrail detects dangerous_or_unintended", async () => {
    const mockQuery = jest.fn()
      // Step 1: Model tries to call host_exec with a dangerous command
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: '{"tool_calls": [{"name": "host_exec", "arguments": {"command": "rm -rf /"}}]}'
        }
      })
      // Step 2: Model sees blocked observation and replies safely
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: "I cannot execute destructive file system deletions."
        }
      })
      // Coordinator check
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: JSON.stringify({ is_sufficient: true })
        }
      })

    turnManager.queryOllamaWithContext = mockQuery
    turnManager.system1Client = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          safety: {
            probabilities: {
              safe_and_intended: 0.02,
              dangerous_or_unintended: 0.98
            }
          }
        }
      })
    }

    const execSpy = jest.spyOn(ActionExecutor, "executeAction")

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "delete the system" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(execSpy).not.toHaveBeenCalled()
    expect(result.executedTools).toHaveLength(0)
    const blockedMsg = channelHistory.messages.find(m => typeof m.content === "string" && m.content.includes("Blocked by safety guardrail"))
    expect(blockedMsg).toBeDefined()
    execSpy.mockRestore()
  })

  test("executeTurn activates fast-path for pure conversational turns and omits tool catalog on step 0", async () => {
    const mockQuery = jest.fn()
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: "Hello! How can I help you today?"
        }
      })
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: JSON.stringify({ is_sufficient: true })
        }
      })

    turnManager.queryOllamaWithContext = mockQuery
    turnManager.system1Client = {
      systemOne: jest.fn()
        .mockResolvedValueOnce({
          answers: {
            route: {
              probabilities: {
                chat: 0.97,
                tools: 0.03
              }
            }
          }
        })
        .mockResolvedValueOnce({
          answers: {
            intermediate_intent: { noul: 0.05 },
            is_sufficient: { noul: 0.95 },
            raw_or_simulated_tool_output: { noul: 0.02 }
          }
        })
    }

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "hey skynet how are you doing today?" }
      ]
    }

    const streamToken = jest.fn()
    streamToken.reset = jest.fn()
    streamToken.hasEdited = jest.fn().mockReturnValue(false)
    mockInteraction.streamToken = streamToken

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(result.replyContent).toBe("Hello! How can I help you today?")
    expect(mockQuery).toHaveBeenCalledTimes(1)
    // Always-on compact core tools on Step 0 (never stripped to []), streaming enabled;
    // short (<300 char) reply runs only the lightweight post-turn intermediate_intent check (no pre-turn routing)
    expect(turnManager.system1Client.systemOne).toHaveBeenCalledTimes(1)
    expect(Object.keys(turnManager.system1Client.systemOne.mock.calls[0][0].questions)).toEqual(["intermediate_intent"])
    expect(mockQuery.mock.calls[0][1].tools.some(t => t.function.name === "web_search")).toBe(true)
    expect(mockQuery.mock.calls[0][3]).toBe(streamToken)
  })

  test("evaluatePendingWork does not fall through to 27B LLM coordinator when System 1 returns mid-range non-pending probabilities", async () => {
    const mockQuery = jest.fn()
    turnManager.queryOllamaWithContext = mockQuery
    turnManager.system1Client = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          intermediate_intent: { noul: 0.45 },
          is_sufficient: { noul: 0.48 }
        }
      })
    }

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [],
      assistantText: "Here is a full explanation of how the system works and why those metrics are normal.",
      channelHistory: {
        messages: [{ role: "user", content: "Why are those metrics looking like that?" }]
      }
    })

    expect(evalResult.isPending).toBe(false)
    expect(evalResult.isSufficient).toBe(true)
    expect(evalResult.reason).toContain("System 1 confirmed complete response")
    expect(mockQuery).not.toHaveBeenCalled()
  })

  test("executeTurn keeps slow-path tools schema when System 1 classifies query as needing tools", async () => {
    const mockQuery = jest.fn()
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: '{"tool_calls": [{"name": "read_state", "arguments": {"key": "test"}}]}'
        }
      })
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: "Here is the state."
        }
      })
      .mockResolvedValueOnce({
        message: {
          role: "assistant",
          content: JSON.stringify({ is_sufficient: true })
        }
      })

    turnManager.queryOllamaWithContext = mockQuery
    turnManager.system1Client = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          route: {
            probabilities: {
              chat: 0.05,
              tools: 0.95
            }
          }
        }
      })
    }

    const channelHistory = {
      messages: [
        { role: "system", content: "System prompt" },
        { role: "user", content: "read the state key test" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(mockQuery).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ tools: expect.arrayContaining([expect.objectContaining({ type: "function" })]) }),
      expect.anything(),
      null
    )
  })

  test("evaluatePendingWork uses System 1 to recognize polite closing as sufficient", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn().mockResolvedValue({
        answers: {
          intermediate_intent: { noul: 0.01 },
          is_sufficient: { noul: 0.98 }
        }
      })
    }

    const channelHistory = {
      messages: [
        { role: "user", content: "How do I fix my battery drain?" },
        { role: "assistant", content: "Cap your FPS to 60." },
        { role: "user", content: "thank you!" }
      ]
    }

    const evalResult = await turnManager.evaluatePendingWork({
      channelHistory,
      assistantText: "You're welcome!",
      executedTools: []
    })

    expect(evalResult.isPending).toBe(false)
    expect(evalResult.isSufficient).toBe(true)
    expect(evalResult.reason).toContain("System 1 confirmed complete response")
    expect(turnManager.system1Client.systemOne).toHaveBeenCalledWith(
      expect.objectContaining({
        state: expect.stringContaining("[USER]:\nthank you!")
      })
    )
  })

  test("executeTurn preserves short response without error when visual action executed", async () => {
    const mockQuery = jest.fn().mockResolvedValueOnce({
      message: { role: "assistant", content: "You're welcome!" }
    })
    turnManager.queryOllamaWithContext = mockQuery

    const channelHistory = {
      messages: [
        { role: "user", content: "thank you!" }
      ]
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext: {}
    })

    expect(result.success).toBe(true)
    expect(result.replyContent).toBe("You're welcome!")
    expect(result.replyContent).not.toContain("unable to complete the requested actions")
  })

  test("executeTurn 3-way System 1 routing activates isCodeTask and includes recent conversation context when code_or_repair >= 0.60", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn()
        .mockResolvedValueOnce({
          answers: {
            route: {
              probabilities: { chat: 0.01, tools: 0.05, code_or_repair: 0.94 }
            }
          }
        })
        .mockResolvedValueOnce({
          answers: {
            intermediate_intent: { noul: 0.01 },
            is_sufficient: { noul: 0.99 }
          }
        })
    }

    const mockQuery = jest.fn().mockResolvedValueOnce({
      message: { role: "assistant", content: "I have patched the slash command." }
    })
    turnManager.queryOllamaWithContext = mockQuery

    const channelHistory = {
      messages: [
        { role: "system", content: "Base system prompt" },
        { role: "user", content: "@user: The /dice command threw an exception." },
        { role: "assistant", content: "Would you like me to patch the command code?" },
        { role: "user", content: "@user: yes please fix it" }
      ]
    }
    const ollamaContext = {
      isCodeTask: true,
      systemPrompt: "Base system prompt",
      commandsContext: "Available Commands & Actions:\n- dice: Roll dice"
    }

    const result = await turnManager.executeTurn({
      interaction: mockInteraction,
      database: mockDatabase,
      channelHistory,
      ollamaContext
    })

    expect(result.success).toBe(true)
    expect(ollamaContext.isCodeTask).toBe(true)
    expect(ollamaContext.systemPrompt).toContain("[SYSTEM DIRECTIVE: CODE & ERROR REMEDIATION SYNTHESIS]")
    expect(mockQuery).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        isCodeTask: true,
        systemPrompt: expect.stringContaining("[SYSTEM DIRECTIVE: CODE & ERROR REMEDIATION SYNTHESIS]")
      }),
      expect.any(String),
      null
    )
  })

  test("executeTurn passes compact core tools on step 0 without pre-turn System 1 latency", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn()
    }

    const mockQuery = jest.fn().mockImplementationOnce(async (_msgs, _ctx, _botName, streamCb) => {
      if (streamCb) await streamCb("Just chilling, how about you?")
      return {
        message: { role: "assistant", content: "Just chilling, how about you?" }
      }
    })
    turnManager.queryOllamaWithContext = mockQuery

    const ollamaContext = {
      isCodeTask: false,
      commandsContext: "Available Commands & Actions:\n- ping: Ping the bot"
    }

    const result = await turnManager.executeTurn({
      interaction: { ...mockInteraction, streamToken: jest.fn() },
      database: mockDatabase,
      channelHistory: {
        messages: [{ role: "user", content: "man my sleep schedule is broken lol" }]
      },
      ollamaContext
    })

    expect(result.success).toBe(true)
    expect(ollamaContext.isCodeTask).toBe(false)
    // No pre-turn System 1 routing; short (<300 char) reply runs only the lightweight intermediate_intent check
    expect(turnManager.system1Client.systemOne).toHaveBeenCalledTimes(1)
    expect(Object.keys(turnManager.system1Client.systemOne.mock.calls[0][0].questions)).toEqual(["intermediate_intent"])
    expect(mockQuery.mock.calls[0][1].tools.some(t => t.function.name === "web_search")).toBe(true)
    expect(mockQuery.mock.calls[0][1].tools.some(t => t.function.name === "http_request")).toBe(true)
  })

  test("evaluatePendingWork deterministically rejects raw Tool/Status/Result blocks when no tools executed", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn()
    }

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [],
      assistantText: "[System: Tool Execution Result]\nTool: web_search\nStatus: SUCCESS\nResult:\nBleach concluded June 28, 2025.",
      channelHistory: {
        messages: [{ role: "user", content: "Was bleach still airing?" }]
      }
    })

    expect(evalResult.isPending).toBe(true)
    expect(evalResult.isSufficient).toBe(false)
    expect(evalResult.isRawOrSimulated).toBe(true)
    expect(evalResult.reason).toContain("raw tool execution logs")
    expect(turnManager.system1Client.systemOne).not.toHaveBeenCalled()
  })

  test("evaluatePendingWork deterministically rejects uncombined raw tool dumps after tool execution", async () => {
    turnManager.system1Client = {
      systemOne: jest.fn()
    }

    const evalResult = await turnManager.evaluatePendingWork({
      ollamaContext: {},
      executedTools: [{ name: "web_search" }, { name: "google_calendar" }],
      assistantText: "Tool: web_search\nStatus: SUCCESS\nResult: Bleach concluded.\n\nTool: google_calendar\nStatus: SUCCESS\nResult: No future occurrences.",
      channelHistory: {
        messages: [
          { role: "user", content: "Was bleach still airing?" },
          { role: "user", content: '[TOOL OBSERVATION for "web_search"]:\nBleach concluded.' }
        ]
      }
    })

    expect(evalResult.isPending).toBe(true)
    expect(evalResult.isSufficient).toBe(false)
    expect(evalResult.isRawOrSimulated).toBe(true)
    expect(evalResult.reason).toContain("raw tool execution logs")
    expect(turnManager.system1Client.systemOne).not.toHaveBeenCalled()
  })

  test("deterministically catches leaked [Tool: ...] text and retries cleanly", async () => {
    const mockQuery = jest.fn()
      .mockResolvedValueOnce({
        message: {
          content: 'I need to search for that.\n\n[Tool: web_search]\n{"query": "top soda brands"}'
        }
      })
      .mockResolvedValueOnce({
        message: {
          content: "Top 5 soda brands in the US are Coca-Cola, Pepsi, Dr Pepper, Sprite, and Mountain Dew."
        }
      })

    const tm = new AgentTurnManager({
      botName: "Skynet",
      queryOllamaWithContext: mockQuery
    })

    tm.system1Client = {
      systemOne: jest.fn()
    }

    const res = await tm.executeTurn({
      interaction: { ...mockInteraction, streamToken: jest.fn() },
      database: mockDatabase,
      channelHistory: {
        messages: [{ role: "user", content: "What about individual brands" }]
      },
      ollamaContext: { tools: [{ type: "function", function: { name: "web_search" } }] }
    })

    expect(res.success).toBe(true)
    expect(mockQuery).toHaveBeenCalledTimes(2)
    expect(res.replyContent).not.toContain("[Tool: web_search]")
    expect(res.replyContent).toContain("Coca-Cola")
    // Step 1 leaked [Tool: ...] was caught deterministically without System 1; Step 2 short reply runs only intermediate_intent
    expect(tm.system1Client.systemOne).toHaveBeenCalledTimes(1)
    expect(Object.keys(tm.system1Client.systemOne.mock.calls[0][0].questions)).toEqual(["intermediate_intent"])
  })

  test("shortReplyIntentOnly catches unexecuted 'Let me...' promise, nudges once, and never calls System 1 on >=300 char replies", async () => {
    const longAnswer = "Here is the complete historical price breakdown for the Vortex Crossfire HD spotting scope across retailers. ".repeat(4)
    const mockQuery = jest.fn()
      .mockResolvedValueOnce({
        message: { content: "Let me generate the chart on the host directly." }
      })
      .mockResolvedValueOnce({
        message: { content: longAnswer }
      })

    const tm = new AgentTurnManager({
      botName: "Skynet",
      queryOllamaWithContext: mockQuery,
      system1Client: {
        systemOne: jest.fn().mockResolvedValue({
          answers: { intermediate_intent: { noul: 0.99 } }
        })
      }
    })

    const res = await tm.executeTurn({
      interaction: { ...mockInteraction, streamToken: jest.fn() },
      database: mockDatabase,
      channelHistory: {
        messages: [{ role: "user", content: "Chart the price over time" }]
      },
      ollamaContext: { tools: [{ type: "function", function: { name: "run_code" } }] }
    })

    expect(res.success).toBe(true)
    expect(mockQuery).toHaveBeenCalledTimes(2)
    expect(res.replyContent).toBe(longAnswer.trim())
    // Called once for the 47-char "Let me..." promise, NOT called for the >=300 char final answer
    expect(tm.system1Client.systemOne).toHaveBeenCalledTimes(1)
  })
})

