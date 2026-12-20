const { markChannelInFlight, clearChannelInFlight } = require('./inFlightChannels')

const active = new Map()
const recent = []
const MAX_RECENT = 8

function registerTask ({ id, type = 'background', label = 'Task', progress = 'Running...' }) {
  const entry = {
    id,
    type,
    label: String(label || 'Task').slice(0, 80),
    status: 'running',
    progress: String(progress || 'Running...').slice(0, 100),
    startedAt: Date.now()
  }
  active.set(id, entry)
  markChannelInFlight(`bg_${id}`)
  return entry
}

function updateTaskProgress (id, progress) {
  const entry = active.get(id)
  if (entry && progress) {
    entry.progress = String(progress).slice(0, 100)
  }
}

function completeTask (id, { status = 'done', summary = '' } = {}) {
  const entry = active.get(id)
  active.delete(id)
  clearChannelInFlight(`bg_${id}`)
  if (!entry) return
  recent.unshift({
    ...entry,
    status,
    summary: String(summary || '').slice(0, 120),
    finishedAt: Date.now(),
    durationMs: Date.now() - entry.startedAt
  })
  if (recent.length > MAX_RECENT) recent.length = MAX_RECENT
}

function getActiveTasks () {
  return Array.from(active.values())
}

function getRecentTasks (limit = 5) {
  return recent.slice(0, limit)
}

module.exports = {
  registerTask,
  updateTaskProgress,
  completeTask,
  getActiveTasks,
  getRecentTasks
}
