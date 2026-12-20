const logger = require('../../logger')
const bgRegistry = require('../backgroundTaskRegistry')
const spawnSubagents = require('./spawn_subagents')

const DEFAULT_ANGLES = (topic) => [
  { role: 'Core Overview & Specs', prompt: `Research the key facts, specifications, and latest 2026 details for: ${topic}. Return concrete data and verbatim source URLs.` },
  { role: 'Pricing & Live Availability', prompt: `Find current prices, deals, and direct product/official URLs for: ${topic}. Verify prices match the linked pages.` },
  { role: 'Reviews, Pros & Drawbacks', prompt: `Find real user reviews, common complaints, reliability notes, and top alternatives for: ${topic}. Include verbatim source URLs.` }
]

async function planResearchAngles (topic, targetCount = 3) {
  try {
    const { queryOllamaWithContext } = require('../ollama')
    const resp = await queryOllamaWithContext(
      [
        {
          role: 'system',
          content: 'You decompose a research topic into distinct, non-overlapping sub-agent research angles. Respond ONLY with JSON: {"angles":[{"role":"short 2-4 word role","prompt":"specific research instruction asking for concrete facts and verbatim URLs"}]}'
        },
        {
          role: 'user',
          content: `Create ${targetCount} distinct research angles for: "${topic}"`
        }
      ],
      { think: false, format: 'json', tools: [] },
      'Skynet',
      null
    )
    const raw = (resp?.message?.content || '').trim()
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed?.angles) && parsed.angles.length >= 2) {
      return parsed.angles
        .filter(a => a && a.prompt)
        .slice(0, 4)
        .map((a, i) => ({
          role: String(a.role || `Angle ${i + 1}`).slice(0, 50),
          prompt: String(a.prompt).trim()
        }))
    }
  } catch (err) {
    logger.warn(`deep_research: Angle planning fell back to defaults: ${err.message}`)
  }
  return DEFAULT_ANGLES(topic).slice(0, targetCount)
}

module.exports = {
  name: 'deep_research',
  description: 'Autonomous multi-angle deep research powered by parallel sub-agents. Plans 3-4 distinct research angles, fans out parallel workers to search/browse and collect verified URLs, and optionally attaches a downloadable Markdown report artifact.',
  schema: {
    topic: {
      type: 'string',
      description: 'The full research question, product comparison, or topic to investigate thoroughly.'
    },
    angles: {
      type: 'array',
      description: 'Optional list of specific sub-questions/angles to research in parallel (if omitted, Skynet automatically plans 3-4 angles).'
    },
    depth: {
      type: 'string',
      description: '"standard" (3 parallel workers, default) or "deep" (4 parallel workers + downloadable Markdown report artifact).'
    },
    save_report: {
      type: 'boolean',
      description: 'If true (default when depth="deep"), uploads a downloadable Markdown research report to the channel/Web UI.'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const topic = String(params.topic || params.query || '').trim()
    if (!topic) {
      return { success: false, error: 'Parameter "topic" is required for deep_research.' }
    }

    if (context?.isSubagent || context?.interaction?.isSubagent) {
      return { success: false, error: 'Cannot invoke deep_research from inside a sub-agent.' }
    }

    const isDeep = String(params.depth || 'standard').toLowerCase() === 'deep'
    const wantReport = params.save_report === true || (isDeep && params.save_report !== false)
    const targetAngles = isDeep ? 4 : 3
    const taskId = `dr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`

    bgRegistry.registerTask({
      id: taskId,
      type: 'deep_research',
      label: `Deep Research: ${topic.slice(0, 55)}`,
      progress: 'Planning research angles...'
    })

    const startTime = Date.now()
    try {
      let plannedAngles
      if (Array.isArray(params.angles) && params.angles.length > 0) {
        plannedAngles = params.angles.slice(0, 4).map((a, i) => (
          typeof a === 'string'
            ? { role: `Angle ${i + 1}`, prompt: `${a} (Topic: ${topic}). Return concrete facts and verbatim URLs.` }
            : { role: String(a.role || `Angle ${i + 1}`), prompt: String(a.prompt || a.query || topic) }
        ))
      } else {
        plannedAngles = await planResearchAngles(topic, targetAngles)
      }

      bgRegistry.updateTaskProgress(taskId, `Fanning out ${plannedAngles.length} parallel researchers...`)

      const subRes = await spawnSubagents.execute(bot, channel, {
        label: `Deep Research (${plannedAngles.length} angles): ${topic.slice(0, 40)}`,
        tasks: plannedAngles.map(a => ({
          role: a.role,
          prompt: a.prompt,
          max_steps: isDeep ? 7 : 5
        }))
      }, context)

      let uploadedReport = null
      if (wantReport && subRes.success && channel && typeof channel.send === 'function') {
        try {
          const mdLines = [
            `# Deep Research Report: ${topic}`,
            `_Generated ${new Date().toLocaleString()} across ${subRes.succeeded}/${subRes.total} parallel research workers._`,
            ''
          ]
          for (const r of (subRes.results || [])) {
            mdLines.push(`## ${r.role}`)
            mdLines.push(r.success ? r.summary : `_(Worker failed: ${r.error || 'unknown error'})_`)
            mdLines.push('')
          }
          if (Array.isArray(subRes.verified_urls) && subRes.verified_urls.length > 0) {
            mdLines.push('## Verified Source URLs')
            for (const u of subRes.verified_urls) mdLines.push(`- ${u}`)
            mdLines.push('')
          }
          const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 36) || 'report'
          const fileName = `research_${slug}.md`
          await channel.send({
            files: [{ attachment: Buffer.from(mdLines.join('\n'), 'utf8'), name: fileName }]
          })
          uploadedReport = fileName
        } catch (uploadErr) {
          logger.warn(`deep_research: Failed to upload Markdown report: ${uploadErr.message}`)
        }
      }

      bgRegistry.completeTask(taskId, {
        status: subRes.success ? 'done' : 'failed',
        summary: `${subRes.succeeded || 0}/${subRes.total || 0} angles completed`
      })

      return {
        success: Boolean(subRes.success),
        topic,
        angles_completed: `${subRes.succeeded || 0}/${subRes.total || 0}`,
        verified_urls: subRes.verified_urls || [],
        findings: (subRes.results || []).map(r => ({
          role: r.role,
          success: r.success,
          summary: r.summary || r.error
        })),
        ...(uploadedReport ? { report_artifact: uploadedReport } : {}),
        duration_ms: Date.now() - startTime
      }
    } catch (err) {
      bgRegistry.completeTask(taskId, { status: 'failed', summary: err.message })
      return { success: false, error: err.message }
    }
  }
}
