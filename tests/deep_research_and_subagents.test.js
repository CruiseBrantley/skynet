const bgRegistry = require('../util/backgroundTaskRegistry')
const spawnSubagents = require('../util/actions/spawn_subagents')
const deepResearch = require('../util/actions/deep_research')
const ollama = require('../util/ollama')

describe('deep_research, spawn_subagents, and backgroundTaskRegistry', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('backgroundTaskRegistry tracks active tasks, progress updates, and completed history', () => {
    bgRegistry.registerTask({ id: 't_reg_1', type: 'deep_research', label: 'Test Job', progress: 'Step 1' })
    expect(bgRegistry.getActiveTasks().some(t => t.id === 't_reg_1' && t.progress === 'Step 1')).toBe(true)

    bgRegistry.updateTaskProgress('t_reg_1', '2/3 angles done')
    expect(bgRegistry.getActiveTasks().find(t => t.id === 't_reg_1').progress).toBe('2/3 angles done')

    bgRegistry.completeTask('t_reg_1', { status: 'done', summary: 'Finished cleanly' })
    expect(bgRegistry.getActiveTasks().some(t => t.id === 't_reg_1')).toBe(false)
    expect(bgRegistry.getRecentTasks(5).some(t => t.id === 't_reg_1' && t.status === 'done')).toBe(true)
  })

  test('spawn_subagents rejects nested sub-agent calls and empty task lists', async () => {
    const nested = await spawnSubagents.execute(null, null, { tasks: [{ role: 'A', prompt: 'hi' }] }, { isSubagent: true })
    expect(nested.success).toBe(false)
    expect(nested.error).toContain('Nested')

    const empty = await spawnSubagents.execute(null, null, { tasks: [] }, {})
    expect(empty.success).toBe(false)
  })

  test('deep_research fans out parallel angles, collects verified URLs, and uploads Markdown report when requested', async () => {
    jest.spyOn(ollama, 'queryOllamaWithContext').mockResolvedValue({
      message: {
        content: 'Verified finding from https://example.com/product/123 showing $199 pricing.'
      }
    })

    const uploadedFiles = []
    const fakeChannel = {
      send: jest.fn(async (payload) => {
        if (payload?.files) uploadedFiles.push(...payload.files)
      })
    }

    const res = await deepResearch.execute(null, fakeChannel, {
      topic: 'Best 2026 spotting scopes',
      angles: ['Specs', 'Pricing'],
      depth: 'deep',
      save_report: true
    }, { isOwner: true, userId: 'owner_1' })

    expect(res.success).toBe(true)
    expect(res.angles_completed).toBe('2/2')
    expect(res.verified_urls).toContain('https://example.com/product/123')
    expect(res.report_artifact).toMatch(/^research_best_2026_spotting_scopes.*\.md$/)
    expect(uploadedFiles).toHaveLength(1)
    expect(uploadedFiles[0].attachment.toString('utf8')).toContain('# Deep Research Report: Best 2026 spotting scopes')
  })
})
