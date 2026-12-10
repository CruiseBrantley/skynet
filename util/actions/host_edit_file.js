const fs = require('fs')
const path = require('path')
const os = require('os')
const logger = require('../../logger')

const HOME_DIR = process.env.OWNER_WORKSPACE_ROOT || os.homedir()

const BLOCKED_FILE_PATTERNS = [
  /\/id_rsa$/i,
  /\/id_ed25519$/i,
  /\.pem$/i,
  /\.key$/i,
  /\/secrets\.json$/i
]

module.exports = {
  name: 'host_edit_file',
  description: 'Owner-Only: Applies surgical search-and-replace edits to an existing file on the local host without rewriting the entire file. Atomic: if any target string is not found, no changes are written.',
  ownerOnly: true,
  schema: {
    file_path: {
      type: 'string',
      description: 'Absolute or relative path to the existing file to edit.'
    },
    target: {
      type: 'string',
      description: 'Exact existing text to replace (for a single edit).'
    },
    replacement: {
      type: 'string',
      description: 'Replacement text (use empty string to delete target).'
    },
    edits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          replacement: { type: 'string' }
        }
      },
      description: 'Optional list of { target, replacement } pairs to apply in one atomic call instead of a single target/replacement.'
    },
    replace_all: {
      type: 'boolean',
      description: 'If true, replace all occurrences of each target; default false (requires a unique match to prevent accidental edits).'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const rawPath = String(params.file_path || '').trim()
    if (!rawPath) {
      return { success: false, error: 'Parameter "file_path" is required.' }
    }

    const resolvedPath = rawPath.startsWith('~')
      ? path.join(HOME_DIR, rawPath.slice(1))
      : (path.isAbsolute(rawPath) ? rawPath : path.resolve(process.cwd(), rawPath))

    if (!resolvedPath.startsWith(HOME_DIR) && !resolvedPath.startsWith(process.cwd())) {
      return { success: false, error: `Access Denied: "${resolvedPath}" is outside allowed workspace root.` }
    }

    if (BLOCKED_FILE_PATTERNS.some(re => re.test(resolvedPath))) {
      return { success: false, error: `Access to sensitive file "${resolvedPath}" is blocked by security policy.` }
    }

    if (!fs.existsSync(resolvedPath)) {
      return { success: false, error: `File "${resolvedPath}" does not exist.` }
    }

    const editsList = Array.isArray(params.edits) && params.edits.length > 0
      ? params.edits
      : (params.target !== undefined ? [{ target: params.target, replacement: params.replacement ?? '' }] : [])

    if (editsList.length === 0) {
      return { success: false, error: 'Provide either "target" + "replacement" or a non-empty "edits" array.' }
    }

    const replaceAll = Boolean(params.replace_all)

    try {
      const original = fs.readFileSync(resolvedPath, 'utf8')
      const failures = []

      // Validate all targets against original content first (atomic check)
      for (let i = 0; i < editsList.length; i++) {
        const t = String(editsList[i]?.target ?? '')
        if (!t) {
          failures.push(`Edit #${i + 1}: empty target string.`)
          continue
        }
        const firstIdx = original.indexOf(t)
        if (firstIdx === -1) {
          failures.push(`Edit #${i + 1}: target not found in file.`)
          continue
        }
        if (!replaceAll && original.indexOf(t, firstIdx + 1) !== -1) {
          failures.push(`Edit #${i + 1}: target matched multiple times. Provide more surrounding context or set replace_all=true.`)
        }
      }

      if (failures.length > 0) {
        return {
          success: false,
          error: `No edits applied:\n${failures.join('\n')}`
        }
      }

      let updated = original
      let replacementsMade = 0
      for (const edit of editsList) {
        const t = String(edit.target)
        const r = String(edit.replacement ?? '')
        if (replaceAll) {
          const parts = updated.split(t)
          replacementsMade += parts.length - 1
          updated = parts.join(r)
        } else {
          const idx = updated.indexOf(t)
          if (idx === -1) {
            return { success: false, error: 'Overlapping edits detected; no changes were written.' }
          }
          updated = updated.slice(0, idx) + r + updated.slice(idx + t.length)
          replacementsMade++
        }
      }

      fs.writeFileSync(resolvedPath, updated, 'utf8')
      logger.info(`host_edit_file: Applied ${replacementsMade} edit(s) to ${resolvedPath}`)

      return {
        success: true,
        file_path: resolvedPath,
        edits_applied: replacementsMade,
        line_delta: updated.split('\n').length - original.split('\n').length
      }
    } catch (err) {
      return { success: false, error: `Failed to edit "${resolvedPath}": ${err.message}` }
    }
  }
}
