const { ComponentType, EmbedBuilder, MessageFlags } = require('discord.js')
const GuildQueue = require('./GuildQueue')
const logger = require('../logger')
const musicUI = require('./MusicUI')

/**
 * Singleton that manages per-guild music queues.
 * All state is keyed by guildId — no cross-server leakage.
 */
class MusicManager {
  constructor () {
    /** @type {Map<string, GuildQueue>} */
    this.queues = new Map()
    /** @type {Map<string, { stageMessage: any, textChannel: any, updateTimer: NodeJS.Timeout|null, deleteTimer: NodeJS.Timeout|null }>} */
    this.uiStates = new Map()
    /** @type {Set<string>} */
    this._handledInteractions = new Set()
  }

  /**
     * Get or create the queue for a guild. Each guild is fully isolated.
     */
  getOrCreateQueue (guildId, adapterCreator) {
    if (!this.queues.has(guildId)) {
      logger.info(`Creating new music queue for guild ${guildId}`)
      const queue = new GuildQueue(guildId, adapterCreator)

      // Hook into queue events for automatic UI management
      queue.onTrackStart = (track) => {
        this._handleTrackStart(guildId, track)
      }
      queue.onQueueEnd = () => this._scheduleIdleDelete(guildId)
      queue.onAutoplayTrigger = (lastTrack, history) => this.triggerAutoplay(guildId, lastTrack, history)
      this.queues.set(guildId, queue)
    }
    return this.queues.get(guildId)
  }

  /**
     * Get the queue for a guild, or null if none exists.
     */
  getQueue (guildId) {
    return this.queues.get(guildId) || null
  }

  /**
     * Add a track to the guild's queue and start playback if idle.
     * Does NOT clear the queue — use this for all play operations.
     * @param {object} interaction - Discord interaction (needs guildId and member voice state)
     * @param {object} track - { url, title, channel?, duration?, thumbnail? }
     * @returns {GuildQueue} The guild queue instance
     */
  async enqueue (interaction, track, user = null) {
    const guildId = interaction.guildId
    const channelId = interaction.member?.voice?.channelId

    if (!channelId) {
      throw new Error('You need to be in a voice channel to play music.')
    }

    const queue = this.getOrCreateQueue(guildId, interaction.guild.voiceAdapterCreator)
    const channel = interaction.guild.channels.cache.get(channelId)
    await queue.join(channel)

    // Add to queue with requester info
    const requester = user || interaction.user || 'Unknown'
    queue.add(track, requester)

    return queue
  }

  /**
     * Add a batch of tracks to the guild's queue.
     * @param {object} interaction
     * @param {object[]} tracks - Array of { url, title, channel?, duration?, thumbnail? }
     * @returns {GuildQueue}
     */
  async enqueueBatch (interaction, tracks, user = null) {
    const guildId = interaction.guildId
    const channelId = interaction.member?.voice?.channelId

    if (!channelId) {
      throw new Error('You need to be in a voice channel to play music.')
    }

    const queue = this.getOrCreateQueue(guildId, interaction.guild.voiceAdapterCreator)
    const channel = interaction.guild.channels.cache.get(channelId)
    await queue.join(channel)

    // Add to queue with requester info
    const requester = user || interaction.user || 'Unknown'
    queue.addBatch(tracks, requester)

    return queue
  }

  /**
     * Skip the current track in the guild.
     */
  skip (guildId) {
    const queue = this.queues.get(guildId)
    if (queue) queue.skip()
  }

  /**
     * Pause playback in the guild.
     */
  pause (guildId) {
    const queue = this.queues.get(guildId)
    return queue ? queue.pause() : false
  }

  /**
     * Resume playback in the guild.
     */
  resume (guildId) {
    const queue = this.queues.get(guildId)
    return queue ? queue.resume() : false
  }

  /**
     * Get the currently playing track for a guild.
     */
  nowPlaying (guildId) {
    const queue = this.queues.get(guildId)
    return queue?.currentTrack || null
  }

  /**
     * Get the upcoming tracks for a guild (excludes current).
     */
  getUpcoming (guildId) {
    const queue = this.queues.get(guildId)
    return queue ? [...queue.queue] : []
  }

  /**
     * Seek to a position (in seconds) in the current track.
     * @returns {Promise<boolean>}
     */
  async seek (guildId, seconds) {
    const queue = this.queues.get(guildId)
    return queue ? queue.seek(seconds) : false
  }

  /**
     * Get the current playback position in seconds.
     */
  getPositionSeconds (guildId) {
    const queue = this.queues.get(guildId)
    return queue ? queue.getPositionSeconds() : 0
  }

  /**
     * Centralized button interaction handler for all music controls.
     */
  async handleInteraction (btn) {
    if (btn.id) {
      if (this._handledInteractions.has(btn.id)) return
      this._handledInteractions.add(btn.id)
      const timer = setTimeout(() => this._handledInteractions.delete(btn.id), 10000)
      if (timer.unref) timer.unref()
    }

    const guildId = btn.guildId
    const queue = this.getQueue(guildId)
    if (!queue) {
      await this._handleStaleInteraction(btn)
      return
    }

    try {
      if (btn.customId === 'music_pause') {
        if (queue.isPaused()) {
          this.resume(guildId)
        } else if (queue.isPlaying()) {
          this.pause(guildId)
        }
        await btn.deferUpdate().catch(() => {})
      } else if (btn.customId === 'music_skip') {
        this.skip(guildId)
        await btn.deferUpdate().catch(() => {})
      } else if (btn.customId === 'music_skip_next') {
        const skipped = queue.skipNext()
        if (skipped) {
          await btn.deferUpdate().catch(() => {})
        } else {
          await btn.reply({
            content: '⚠️ No upcoming track to remove.',
            flags: [MessageFlags.SuppressEmbeds, MessageFlags.Ephemeral]
          })
          setTimeout(() => btn.deleteReply().catch(() => {}), 5000)
        }
      } else if (btn.customId === 'music_stop') {
        this.stop(guildId)
        btn.client.user.setActivity(process.env.ACTIVITY || '')
        await btn.deferUpdate().catch(() => {})
      } else if (btn.customId === 'music_restart') {
        await queue.restart()
        // If the queue had ended and the idle-delete timer is running,
        // cancel it and bring the live ticker back — the song is playing again.
        this._cancelIdleDelete(guildId)
        await btn.deferUpdate().catch(() => {})
      } else if (btn.customId === 'music_autoplay') {
        queue.autoplay = !queue.autoplay
        await btn.deferUpdate().catch(() => {})
      } else if (btn.customId === 'music_lyrics') {
        await btn.deferUpdate().catch(() => {})
        const state = this.uiStates.get(guildId)
        if (state) {
          if (state.showLyrics) {
            state.showLyrics = false
          } else {
            state.showLyrics = true
            // Fetch if not already present (or retry if previous lookup failed)
            if ((!state.lyrics || state.lyrics.startsWith('⚠️')) && queue.currentTrack) {
              const lyricsService = require('./LyricsService')
              state.lyrics = await lyricsService.fetchLyrics(
                queue.currentTrack.title,
                queue.currentTrack.channel
              )
              if (!state.lyrics) state.lyrics = '⚠️ No lyrics found for this track.'
            }
          }
        }
      } else if (btn.customId === 'music_shuffle') {
        if (queue.queue.length > 1) {
          queue.shuffle()
          await btn.deferUpdate().catch(() => {})
        } else {
          await btn.reply({
            content: '⚠️ Not enough tracks in the queue to shuffle.',
            flags: [MessageFlags.SuppressEmbeds, MessageFlags.Ephemeral]
          })
          setTimeout(() => btn.deleteReply().catch(() => {}), 5000)
        }
      }

      // Manually trigger a UI update for instant feedback (AIO Abstraction)
      const state = this.uiStates.get(guildId)
      if (state && state.stageMessage) {
        const track = queue.currentTrack
        if (track) {
          const displayState = musicUI.buildFullDisplayState(
            track,
            [...queue.queue],
            queue.getPositionSeconds(),
            queue.isPaused(),
            queue.autoplay,
            { volume: queue.volume, bitrate: queue.bitrate },
            state.showLyrics ? state.lyrics : null
          )
          await state.stageMessage.edit(displayState).catch(() => {})
        }
      }
    } catch (err) {
      logger.error(`Interaction handler failed in ${guildId}: ${err.message}`)
    }
  }

  /**
     * Handle button clicks on existing music messages after a restart or ended queue.
     * Supports Lyrics lookup from the message's embeds and acknowledges other buttons cleanly.
     */
  async _handleStaleInteraction (btn) {
    try {
      if (btn.customId === 'music_lyrics' && btn.message?.embeds?.length) {
        const embeds = btn.message.embeds
        const existingLyricsIdx = embeds.findIndex(e => e.title?.startsWith('📜 Lyrics:'))
        if (existingLyricsIdx !== -1) {
          await btn.deferUpdate().catch(() => {})
          const nextEmbeds = embeds.filter((_, idx) => idx !== existingLyricsIdx)
          await btn.message.edit({ embeds: nextEmbeds }).catch(() => {})
          return
        }

        const playerEmbed = embeds.find(e => e.title && !e.title.startsWith('📜'))
        if (playerEmbed?.title) {
          await btn.deferUpdate().catch(() => {})
          const channelField = playerEmbed.fields?.find(f => f.name?.includes('Channel'))
          const lyricsService = require('./LyricsService')
          const lyrics = await lyricsService.fetchLyrics(playerEmbed.title, channelField?.value || null)
          const body = lyrics || '⚠️ No lyrics found for this track.'
          let desc = body
          if (desc.length > 4000) {
            const breakIdx = desc.lastIndexOf('\n', 3950)
            desc = desc.substring(0, breakIdx > 0 ? breakIdx : 3950) + '\n...'
          }
          const lyricsEmbed = new EmbedBuilder()
            .setColor(playerEmbed.color || 0x5865F2)
            .setTitle(`📜 Lyrics: ${playerEmbed.title}`)
            .setDescription(desc)

          await btn.message.edit({ embeds: [...embeds, lyricsEmbed] }).catch(() => {})
          return
        }
      }

      if (!btn.replied && !btn.deferred) {
        await btn.reply({
          content: '⚠️ No active music session (the queue ended or Skynet restarted). Use `/play` to start music.',
          flags: [MessageFlags.Ephemeral]
        }).catch(() => {})
      }
    } catch (err) {
      logger.error(`Stale music interaction error: ${err.message}`)
    }
  }

  /**
     * Internal: Attach a collector to a music message.
     */
  _attachControlCollector (message, guildId) {
    const collector = message.createMessageComponentCollector({
      componentType: ComponentType.Button,
      time: 1200_000 // 20 minutes
    })

    collector.on('collect', (btn) => this.handleInteraction(btn))

    collector.on('end', (_, reason) => {
      if (reason === 'time' || reason === 'stopped') {
        this.stopUIUpdate(guildId)
      }
    })
  }

  /**
     * Start a periodic UI update loop for the dual-message dashboard.
     */
  startUIUpdate (guildId, stageMessage, textChannel) {
    this.stopUIUpdate(guildId, false)

    const queue = this.getQueue(guildId)
    const state = {
      stageMessage,
      textChannel,
      updateTimer: null,
      deleteTimer: null,
      lyrics: null,
      showLyrics: false,
      trackUrl: queue?.currentTrack?.url || null,
      createdAt: Date.now()
    }
    const dispatchedThumb = musicUI.normalizeThumbnail(queue?.currentTrack?.thumbnail)
    logger.info(`Starting UI ticker for guild ${guildId}. Dispatched Thumbnail: ${dispatchedThumb || 'None'}`)

    // Attach global button listener to ONE message
    this._attachControlCollector(stageMessage, guildId)

    this.uiStates.set(guildId, state)
    // Start the recursive update loop
    this._runUIUpdate(guildId)
    // Warm-fetch lyrics in the background so the Lyrics button opens instantly
    this._prefetchLyrics(guildId, queue?.currentTrack)
  }

  /**
     * Background-fetch and cache lyrics for the active track without blocking playback.
     */
  _prefetchLyrics (guildId, track) {
    if (!track?.title) return
    try {
      const lyricsService = require('./LyricsService')
      lyricsService.fetchLyrics(track.title, track.channel)
        .then(lyrics => {
          const state = this.uiStates.get(guildId)
          if (state && !state.lyrics && lyrics) {
            state.lyrics = lyrics
          }
        })
        .catch(() => {})
    } catch (_) {}
  }

  /**
     * Internal: Recursive UI update loop using setTimeout to avoid overlapping ticks.
     */
  _runUIUpdate (guildId) {
    const state = this.uiStates.get(guildId)
    if (!state) return

    state.updateTimer = setTimeout(async () => {
      // Re-fetch state because it might have been cleared or replaced during the timeout
      const currentState = this.uiStates.get(guildId)
      if (!currentState || currentState.updateTimer !== state.updateTimer) return

      const queue = this.getQueue(guildId)
      if (!queue) {
        this.stopUIUpdate(guildId)
        return
      }

      if (queue.currentTrack) {
        // Instant Autoplay preload logic...
        if (queue.autoplay && queue.queue.length === 0 && !queue.isAutoplayFetching) {
          queue.isAutoplayFetching = true
          if (queue.onAutoplayTrigger) {
            queue.onAutoplayTrigger(queue.currentTrack, queue.history).finally(() => {
              queue.isAutoplayFetching = false
            })
          }
        }

        try {
          const track = queue.currentTrack
          const pos = queue.getPositionSeconds()
          const upcoming = [...queue.queue]
          const stats = { volume: queue.volume, bitrate: queue.bitrate }

          const displayState = musicUI.buildFullDisplayState(
            track,
            upcoming,
            pos,
            queue.isPaused(),
            queue.autoplay,
            stats,
            currentState.showLyrics ? currentState.lyrics : null
          )
          await currentState.stageMessage.edit(displayState).catch(err => {
            if (err.code === 10008) {
              logger.warn(`UI message deleted in ${guildId}, regenerating...`)
              this.stopUIUpdate(guildId, false)
              const channel = currentState.textChannel
              if (queue.currentTrack && channel) {
                this._handleTrackStart(guildId, queue.currentTrack, channel)
              }
            } else {
              logger.warn(`UI update failed for guild ${guildId}: ${err.message}`)
            }
          })
        } catch (err) {
          logger.error(`UI update fatal error for guild ${guildId}: ${err.message}`)
        }
      }

      // Schedule next tick only if the state is still the one we started with
      const finalCheck = this.uiStates.get(guildId)
      if (finalCheck && finalCheck.updateTimer === state.updateTimer) {
        this._runUIUpdate(guildId)
      }
    }, 5000)
  }

  /**
     * Internal: handles when a new track starts (automatic UI advancement).
     */
  async _handleTrackStart (guildId, track, forcedChannel = null) {
    const existingState = this.uiStates.get(guildId)
    let textChannel = forcedChannel || existingState?.textChannel

    // --- FRESH UI PROTECTION & RESERVATION ---
    // If we already have a UI message that was created in the last 10 seconds,
    // OR if the state is explicitly 'reserved' (meaning a command is handling the initial UI),
    // don't send a new message.
    if (existingState && (existingState.reserved || (existingState.stageMessage && Date.now() - existingState.createdAt < 10000))) {
      logger.info(`Reusing fresh/reserved UI for guild ${guildId} to avoid double-message.`)
      // If it's just reserved (no message yet), we stop here; the command will provide the message soon.
      if (!existingState.stageMessage) return

      // Still update the track info in the existing message if it exists
      const isSameTrack = existingState.trackUrl && track?.url && existingState.trackUrl === track.url
      if (!isSameTrack) {
        existingState.lyrics = null
        existingState.showLyrics = false
        existingState.trackUrl = track?.url || null
        this._prefetchLyrics(guildId, track)
      }
      const queue = this.getQueue(guildId)
      const displayState = musicUI.buildFullDisplayState(
        track,
        [...queue.queue],
        0,
        queue.isPaused(),
        queue.autoplay,
        { volume: queue.volume, bitrate: queue.bitrate },
        existingState.showLyrics ? existingState.lyrics : null
      )
      await existingState.stageMessage.edit(displayState).catch(() => {})
      return
    }

    // --- DEEP RESOLUTION FALLBACK ---
    if (typeof textChannel?.send !== 'function') {
      const queue = this.getQueue(guildId)
      if (queue?.client && textChannel?.id) {
        logger.debug(`Heuristic: Re-fetching channel ${textChannel.id} for guild ${guildId}`)
        textChannel = queue.client.channels.cache.get(textChannel.id) || await queue.client.channels.fetch(textChannel.id).catch(() => null)
      }
    }

    if (!textChannel || typeof textChannel.send !== 'function') {
      logger.warn(`Failed to advance UI for guild ${guildId}: No valid text channel found.`)
      return
    }

    try {
      const queue = this.getQueue(guildId)
      const displayState = musicUI.buildFullDisplayState(
        track,
        [...queue.queue],
        0,
        queue.isPaused(),
        queue.autoplay,
        { volume: queue.volume, bitrate: queue.bitrate }
      )

      // 1. Send the new message FIRST to ensure continuity
      const stageMessage = await textChannel.send(displayState)

      // 2. ONLY THEN delete the old message and stop its ticker
      await this.stopUIUpdate(guildId, true)

      // 3. Start the loop for the new message
      this.startUIUpdate(guildId, stageMessage, textChannel)
    } catch (err) {
      logger.error(`Failed to advance UI for guild ${guildId}: ${err.message}`)
    }
  }

  /**
     * Stop the UI update loop and optionally delete the message.
     */
  async stopUIUpdate (guildId, deleteMessage = true) {
    const state = this.uiStates.get(guildId)
    if (state) {
      if (state.updateTimer) {
        clearTimeout(state.updateTimer)
        state.updateTimer = null
      }
      if (state.deleteTimer) {
        clearTimeout(state.deleteTimer)
        state.deleteTimer = null
      }
      if (deleteMessage) {
        try {
          if (state.stageMessage) await state.stageMessage.delete().catch(() => {})
          if (state.dashboardMessage) await state.dashboardMessage.delete().catch(() => {})
        } catch (err) {
          // Ignore deletion errors
        }
      }
      this.uiStates.delete(guildId)
    }
  }

  /**
     * Called when the queue empties naturally (last track finishes).
     * Stops the live-update ticker but keeps the message visible for 5 minutes
     * so users can still see what was playing before it disappears.
     * Any call to stop() or a new track starting will cancel this timer early.
     */
  _scheduleIdleDelete (guildId) {
    const IDLE_DELETE_MS = 5 * 60 * 1000 // 5 minutes
    const state = this.uiStates.get(guildId)
    if (!state) return

    // currentTrack is kept alive (see GuildQueue Idle handler), so the ticker
    // keeps running and the UI stays fully interactive. We just arm the cleanup.
    // Guard against a double-timer if Restart is hit and the song finishes again.
    if (state.deleteTimer) clearTimeout(state.deleteTimer)

    logger.info(`Queue ended for guild ${guildId}. Music message will be deleted in 5 minutes.`)
    state.deleteTimer = setTimeout(async () => {
      // Only act if this state is still the active one
      if (this.uiStates.get(guildId) === state) {
        logger.info(`Idle timer expired for guild ${guildId}. Cleaning up UI and disconnecting voice.`)
        this.stop(guildId)
      }
    }, IDLE_DELETE_MS)
  }

  /**
     * Cancel a pending idle-delete for a guild (e.g. when a song is restarted
     * after the queue emptied). The live ticker never stopped (currentTrack stays
     * alive), so all we need to do is disarm the timer.
     */
  _cancelIdleDelete (guildId) {
    const state = this.uiStates.get(guildId)
    if (!state || !state.deleteTimer) return // Nothing pending, no-op

    clearTimeout(state.deleteTimer)
    state.deleteTimer = null
    logger.info(`Idle-delete cancelled for guild ${guildId} (song restarted).`)
  }

  /**
     * Stop playback, clear the queue, and disconnect from voice.
     * Removes the queue from the manager entirely.
     */
  stop (guildId) {
    this.stopUIUpdate(guildId) // Cleanup UI first
    const queue = this.getQueue(guildId)
    if (queue) {
      queue.stop()
      this.queues.delete(guildId) // Clear from map
    }
  }

  /**
     * Clear all queues and UI states. Useful for testing and emergency resets.
     */
  clearAll () {
    const guildIds = Array.from(this.uiStates.keys())
    for (const guildId of guildIds) {
      this.stopUIUpdate(guildId, false)
    }
    for (const queue of this.queues.values()) {
      queue.stop()
    }
    this.uiStates.clear()
    this.queues.clear()
  }

  /**
     * Internal: fetch a recommendation and play it (Autoplay loop).
     */
  async triggerAutoplay (guildId, lastTrack, sessionHistory) {
    const youtube = require('./YouTubeMetadata')
    const queue = this.getQueue(guildId)
    if (!queue) return

    try {
      // Check if we have pre-fetched recommendations in the buffer
      let recommendation = null

      // Cleanup buffer of anything already played manually in the interim
      queue.autoplayBuffer = queue.autoplayBuffer.filter(r => {
        const vidId = youtube.extractVideoId(r.url)
        return vidId && !sessionHistory.has(vidId)
      })

      if (queue.autoplayBuffer.length > 0) {
        recommendation = queue.autoplayBuffer.shift()
        logger.info(`Autoplay: Using buffered recommendation for ${guildId} (${queue.autoplayBuffer.length} remaining) -> ${recommendation.title}`)
      } else {
        // Buffer is empty, perform the expensive AI batch query
        const historyContext = queue.getRecentHistory()
        const candidates = await youtube.getRecommendation(historyContext, sessionHistory)

        if (candidates && candidates.length > 0) {
          recommendation = candidates.shift() // Take the first one now
          queue.autoplayBuffer = candidates // Store the rest for later
          logger.info(`Autoplay: Batch query found ${candidates.length + 1} tracks. Playing: ${recommendation.title}`)
        }
      }

      if (recommendation) {
        queue.add(recommendation, 'Skynet Autoplay')
      } else {
        logger.warn(`Autoplay: No valid recommendations found for guild ${guildId}`)
      }
    } catch (err) {
      logger.error(`Autoplay failed for guild ${guildId}: ${err.message}`)
    }
  }
}

// Singleton
module.exports = new MusicManager()
