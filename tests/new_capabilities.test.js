const fs = require('fs')
const os = require('os')
const path = require('path')

const hostEditFile = require('../util/actions/host_edit_file')
const runCode = require('../util/actions/run_code')
const runBackgroundTask = require('../util/actions/run_background_task')
const { McpClientManager } = require('../util/McpClientManager')

describe('New Skynet Capabilities', () => {
  describe('host_edit_file', () => {
    let tempDir
    let tempFile

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.homedir(), '.skynet-edit-test-'))
      tempFile = path.join(tempDir, 'sample.js')
      fs.writeFileSync(tempFile, 'const a = 1\nconst b = 2\nconst c = 3\n', 'utf8')
    })

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true })
    })

    test('applies surgical single and multi edits cleanly', async () => {
      const res = await hostEditFile.execute({}, {}, {
        file_path: tempFile,
        edits: [
          { target: 'const a = 1', replacement: 'const a = 10' },
          { target: 'const c = 3', replacement: 'const c = 30' }
        ]
      })
      expect(res.success).toBe(true)
      expect(res.edits_applied).toBe(2)
      expect(fs.readFileSync(tempFile, 'utf8')).toBe('const a = 10\nconst b = 2\nconst c = 30\n')
    })

    test('is atomic: writes nothing if any target is missing', async () => {
      const res = await hostEditFile.execute({}, {}, {
        file_path: tempFile,
        edits: [
          { target: 'const a = 1', replacement: 'const a = 99' },
          { target: 'const z = 999', replacement: 'const z = 0' }
        ]
      })
      expect(res.success).toBe(false)
      expect(res.error).toMatch(/not found/i)
      expect(fs.readFileSync(tempFile, 'utf8')).toBe('const a = 1\nconst b = 2\nconst c = 3\n')
    })

    test('blocks sensitive key files', async () => {
      const res = await hostEditFile.execute({}, {}, {
        file_path: path.join(os.homedir(), 'secret.pem'),
        target: 'a',
        replacement: 'b'
      })
      expect(res.success).toBe(false)
      expect(res.error).toMatch(/blocked/i)
    })
  })

  describe('run_code', () => {
    test('executes JavaScript and captures stdout + generated file artifacts', async () => {
      const res = await runCode.execute({}, null, {
        language: 'javascript',
        code: 'import fs from "fs"; console.log("sum:", 21 * 2); fs.writeFileSync("out.txt", "hello");'
      })
      expect(res.success).toBe(true)
      expect(res.stdout).toBe('sum: 42')
      expect(res.artifacts).toEqual([{ name: 'out.txt', bytes: 5 }])
    })

    test('executes Python and captures stdout', async () => {
      const res = await runCode.execute({}, null, {
        language: 'python',
        code: 'print(sum([10, 20, 30]))'
      })
      expect(res.success).toBe(true)
      expect(res.stdout).toBe('60')
    })
  })

  describe('McpClientManager', () => {
    let tempDir
    let cfgPath
    let manager

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skynet-mcp-test-'))
      const mockServerPath = path.join(tempDir, 'mock_mcp_server.js')
      fs.writeFileSync(mockServerPath, `
        process.stdin.setEncoding('utf8');
        let buf = '';
        process.stdin.on('data', chunk => {
          buf += chunk;
          const lines = buf.split('\\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const req = JSON.parse(line);
            if (req.method === 'initialize') {
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');
            } else if (req.method === 'tools/list') {
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'echo_upper', description: 'Uppercases text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } }) + '\\n');
            } else if (req.method === 'tools/call') {
              const out = String(req.params.arguments?.text || '').toUpperCase();
              process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: out }] } }) + '\\n');
            }
          }
        });
      `, 'utf8')

      cfgPath = path.join(tempDir, 'mcp_servers.json')
      fs.writeFileSync(cfgPath, JSON.stringify({
        mcpServers: {
          mock: {
            enabled: true,
            command: process.execPath,
            args: [mockServerPath]
          }
        }
      }), 'utf8')

      manager = new McpClientManager(cfgPath)
    })

    afterEach(() => {
      manager.shutdownAll()
      fs.rmSync(tempDir, { recursive: true, force: true })
    })

    test('connects to stdio MCP server, lists tools, and executes tool call', async () => {
      const tools = await manager.getOllamaToolsSchema()
      expect(tools).toHaveLength(1)
      expect(tools[0].function.name).toBe('mcp__mock__echo_upper')

      const result = await manager.executeTool('mcp__mock__echo_upper', { text: 'hello skynet' })
      expect(result).toEqual({ success: true, output: 'HELLO SKYNET' })
    })
  })

  describe('run_background_task', () => {
    test('rejects nested background tasks cleanly', async () => {
      const res = await runBackgroundTask.execute({}, null, {
        prompt: 'Do something'
      }, { isBackgroundTask: true })
      expect(res.success).toBe(false)
      expect(res.error).toMatch(/nested/i)
    })

    test('validates required prompt parameter', async () => {
      const res = await runBackgroundTask.execute({}, null, {})
      expect(res.success).toBe(false)
      expect(res.error).toMatch(/prompt/i)
    })
  })
})
