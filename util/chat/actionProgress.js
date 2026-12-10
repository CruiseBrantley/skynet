/**
 * Formats tool names and arguments into human-readable Antigravity-style action labels.
 *
 * Example:
 *   read_system_file { file_path: "frontend/src/App.module.css" }
 *   -> active: "Reading frontend/src/App.module.css..."
 *   -> done: "Read frontend/src/App.module.css"
 */
function formatUrlLabel (rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return 'endpoint'
  try {
    const u = new URL(rawUrl)
    const host = u.hostname.replace(/^www\./, '')
    const cleanPath = u.pathname && u.pathname !== '/'
      ? u.pathname.replace(/\/+$/, '').slice(0, 42)
      : ''
    return cleanPath ? `${host}${cleanPath}` : host
  } catch {
    return rawUrl.slice(0, 48)
  }
}

function formatActionDescription (name, args = {}, status = 'active') {
  const toolName = (name || '').toLowerCase().trim().replace(/^\/+/, '')
  const isDone = status === 'done'
  const isError = status === 'error'

  let desc = ''
  switch (toolName) {
    case 'read_system_file': {
      const file = args.file_path || args.path || args.filename || 'file'
      desc = isDone ? `Read \`${file}\`` : `Reading \`${file}\`...`
      break
    }
    case 'inspect_codebase': {
      const op = (args.operation || 'map').toLowerCase()
      if (op === 'search') {
        const q = (args.query || 'code').toString().slice(0, 40)
        desc = isDone ? `Searched codebase for "${q}"` : `Searching codebase for "${q}"...`
      } else if (op === 'find_files') {
        const q = (args.query || '*').toString().slice(0, 40)
        desc = isDone ? `Found files matching "${q}"` : `Finding files matching "${q}"...`
      } else if (op === 'read') {
        const file = args.file_path || args.path || 'file'
        desc = isDone ? `Read \`${file}\`` : `Reading \`${file}\`...`
      } else {
        const prefix = args.path_prefix ? ` (${args.path_prefix})` : ''
        desc = isDone ? `Mapped codebase${prefix}` : `Mapping codebase${prefix}...`
      }
      break
    }
    case 'write_system_file':
    case 'host_edit_file': {
      const file = args.file_path || args.path || args.filename || 'file'
      desc = isDone ? `Edited \`${file}\`` : `Editing \`${file}\`...`
      break
    }
    case 'run_code': {
      const lang = (args.language || 'python').toLowerCase()
      desc = isDone ? `Ran ${lang} script` : `Running ${lang} script...`
      break
    }
    case 'run_background_task': {
      const label = (args.label || 'background task').toString().slice(0, 48)
      desc = isDone ? `Started background task "${label}"` : `Starting background task "${label}"...`
      break
    }
    case 'manage_mcp': {
      const op = (args.operation || 'list').toLowerCase()
      const target = args.name ? ` "${args.name}"` : ''
      desc = isDone ? `Managed MCP (${op}${target})` : `Managing MCP (${op}${target})...`
      break
    }
    case 'web_search': {
      const q = args.query || args.q || 'web'
      desc = isDone ? `Searched web for "${q}"` : `Searching web for "${q}"...`
      break
    }
    case 'ask_user': {
      const q = (args.question || 'clarification').toString().slice(0, 50)
      desc = isDone ? `Asked "${q}"` : `Waiting for your answer: "${q}"...`
      break
    }
    case 'http_request': {
      const target = formatUrlLabel(args.url || args.uri)
      const method = (args.method || 'GET').toUpperCase()
      const prefix = method === 'GET' ? '' : `${method} `
      desc = isDone ? `Queried ${prefix}\`${target}\`` : `Querying ${prefix}\`${target}\`...`
      break
    }
    case 'browse_page': {
      const target = args.url ? formatUrlLabel(args.url) : 'active browser tab'
      desc = isDone ? `Browsed \`${target}\`` : `Browsing \`${target}\`...`
      break
    }
    case 'fetch_web_content':
    case 'web_fetch': {
      const u = formatUrlLabel(args.url)
      desc = isDone ? `Fetched \`${u}\`` : `Fetching \`${u}\`...`
      break
    }
    case 'fetch_feed': {
      const target = formatUrlLabel(args.url || args.feed_url)
      desc = isDone ? `Fetched feed from \`${target}\`` : `Fetching feed from \`${target}\`...`
      break
    }
    case 'fetch_messages': {
      const lim = args.limit ? ` (${args.limit})` : ''
      desc = isDone ? `Read channel messages${lim}` : `Reading channel messages${lim}...`
      break
    }
    case 'music': {
      const op = (args.operation || 'play').toLowerCase()
      if (op === 'play') {
        const q = (args.query || args.url || 'track').toString().slice(0, 45)
        const clip = args.start || args.end || args.duration
          ? ` (${[args.start, args.end ? `to ${args.end}` : (args.duration ? `for ${args.duration}` : '')].filter(Boolean).join(' ')})`
          : ''
        desc = isDone ? `Queued "${q}"${clip}` : `Playing "${q}"${clip}...`
      } else if (op === 'volume' && args.volume !== undefined) {
        desc = isDone ? `Set volume to ${args.volume}%` : `Setting volume to ${args.volume}%...`
      } else {
        desc = isDone ? `Music: ${op}` : `Music: ${op}...`
      }
      break
    }
    case 'google_calendar': {
      const op = (args.operation || 'list_events').replace(/_/g, ' ')
      const target = args.summary || args.query ? ` ("${String(args.summary || args.query).slice(0, 35)}")` : ''
      desc = isDone ? `Calendar: ${op}${target}` : `Calendar: ${op}${target}...`
      break
    }
    case 'anime_sync': {
      desc = isDone ? 'Synced anime watchlist' : 'Syncing anime watchlist...'
      break
    }
    case 'animelist': {
      const op = args.operation || args.action || 'check'
      const title = args.title ? ` "${String(args.title).slice(0, 35)}"` : ''
      desc = isDone ? `Anime list (${op})${title}` : `Anime list (${op})${title}...`
      break
    }
    case 'host_exec': {
      const cmd = String(args.command || args.cmd || 'command').slice(0, 45)
      desc = isDone ? `Ran \`${cmd}\`` : `Running \`${cmd}\`...`
      break
    }
    case 'host_read_file': {
      const file = args.file_path || args.path || 'file'
      desc = isDone ? `Read \`${file}\`` : `Reading \`${file}\`...`
      break
    }
    case 'host_write_file': {
      const file = args.file_path || args.path || 'file'
      desc = isDone ? `Wrote \`${file}\`` : `Writing \`${file}\`...`
      break
    }
    case 'get_twitch_status': {
      const user = args.username || args.channel || ''
      desc = isDone
        ? (user ? `Checked Twitch status for ${user}` : 'Checked Twitch stream status')
        : (user ? `Checking Twitch status for ${user}...` : 'Checking Twitch stream status...')
      break
    }
    case 'get_host_stats': {
      desc = isDone ? 'Checked host system stats' : 'Checking host system stats...'
      break
    }
    case 'send_gif': {
      const q = args.query || args.search || 'GIF'
      desc = isDone ? `Sent GIF for "${q}"` : `Finding GIF for "${q}"...`
      break
    }
    case 'summarize_history': {
      desc = isDone ? 'Summarized channel history' : 'Summarizing channel history...'
      break
    }
    case 'read_state': {
      const key = args.key || args.state_key || 'state'
      desc = isDone ? `Inspected state for \`${key}\`` : `Inspecting state for \`${key}\`...`
      break
    }
    case 'write_state': {
      const key = args.key || args.state_key || 'state'
      desc = isDone ? `Updated state for \`${key}\`` : `Updating state for \`${key}\`...`
      break
    }
    case 'remember': {
      const key = args.key || 'memory'
      desc = isDone ? `Stored memory for "${key}"` : `Storing memory for "${key}"...`
      break
    }
    case 'recall': {
      const key = args.key || 'memory'
      desc = isDone ? `Retrieved memory for "${key}"` : `Retrieving memory for "${key}"...`
      break
    }
    case 'forget': {
      const key = args.key || 'memory'
      desc = isDone ? `Cleared memory for "${key}"` : `Clearing memory for "${key}"...`
      break
    }
    case 'send_embed': {
      desc = isDone ? 'Published embed to channel' : 'Publishing embed...'
      break
    }
    case 'send_poll': {
      const question = args.question || 'poll'
      desc = isDone ? `Created poll "${question}"` : `Creating poll "${question}"...`
      break
    }
    case 'send_message': {
      desc = isDone ? 'Sent message to channel' : 'Sending message to channel...'
      break
    }
    case 'add_reaction': {
      const emoji = args.emoji || 'reaction'
      desc = isDone ? `Added reaction ${emoji}` : `Adding reaction ${emoji}...`
      break
    }
    case 'remove_reaction': {
      const emoji = args.emoji || 'reaction'
      desc = isDone ? `Removed reaction ${emoji}` : `Removing reaction ${emoji}...`
      break
    }
    case 'create_slash_command': {
      const name = args.name || 'command'
      desc = isDone ? `Created slash command \`/${name}\`` : `Creating slash command \`/${name}\`...`
      break
    }
    case 'read_dms': {
      desc = isDone ? 'Inspected direct messages' : 'Inspecting direct messages...'
      break
    }
    case 'list_channels': {
      desc = isDone ? 'Inspected server channels' : 'Inspecting server channels...'
      break
    }
    default: {
      const prettyName = toolName.replace(/_/g, ' ')
      const hint = args.query || args.url || args.title || args.key || args.operation || ''
      const hintStr = hint ? ` (${String(hint).slice(0, 40)})` : ''
      desc = isDone ? `Completed ${prettyName}${hintStr}` : `Executing ${prettyName}${hintStr}...`
      break
    }
  }

  if (isError) {
    return `Failed: ${desc.replace(/\.\.\.$/, '')}`
  }
  return desc
}

/**
 * Tracks an ordered list of actions for an agent turn and renders
 * progressive markdown checklists suitable for Discord and Web chat.
 */
class ActionProgressTracker {
  constructor ({ botName = 'Skynet' } = {}) {
    this.botName = botName
    this.actions = []
  }

  /**
   * Records the start of a tool execution.
   */
  startAction (name, args) {
    const desc = formatActionDescription(name, args, 'active')
    const item = {
      name,
      args,
      status: 'active',
      desc,
      startTime: Date.now()
    }
    this.actions.push(item)
    return item
  }

  /**
   * Marks the current action as completed (success or error).
   */
  finishAction (name, success = true) {
    for (let i = this.actions.length - 1; i >= 0; i--) {
      if (this.actions[i].name === name && this.actions[i].status === 'active') {
        this.actions[i].status = success ? 'done' : 'error'
        this.actions[i].desc = formatActionDescription(name, this.actions[i].args, success ? 'done' : 'error')
        this.actions[i].endTime = Date.now()
        break
      }
    }
  }

  /**
   * Formats the checklist for Discord messages.
   *
   * Example:
   *   ✓ Read `frontend/src/App.module.css`
   *   • Searching web for "iOS Safari dvh bug"...
   */
  renderDiscordProgress () {
    if (this.actions.length === 0) {
      return `*${this.botName} is thinking...*`
    }

    const lines = this.actions.map(act => {
      if (act.status === 'done') {
        return `✓ ${act.desc}`
      } else if (act.status === 'error') {
        return `✗ ${act.desc}`
      } else {
        return `• ${act.desc}`
      }
    })

    return lines.join('\n')
  }

  /**
   * Returns the latest active action description or summary.
   */
  getLatestStatus () {
    if (this.actions.length === 0) {
      return `${this.botName} is thinking...`
    }
    const last = this.actions[this.actions.length - 1]
    return last.desc
  }

  /**
   * Alias for web status rendering.
   */
  renderWebStatus () {
    return this.getLatestStatus()
  }
}

module.exports = {
  formatActionDescription,
  ActionProgressTracker
}
