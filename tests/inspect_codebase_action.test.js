const inspectCodebase = require('../util/actions/inspect_codebase')

describe('inspect_codebase action', () => {
  test('isSafeRelativePath blocks secrets, binaries, ignored dirs, and traversal', () => {
    expect(inspectCodebase.isSafeRelativePath('.env')).toBe(false)
    expect(inspectCodebase.isSafeRelativePath('service-account.json')).toBe(false)
    expect(inspectCodebase.isSafeRelativePath('youtube_cookies.txt')).toBe(false)
    expect(inspectCodebase.isSafeRelativePath('node_modules/axios/index.js')).toBe(false)
    expect(inspectCodebase.isSafeRelativePath('.git/config')).toBe(false)
    expect(inspectCodebase.isSafeRelativePath('../outside.js')).toBe(false)
    expect(inspectCodebase.isSafeRelativePath('keys/server.pem')).toBe(false)

    expect(inspectCodebase.isSafeRelativePath('util/actions/browse_page.js')).toBe(true)
    expect(inspectCodebase.isSafeRelativePath('frontend/src/hooks/useChat.ts')).toBe(true)
  })

  test('operation="map" returns grouped repo files excluding secrets and node_modules', async () => {
    const res = await inspectCodebase.execute({}, {}, { operation: 'map', path_prefix: 'util/actions' })
    expect(res.success).toBe(true)
    expect(res.total_files).toBeGreaterThan(10)
    expect(res.map).toContain('util/actions/browse_page.js')
    expect(res.map).toContain('util/actions/inspect_codebase.js')
    expect(res.map).not.toContain('.env')
    expect(res.map).not.toContain('node_modules')
  })

  test('operation="find_files" locates files by substring', async () => {
    const res = await inspectCodebase.execute({}, {}, { operation: 'find_files', query: 'useChat', path_prefix: 'frontend/src' })
    expect(res.success).toBe(true)
    expect(res.files).toContain('frontend/src/hooks/useChat.ts')
  })

  test('operation="search" runs ripgrep across codebase cleanly', async () => {
    const res = await inspectCodebase.execute({}, {}, {
      operation: 'search',
      query: 'recoverFromStreamDrop',
      path_prefix: 'frontend/src'
    })
    expect(res.success).toBe(true)
    expect(res.match_count).toBeGreaterThan(0)
    expect(res.matches[0]).toContain('frontend/src/hooks/useChat.ts:')
  })

  test('operation="read" returns line-numbered slice and blocks sensitive files', async () => {
    const blocked = await inspectCodebase.execute({}, {}, { operation: 'read', file_path: '.env' })
    expect(blocked.success).toBe(false)
    expect(blocked.error).toMatch(/access denied/i)

    const ok = await inspectCodebase.execute({}, {}, {
      operation: 'read',
      file_path: 'util/actions/inspect_codebase.js',
      start_line: 1,
      end_line: 15
    })
    expect(ok.success).toBe(true)
    expect(ok.start_line).toBe(1)
    expect(ok.end_line).toBe(15)
    expect(ok.content).toContain('1: const fs = require(\'fs\')')
  })
})
