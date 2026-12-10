const fs = require('fs')
const path = require('path')
const McpClientManager = require('../McpClientManager')
const logger = require('../../logger')

const CONFIG_PATH = path.resolve(__dirname, '../../config/mcp_servers.json')
const SENSITIVE_ENV_RE = /(TOKEN|SECRET|KEY|PASSWORD|PASS|AUTH|CREDENTIAL)/i

function readServersConfig () {
  if (!fs.existsSync(CONFIG_PATH)) return { mcpServers: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    if (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers !== null) {
      return parsed
    }
  } catch (_) {}
  return { mcpServers: {} }
}

function writeServersConfig (cfg) {
  const dir = path.dirname(CONFIG_PATH)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
}

function sanitizeServerForDisplay (name, entry) {
  const safeEnv = {}
  if (entry.env && typeof entry.env === 'object') {
    for (const [k, v] of Object.entries(entry.env)) {
      safeEnv[k] = SENSITIVE_ENV_RE.test(k) ? '[REDACTED]' : v
    }
  }
  return {
    name,
    enabled: entry.enabled !== false,
    ...(entry.description ? { description: entry.description } : {}),
    command: entry.command,
    args: Array.isArray(entry.args) ? entry.args : [],
    ...(Object.keys(safeEnv).length > 0 ? { env: safeEnv } : {})
  }
}

module.exports = {
  name: 'manage_mcp',
  description: 'Owner-Only: Manages external MCP (Model Context Protocol) servers in config/mcp_servers.json. MCP servers are lazy-loaded on demand via load_tools({ category: "mcp" }). Supports listing, adding, enabling, disabling, removing, and live-testing MCP servers.',
  ownerOnly: true,
  schema: {
    operation: {
      type: 'string',
      description: 'One of: "list", "add", "enable", "disable", "remove", or "test".'
    },
    name: {
      type: 'string',
      description: 'Short server name (e.g. "context7", "github", "sqlite") for add/enable/disable/remove/test.'
    },
    description: {
      type: 'string',
      description: 'Short 1-line summary of what this MCP server provides (shown on Step 0 so Skynet knows when to load it).'
    },
    command: {
      type: 'string',
      description: 'Executable command for operation="add" (e.g. "npx", "node", "uvx").'
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Command arguments array for operation="add" (e.g. ["-y", "@upstash/context7-mcp"]).'
    },
    env: {
      type: 'object',
      description: 'Optional environment variables object for operation="add".'
    },
    enabled: {
      type: 'boolean',
      description: 'Whether the server is enabled immediately on add (default: true).'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const op = String(params.operation || 'list').toLowerCase().trim()
    const cfg = readServersConfig()

    if (op === 'list') {
      const servers = Object.entries(cfg.mcpServers).map(([n, e]) => sanitizeServerForDisplay(n, e))
      return {
        success: true,
        operation: 'list',
        count: servers.length,
        servers
      }
    }

    const name = String(params.name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
    if (!name) {
      return { success: false, error: `Parameter "name" is required for operation="${op}".` }
    }

    if (op === 'add') {
      const command = String(params.command || '').trim()
      if (!command) {
        return { success: false, error: 'Parameter "command" is required for operation="add".' }
      }
      const args = Array.isArray(params.args) ? params.args.map(String) : []
      const entry = {
        enabled: params.enabled !== false,
        ...(params.description ? { description: String(params.description).trim().slice(0, 120) } : {}),
        command,
        args,
        ...(params.env && typeof params.env === 'object' && Object.keys(params.env).length > 0 ? { env: params.env } : {})
      }
      cfg.mcpServers[name] = entry
      writeServersConfig(cfg)

      // Reset any existing connection for this name so next lazy load uses updated config
      const existing = McpClientManager.connections.get(name)
      if (existing) {
        existing.close()
        McpClientManager.connections.delete(name)
      }

      logger.info(`manage_mcp: Saved MCP server "${name}" (${command} ${args.join(' ')})`)
      return {
        success: true,
        operation: 'add',
        server: sanitizeServerForDisplay(name, entry),
        message: `MCP server "${name}" saved. Call load_tools({ category: "mcp" }) to use its tools.`
      }
    }

    if (!cfg.mcpServers[name]) {
      return { success: false, error: `MCP server "${name}" not found in config/mcp_servers.json.` }
    }

    if (op === 'enable' || op === 'disable') {
      cfg.mcpServers[name].enabled = op === 'enable'
      writeServersConfig(cfg)
      if (op === 'disable') {
        const existing = McpClientManager.connections.get(name)
        if (existing) {
          existing.close()
          McpClientManager.connections.delete(name)
        }
      }
      logger.info(`manage_mcp: ${op}d MCP server "${name}"`)
      return {
        success: true,
        operation: op,
        server: sanitizeServerForDisplay(name, cfg.mcpServers[name])
      }
    }

    if (op === 'remove') {
      delete cfg.mcpServers[name]
      writeServersConfig(cfg)
      const existing = McpClientManager.connections.get(name)
      if (existing) {
        existing.close()
        McpClientManager.connections.delete(name)
      }
      logger.info(`manage_mcp: Removed MCP server "${name}"`)
      return { success: true, operation: 'remove', removed: name }
    }

    if (op === 'test') {
      const tools = await McpClientManager.getOllamaToolsSchema()
      const matched = tools
        .map(t => t?.function?.name)
        .filter(n => n && n.startsWith(`mcp__${name}__`))
      return {
        success: matched.length > 0,
        operation: 'test',
        server: name,
        tool_count: matched.length,
        tools: matched
      }
    }

    return {
      success: false,
      error: `Unsupported operation "${op}". Use "list", "add", "enable", "disable", "remove", or "test".`
    }
  }
}
