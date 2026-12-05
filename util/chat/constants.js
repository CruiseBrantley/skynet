const THOUGHT_SCRUB_REGEX =
  /^(?:Thinking\.\.\.|Let me check\.\.\.|One moment\.\.\.|Searching\.\.\.|Analyzing\.\.\.|Polishing response\.\.\.|Finalizing\.\.\.)$|^>\s*(?:\*+)?(?:Thinking\.\.\.|Thought:?|Let me check\.\.\.|Searching\.\.\.|Analyzing\.\.\.|Polishing response\.\.\.|Finalizing\.\.\.).*$/gmi
const BOILERPLATE_SCRUB_REGEX =
  /I am (?:a |an )?[\s\S]*?developed by Google[\s\S]*?\.|How may I assist you today\?|As a large language model[\s\S]*?\./gi
const ID_SCRUB_REGEX = /^\[ID:\s*[^\]]+\](?:\s*\[Reactions:\s*[^\]]+\])?(?:\s*@?[\w\d._-]+(?:\s*\([^)]+\))?)?(?:\s*\(in reply to [^)]+\))?:\s*/gmi
const BOT_PREFIX_SCRUB_REGEX = /^(?:(?:<@!?\d+>|@(?:skynet|bot))\s*[:,]?\s*|(?:skynet|bot)\s*:\s*)+/gmi

function stripBotPrefix (text, botName = 'Skynet') {
  if (!text) return ''
  const escaped = (botName || 'Skynet').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const prefixPattern = new RegExp(
    `^(?:(?:<@!?\\d+>|@(?:${escaped}|skynet|bot))\\s*[:,]?\\s*|(?:${escaped}|skynet|bot)\\s*:\\s*)+`,
    'gmi'
  )
  return text.replace(ID_SCRUB_REGEX, '').replace(prefixPattern, '')
}

const MUTATION_TOOLS = new Set([
  'create_slash_command',
  'deploy_slash_commands',
  'manage_command',
  'manage_triggers',
  'manage_workflows',
  'write_state',
  'schedule_task',
  'cancel_task',
  'update_task',
  'send_embed',
  'send_message',
  'send_poll',
  'send_thread',
  'send_gif',
  'add_reaction',
  'remove_reaction',
  'remember',
  'forget',
  'music'
])

module.exports = {
  THOUGHT_SCRUB_REGEX,
  BOILERPLATE_SCRUB_REGEX,
  ID_SCRUB_REGEX,
  BOT_PREFIX_SCRUB_REGEX,
  stripBotPrefix,
  MUTATION_TOOLS
}
