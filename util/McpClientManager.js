const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const logger = require('../logger')

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../config/mcp_servers.json')
const DEFAULT_CALL_TIMEOUT_MS = 30000

class StdioMcpConnection {
  constructor (name, cfg) {
    this.name = name
    this.cfg = cfg
    this.proc = null
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ''
    this.initialized = false
    this.tools = []
  }

  async connect () {
    if (this.proc && !this.proc.killed && this.initialized) return

    const command = this.cfg.command
    const args = Array.isArray(this.cfg.args) ? this.cfg.args : []
    const env = { ...process.env, ...(this.cfg.env || {}) }

    this.proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env
    })

    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk) => this._handleStdout(chunk))
    this.proc.stderr.on('data', (chunk) => {
      const msg = String(chunk || '').trim()
      if (msg) logger.debug?.(`MCP[${this.name}] stderr: ${msg.slice(0, 200)}`)
    })
    this.proc.on('exit', () => {
      this.initialized = false
      for (const [, entry] of this.pending.entries()) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`MCP server "${this.name}" exited unexpectedly.`))
      }
      this.pending.clear()
      this.proc = null
    })

    await this._request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'skynet', version: '1.0.0' }
    })

    this._notify('notifications/initialized', {})
    this.initialized = true

    const listRes = await this._request('tools/list', {})
    this.tools = Array.isArray(listRes?.tools) ? listRes.tools : []
    logger.info(`McpClientManager: Connected to "${this.name}" (${this.tools.length} tool(s))`)
  }

  _handleStdout (chunk) {
    this.buffer += chunk
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() || ''

    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch (_) {
        continue
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        } else {
          entry.resolve(msg.result)
        }
      }
    }
  }

  _notify (method, params) {
    if (!this.proc || !this.proc.stdin.writable) return
    const frame = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'
    this.proc.stdin.write(frame)
  }

  _request (method, params, timeoutMs = DEFAULT_CALL_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin.writable) {
        return reject(new Error(`MCP server "${this.name}" is not connected.`))
      }
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP[${this.name}] ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      if (timer.unref) timer.unref()

      this.pending.set(id, { resolve, reject, timer })
      const frame = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
      this.proc.stdin.write(frame)
    })
  }

  async callTool (toolName, args = {}) {
    await this.connect()
    const result = await this._request('tools/call', { name: toolName, arguments: args })
    if (result && Array.isArray(result.content)) {
      const textParts = result.content
        .map(p => (p.type === 'text' ? p.text : JSON.stringify(p)))
        .filter(Boolean)
      return {
        success: !result.isError,
        output: textParts.join('\n') || JSON.stringify(result)
      }
    }
    return { success: true, output: result }
  }

  close () {
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
    }
    this.pending.clear()
    if (this.proc && !this.proc.killed) {
      try { this.proc.kill() } catch (_) {}
    }
    this.proc = null
    this.initialized = false
  }
}

class McpClientManager {
  constructor (configPath = DEFAULT_CONFIG_PATH) {
    this.configPath = configPath
    this.connections = new Map()
  }

  loadConfig () {
    if (!fs.existsSync(this.configPath)) return {}
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'))
      return parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : {}
    } catch (err) {
      logger.warn(`McpClientManager: Failed to parse ${this.configPath}: ${err.message}`)
      return {}
    }
  }

  /**
   * Returns a lightweight synchronous summary of enabled MCP servers from config
   * without spawning any child processes, so Step 0 knows when to call load_tools({ category: "mcp" }).
   */
  getEnabledServerSummaries () {
    const servers = this.loadConfig()
    const summaries = []
    for (const [name, cfg] of Object.entries(servers)) {
      if (!cfg || cfg.enabled === false || !cfg.command) continue
      const desc = typeof cfg.description === 'string' && cfg.description.trim()
        ? `${name} (${cfg.description.trim().slice(0, 90)})`
        : name
      summaries.push(desc)
    }
    return summaries
  }

  async getOllamaToolsSchema () {
    const servers = this.loadConfig()
    const schemas = []

    for (const [serverName, cfg] of Object.entries(servers)) {
      if (!cfg || cfg.enabled === false || !cfg.command) continue
      try {
        let conn = this.connections.get(serverName)
        if (!conn) {
          conn = new StdioMcpConnection(serverName, cfg)
          this.connections.set(serverName, conn)
        }
        await conn.connect()
        for (const tool of conn.tools) {
          schemas.push({
            type: 'function',
            function: {
              name: `mcp__${serverName}__${tool.name}`,
              description: `[MCP:${serverName}] ${tool.description || tool.name}`,
              parameters: tool.inputSchema || { type: 'object', properties: {} }
            }
          })
        }
      } catch (err) {
        logger.warn(`McpClientManager: Skipping server "${serverName}": ${err.message}`)
      }
    }

    return schemas
  }

  isMcpToolName (name) {
    return typeof name === 'string' && name.startsWith('mcp__') && name.split('__').length >= 3
  }

  async executeTool (fullToolName, args = {}) {
    if (!this.isMcpToolName(fullToolName)) {
      return { success: false, output: `Invalid MCP tool name "${fullToolName}".` }
    }
    const parts = fullToolName.split('__')
    const serverName = parts[1]
    const toolName = parts.slice(2).join('__')

    let conn = this.connections.get(serverName)
    if (!conn) {
      const servers = this.loadConfig()
      const cfg = servers[serverName]
      if (!cfg || cfg.enabled === false || !cfg.command) {
        return { success: false, output: `MCP server "${serverName}" is not configured or enabled.` }
      }
      conn = new StdioMcpConnection(serverName, cfg)
      this.connections.set(serverName, conn)
    }

    try {
      return await conn.callTool(toolName, args)
    } catch (err) {
      return { success: false, output: `MCP tool "${fullToolName}" failed: ${err.message}` }
    }
  }

  shutdownAll () {
    for (const conn of this.connections.values()) {
      conn.close()
    }
    this.connections.clear()
  }
}

const defaultManager = new McpClientManager()

module.exports = defaultManager
module.exports.McpClientManager = McpClientManager
module.exports.StdioMcpConnection = StdioMcpConnection
