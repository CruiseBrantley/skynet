#!/usr/bin/env node
/**
 * Idle-aware Skynet service restarter.
 * Checks localhost /api/internal/status and waits until no Discord or Web Chat turns
 * are actively in-flight before restarting com.user.skynet via launchctl.
 */
require('dotenv').config()
const { execSync } = require('child_process')

const PORT = parseInt(process.env.TWITCH_LISTEN_PORT, 10) || 3000
const STATUS_URL = `http://127.0.0.1:${PORT}/api/internal/status`
const POLL_MS = 2000
const MAX_WAIT_MS = (parseInt(process.env.RESTART_MAX_WAIT_SECONDS, 10) || 300) * 1000
const force = process.argv.includes('--force')
const skipIfBusy = process.argv.includes('--skip-if-busy')

async function checkStatus () {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    const res = await fetch(STATUS_URL, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return null
    return await res.json()
  } catch (_) {
    return null
  }
}

function restartService () {
  const uid = process.getuid()
  execSync(`launchctl kickstart -k gui/${uid}/com.user.skynet`, { stdio: 'inherit' })
}

async function main () {
  if (force) {
    console.log('safe-restart: --force specified; restarting immediately.')
    restartService()
    return
  }

  const startedAt = Date.now()
  let waited = false

  while (true) {
    const status = await checkStatus()
    if (!status || !status.busy) {
      if (waited) {
        console.log('safe-restart: Skynet is now idle; restarting service.')
      }
      restartService()
      return
    }

    const elapsedSec = Math.round((Date.now() - startedAt) / 1000)
    if (skipIfBusy) {
      console.log(`safe-restart: Skynet is busy (${status.inFlightCount} active turn(s): ${(status.inFlightChannels || []).join(', ')}). Skipping restart (--skip-if-busy).`)
      return
    }
    if (Date.now() - startedAt >= MAX_WAIT_MS) {
      console.warn(`safe-restart: Timed out waiting after ${elapsedSec}s while still busy; aborting restart to avoid interrupting active work.`)
      process.exit(1)
    }

    if (!waited || elapsedSec % 10 === 0) {
      console.log(`safe-restart: Waiting for ${status.inFlightCount} active turn(s) to finish (${elapsedSec}s elapsed)...`)
    }
    waited = true
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
}

main().catch((err) => {
  console.error(`safe-restart: Error: ${err.message}`)
  process.exit(1)
})
