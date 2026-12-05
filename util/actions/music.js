const musicManager = require('../MusicManager')
const musicUI = require('../MusicUI')
const youtube = require('../YouTubeMetadata')
const { parseTimestamp, extractTimestampsFromUrl, formatTimestamp } = require('../playVideo')

async function resolveVoiceChannel (guild, params, context) {
  const requested = (params.channel || params.voice_channel || '').toString().trim()
  if (requested) {
    const cleanId = requested.replace(/[<#>]/g, '')
    const byId = guild.channels.cache.get(cleanId)
    if (byId && byId.isVoiceBased?.()) return byId

    const byName = guild.channels.cache.find(
      c => c.isVoiceBased?.() && c.name.toLowerCase() === requested.toLowerCase()
    )
    if (byName) return byName
  }

  const member = context?.member || context?.interaction?.member
  if (member?.voice?.channel) return member.voice.channel

  const userId = context?.userId || context?.user?.id || context?.interaction?.user?.id
  if (userId && guild.members) {
    const cachedMember = guild.members.cache?.get(userId) ||
      await guild.members.fetch?.(userId).catch(() => null)
    if (cachedMember?.voice?.channel) return cachedMember.voice.channel
  }

  if (guild.members?.me?.voice?.channel) return guild.members.me.voice.channel
  return null
}

module.exports = {
  name: 'music',
  description: 'Play, queue, skip, stop, pause, resume, adjust volume, or check the queue in a Discord voice channel using Skynet\'s built-in music player.',
  schema: {
    operation: {
      type: 'string',
      description: 'Operation: "play", "skip", "stop", "pause", "resume", "queue", "volume", or "autoplay" (default: "play").'
    },
    query: {
      type: 'string',
      description: 'YouTube URL, playlist URL, or song/artist search query (required for operation="play").'
    },
    channel: {
      type: 'string',
      description: 'Optional voice channel name or ID (defaults to the requester\'s current voice channel).'
    },
    volume: {
      type: 'number',
      description: 'Volume percentage from 0 to 200 (for operation="volume").'
    },
    start: {
      type: 'string',
      description: 'Optional clip start timestamp for operation="play" (e.g. "1:20", "80", "1m20s").'
    },
    end: {
      type: 'string',
      description: 'Optional clip end timestamp for operation="play" (e.g. "1:55", "115", "1m55s").'
    },
    duration: {
      type: 'string',
      description: 'Optional clip length to play from start or URL timestamp (e.g. "15s", "30", "1:30").'
    }
  },
  execute: async (bot, channel, params = {}, context = {}) => {
    const operation = (params.operation || 'play').toLowerCase().trim()
    const guild = channel?.guild || context?.guild || context?.interaction?.guild

    if (!guild) {
      return { success: false, error: 'Music playback is only available inside a Discord server.' }
    }

    if (operation === 'play') {
      const query = (params.query || params.url || '').toString().trim()
      if (!query) {
        return { success: false, error: 'Parameter "query" (song name or YouTube URL) is required for play.' }
      }

      const voiceChannel = await resolveVoiceChannel(guild, params, context)
      if (!voiceChannel) {
        return {
          success: false,
          error: 'No voice channel found. Ask the user to join a voice channel or specify which voice channel to join.'
        }
      }

      const urlTs = extractTimestampsFromUrl(query)
      const rawStart = params.start ?? params.startSeconds ?? null
      const rawEnd = params.end ?? params.endSeconds ?? null
      const rawDuration = params.duration ?? params.durationSeconds ?? null
      const startSeconds = rawStart !== null && rawStart !== '' ? parseTimestamp(rawStart) : urlTs.startSeconds
      let endSeconds = rawEnd !== null && rawEnd !== '' ? parseTimestamp(rawEnd) : urlTs.endSeconds
      const durationSeconds = rawDuration !== null && rawDuration !== '' ? parseTimestamp(rawDuration) : null

      if (rawStart !== null && rawStart !== '' && startSeconds === null) {
        return { success: false, error: `Invalid start timestamp "${rawStart}". Use formats like "1:20", "80", or "1m20s".` }
      }
      if (rawEnd !== null && rawEnd !== '' && endSeconds === null) {
        return { success: false, error: `Invalid end timestamp "${rawEnd}". Use formats like "1:55", "115", or "1m55s".` }
      }
      if (rawDuration !== null && rawDuration !== '' && (durationSeconds === null || durationSeconds <= 0)) {
        return { success: false, error: `Invalid duration "${rawDuration}". Use formats like "15s", "30", or "1:30".` }
      }
      if (endSeconds === null && durationSeconds !== null) {
        endSeconds = (startSeconds || 0) + durationSeconds
      }
      if (endSeconds !== null && endSeconds <= (startSeconds || 0)) {
        return { success: false, error: `End timestamp (${formatTimestamp(endSeconds)}) must be after start timestamp (${formatTimestamp(startSeconds || 0)}).` }
      }

      let tracks = []
      let playlistTitle = null

      if (youtube.isYouTubeURL(query) && youtube.isPlaylistURL(query)) {
        const playlist = await youtube.expandPlaylist(query)
        tracks = playlist.tracks
        playlistTitle = playlist.title
      } else if (youtube.isYouTubeURL(query)) {
        const track = await youtube.getVideoInfo(query)
        tracks = [track]
      } else {
        const bestTrack = typeof youtube.searchBest === 'function'
          ? await youtube.searchBest(query, 5)
          : (await youtube.search(query, 1))[0]
        if (!bestTrack) {
          return { success: false, error: `No YouTube results found for "${query}".` }
        }
        tracks = [bestTrack]
      }

      const requester = context?.user || context?.interaction?.user || bot?.user || 'Skynet'
      const fakeInteraction = {
        guildId: guild.id,
        guild,
        member: { voice: { channelId: voiceChannel.id } },
        user: requester
      }

      const wasActive = musicManager.uiStates.has(guild.id)
      if (!wasActive) {
        musicManager.uiStates.set(guild.id, { reserved: true, createdAt: Date.now() })
      }

      try {
        if (tracks.length > 1) {
          await musicManager.enqueueBatch(fakeInteraction, tracks, requester)
          bot?.user?.setActivity?.('YouTube.')

          if (!wasActive && channel?.send) {
            const firstTrack = await youtube.getVideoInfo(tracks[0].url).catch(() => tracks[0])
            const upcoming = musicManager.getUpcoming(guild.id)
            const displayState = musicUI.buildFullDisplayState(
              firstTrack, upcoming, 0, false, false, { volume: 0.5, bitrate: 64000 }, null
            )
            const msg = await channel.send(displayState)
            musicManager.startUIUpdate(guild.id, msg, channel)
          }

          return {
            success: true,
            operation: 'play_playlist',
            playlist: playlistTitle || 'Playlist',
            count: tracks.length,
            voiceChannel: voiceChannel.name
          }
        }

        const track = {
          ...tracks[0],
          ...(startSeconds !== null ? { startSeconds } : {}),
          ...(endSeconds !== null ? { endSeconds } : {})
        }
        const queue = await musicManager.enqueue(fakeInteraction, track, requester)
        bot?.user?.setActivity?.('YouTube.')

        const upcoming = musicManager.getUpcoming(guild.id)
        const isQueued = queue.isPlaying() || queue.isPaused()

        if (!wasActive && channel?.send) {
          const enriched = {
            ...(await youtube.getVideoInfo(track.url).catch(() => track)),
            ...(startSeconds !== null ? { startSeconds } : {}),
            ...(endSeconds !== null ? { endSeconds } : {})
          }
          const stats = { volume: queue.volume, bitrate: queue.bitrate }
          const displayState = musicUI.buildFullDisplayState(
            enriched, [...queue.queue], startSeconds || 0, false, queue.autoplay, stats, null
          )
          const msg = await channel.send(displayState)
          musicManager.startUIUpdate(guild.id, msg, channel)
        }

        return {
          success: true,
          operation: isQueued && wasActive ? 'queued' : 'playing',
          title: track.title,
          url: track.url,
          voiceChannel: voiceChannel.name,
          queuePosition: isQueued && wasActive ? upcoming.length : 0,
          ...((startSeconds !== null || endSeconds !== null)
            ? { clip: { startSeconds: startSeconds || 0, endSeconds } }
            : {})
        }
      } catch (err) {
        if (!wasActive) musicManager.uiStates.delete(guild.id)
        return { success: false, error: err.message }
      }
    }

    const queue = musicManager.getQueue(guild.id)
    if (!queue) {
      return { success: false, error: 'Nothing is currently playing in this server.' }
    }

    if (operation === 'skip') {
      const current = queue.currentTrack?.title || 'current track'
      musicManager.skip(guild.id)
      return { success: true, operation: 'skip', skipped: current }
    }

    if (operation === 'stop') {
      musicManager.stop(guild.id)
      bot?.user?.setActivity?.(process.env.ACTIVITY || '')
      return { success: true, operation: 'stop', message: 'Stopped playback and cleared the queue.' }
    }

    if (operation === 'pause') {
      musicManager.pause(guild.id)
      return { success: true, operation: 'pause', message: 'Paused playback.' }
    }

    if (operation === 'resume') {
      musicManager.resume(guild.id)
      return { success: true, operation: 'resume', message: 'Resumed playback.' }
    }

    if (operation === 'volume') {
      const vol = Number(params.volume)
      if (!Number.isFinite(vol) || vol < 0 || vol > 200) {
        return { success: false, error: 'Parameter "volume" must be a number between 0 and 200.' }
      }
      musicManager.setVolume(guild.id, vol / 100)
      return { success: true, operation: 'volume', volume: vol }
    }

    if (operation === 'autoplay') {
      queue.autoplay = !queue.autoplay
      return { success: true, operation: 'autoplay', autoplay: queue.autoplay }
    }

    if (operation === 'queue') {
      return {
        success: true,
        operation: 'queue',
        nowPlaying: queue.currentTrack?.title || null,
        upcoming: musicManager.getUpcoming(guild.id).map(t => t.title)
      }
    }

    return {
      success: false,
      error: `Unknown music operation "${operation}". Supported: play, skip, stop, pause, resume, volume, autoplay, queue.`
    }
  }
}
