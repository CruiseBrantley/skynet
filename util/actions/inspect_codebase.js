const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const { promisify } = require('util')

const execFileAsync = promisify(execFile)
const ROOT_DIR = path.resolve(__dirname, '../../')

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'coverage',
  'public',
  'logs',
  'data',
  'dist',
  'build',
  '.venv',
  'piper_venv',
  'tts_engine'
])

const BLOCKED_FILENAMES = new Set([
  '.env',
  'service-account.json',
  'youtube_cookies.txt',
  'secrets.json',
  'package-lock.json'
])

const BLOCKED_EXT_REGEX = /\.(pem|key|p12|pfx|sqlite|db|wav|mp3|ogg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|pdf|zip|tar|gz)$/i
const MAX_READ_LINES = 250
const MAX_SEARCH_RESULTS = 40
const MAX_FILES_IN_MAP = 250

function isSafeRelativePath (relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!normalized || normalized.includes('..')) return false
  const parts = normalized.split('/')
  if (parts.some(p => IGNORED_DIRS.has(p))) return false
  const base = parts[parts.length - 1]
  if (BLOCKED_FILENAMES.has(base)) return false
  if (BLOCKED_EXT_REGEX.test(base)) return false
  return true
}

function walkRepoFiles (dir, prefix = '', results = []) {
  if (results.length >= MAX_FILES_IN_MAP) return results
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (_) {
    return results
  }

  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  for (const entry of entries) {
    if (results.length >= MAX_FILES_IN_MAP) break
    if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      walkRepoFiles(path.join(dir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name, results)
    } else {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (isSafeRelativePath(rel)) {
        results.push(rel)
      }
    }
  }
  return results
}

function buildCodebaseMap (pathPrefix = '') {
  const cleanPrefix = String(pathPrefix || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const startDir = cleanPrefix ? path.resolve(ROOT_DIR, cleanPrefix) : ROOT_DIR
  if (!startDir.startsWith(ROOT_DIR) || !fs.existsSync(startDir)) {
    return { success: false, error: `Directory "${cleanPrefix}" not found.` }
  }

  const files = walkRepoFiles(startDir, cleanPrefix)
  const grouped = new Map()
  for (const f of files) {
    const slash = f.indexOf('/')
    const group = slash === -1 ? '(root)' : f.slice(0, slash)
    if (!grouped.has(group)) grouped.set(group, [])
    grouped.get(group).push(f)
  }

  const sections = []
  for (const [group, items] of grouped.entries()) {
    sections.push(`## ${group} (${items.length})\n${items.join('\n')}`)
  }

  return {
    success: true,
    operation: 'map',
    total_files: files.length,
    truncated: files.length >= MAX_FILES_IN_MAP,
    map: sections.join('\n\n')
  }
}

async function searchCodebase ({ query, pathPrefix = '', maxResults = MAX_SEARCH_RESULTS, caseSensitive = false }) {
  const cleanQuery = String(query || '').trim()
  if (!cleanQuery) {
    return { success: false, error: 'Parameter "query" is required for operation="search".' }
  }

  const cleanPrefix = String(pathPrefix || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const searchTarget = cleanPrefix ? path.resolve(ROOT_DIR, cleanPrefix) : ROOT_DIR
  if (!searchTarget.startsWith(ROOT_DIR) || !fs.existsSync(searchTarget)) {
    return { success: false, error: `Search path "${cleanPrefix}" not found.` }
  }

  const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, parseInt(maxResults, 10) || 25))
  const args = [
    '--line-number',
    '--no-heading',
    '--color=never',
    '--max-count=5',
    '--max-filesize=256K',
    ...(caseSensitive ? [] : ['--ignore-case']),
    '--glob=!node_modules/**',
    '--glob=!.git/**',
    '--glob=!coverage/**',
    '--glob=!public/**',
    '--glob=!logs/**',
    '--glob=!data/**',
    '--glob=!tts_engine/**',
    '--glob=!.env',
    '--glob=!service-account.json',
    '--glob=!youtube_cookies.txt',
    '--glob=!package-lock.json',
    '--',
    cleanQuery,
    searchTarget
  ]

  try {
    const { stdout } = await execFileAsync('rg', args, {
      cwd: ROOT_DIR,
      timeout: 8000,
      maxBuffer: 1024 * 1024
    })
    const lines = stdout
      .split('\n')
      .filter(Boolean)
      .slice(0, limit)
      .map(line => {
        const relLine = line.startsWith(ROOT_DIR)
          ? line.slice(ROOT_DIR.length + 1)
          : line
        return relLine.length > 240 ? relLine.slice(0, 240) + '...' : relLine
      })

    return {
      success: true,
      operation: 'search',
      query: cleanQuery,
      match_count: lines.length,
      matches: lines
    }
  } catch (err) {
    // rg exits with code 1 when zero matches are found
    if (err.code === 1) {
      return {
        success: true,
        operation: 'search',
        query: cleanQuery,
        match_count: 0,
        matches: []
      }
    }
    return {
      success: false,
      operation: 'search',
      error: `Search failed: ${err.message}`
    }
  }
}

function findFiles ({ query, pathPrefix = '' }) {
  const needle = String(query || '').trim().toLowerCase()
  const cleanPrefix = String(pathPrefix || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const startDir = cleanPrefix ? path.resolve(ROOT_DIR, cleanPrefix) : ROOT_DIR
  if (!startDir.startsWith(ROOT_DIR) || !fs.existsSync(startDir)) {
    return { success: false, error: `Directory "${cleanPrefix}" not found.` }
  }

  const allFiles = walkRepoFiles(startDir, cleanPrefix)
  const matched = needle
    ? allFiles.filter(f => f.toLowerCase().includes(needle))
    : allFiles

  return {
    success: true,
    operation: 'find_files',
    query: needle || '*',
    count: matched.length,
    files: matched.slice(0, 60)
  }
}

function readCodeSlice ({ filePath, startLine = 1, endLine = null }) {
  const rawPath = String(filePath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!rawPath) {
    return { success: false, error: 'Parameter "file_path" is required for operation="read".' }
  }
  if (!isSafeRelativePath(rawPath)) {
    return { success: false, error: `Access denied for "${rawPath}". Sensitive, ignored, or binary files are blocked.` }
  }

  const fullPath = path.resolve(ROOT_DIR, rawPath)
  if (!fullPath.startsWith(ROOT_DIR) || !fs.existsSync(fullPath)) {
    return { success: false, error: `File "${rawPath}" does not exist.` }
  }

  const stat = fs.statSync(fullPath)
  if (stat.isDirectory()) {
    return buildCodebaseMap(rawPath)
  }

  const lines = fs.readFileSync(fullPath, 'utf8').split('\n')
  const start = Math.max(1, parseInt(startLine, 10) || 1)
  const requestedEnd = endLine ? parseInt(endLine, 10) : (start + 119)
  const end = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, start + MAX_READ_LINES - 1)))

  const numbered = lines
    .slice(start - 1, end)
    .map((line, idx) => `${start + idx}: ${line}`)
    .join('\n')

  return {
    success: true,
    operation: 'read',
    file_path: rawPath,
    start_line: start,
    end_line: end,
    total_lines: lines.length,
    content: numbered
  }
}

module.exports = {
  name: 'inspect_codebase',
  description: 'Gives broad read-only visibility into Skynet\'s entire source codebase (backend, Discord adapters, actions, frontend React app, tests, configs) while excluding secrets/node_modules. Use operation="map" to see the repo file tree, operation="search" for fast ripgrep regex/text search across all files, operation="find_files" to locate files by name, or operation="read" to read line-numbered slices of any file.',
  schema: {
    operation: {
      type: 'string',
      description: 'One of: "map" (project file tree), "search" (ripgrep search across codebase), "find_files" (find files by name), or "read" (read line-numbered slice of a file).'
    },
    query: {
      type: 'string',
      description: 'Search pattern/keyword for operation="search" or filename substring for operation="find_files".'
    },
    file_path: {
      type: 'string',
      description: 'Relative file path for operation="read" (e.g. "util/chat/AgentTurnManager.js", "frontend/src/hooks/useChat.ts").'
    },
    path_prefix: {
      type: 'string',
      description: 'Optional directory prefix to scope "map", "search", or "find_files" (e.g. "util/actions", "frontend/src", "server").'
    },
    start_line: {
      type: 'number',
      description: 'Optional 1-indexed start line for operation="read" (default: 1).'
    },
    end_line: {
      type: 'number',
      description: 'Optional 1-indexed end line for operation="read" (max 250 lines per call).'
    },
    max_results: {
      type: 'number',
      description: 'Optional max matches for operation="search" (default: 25, max: 40).'
    },
    case_sensitive: {
      type: 'boolean',
      description: 'Optional case-sensitive toggle for operation="search" (default: false).'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const op = String(params.operation || 'map').toLowerCase().trim()
    if (op === 'map') {
      return buildCodebaseMap(params.path_prefix)
    }
    if (op === 'search') {
      return await searchCodebase({
        query: params.query,
        pathPrefix: params.path_prefix,
        maxResults: params.max_results,
        caseSensitive: Boolean(params.case_sensitive)
      })
    }
    if (op === 'find_files') {
      return findFiles({ query: params.query, pathPrefix: params.path_prefix })
    }
    if (op === 'read') {
      return readCodeSlice({
        filePath: params.file_path || params.path,
        startLine: params.start_line,
        endLine: params.end_line
      })
    }
    return {
      success: false,
      error: `Unsupported operation "${op}". Use "map", "search", "find_files", or "read".`
    }
  },
  isSafeRelativePath,
  buildCodebaseMap,
  findFiles,
  readCodeSlice
}
