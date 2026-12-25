const crypto = require('crypto')
const { isTrustedHomeLan } = require('./lanTrust')

/**
 * Registers OAuth (Discord / Twitch) and passwordless Discord DM One-Tap Login routes.
 */
function registerAuthRoutes (server, { authManager, coreOrBot, bot, logger }) {
  // Auth: List configured OAuth providers
  server.get(['/api/chat/auth/providers', '/api/auth/providers'], (req, res) => {
    const providers = authManager.listConfiguredProviders()
    res.status(200).json({ success: true, providers })
  })

  // Auth: Current Session State
  server.get(['/api/chat/auth/me', '/api/auth/me'], (req, res) => {
    const session = authManager.resolveSession(req)
    const isHomeLan = isTrustedHomeLan(req)
    if (session) {
      res.status(200).json({
        authenticated: true,
        isHomeLan,
        homeAccess: Boolean(session.isOwner || isHomeLan),
        user: {
          id: session.userId,
          profileId: session.profileId,
          username: session.username,
          displayName: session.displayName,
          avatar: session.avatar,
          isOwner: session.isOwner
        }
      })
    } else {
      res.status(200).json({
        authenticated: false,
        isHomeLan,
        homeAccess: isHomeLan,
        user: null
      })
    }
  })

  // Auth: Logout
  server.post(['/api/chat/auth/logout', '/api/auth/logout'], (req, res) => {
    res.setHeader('Set-Cookie', 'skynet_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0')
    res.status(200).json({ success: true, message: 'Logged out successfully.' })
  })

  // Auth: Initiate OAuth Login
  server.get(['/api/chat/auth/:provider/login', '/api/auth/:provider/login'], (req, res) => {
    const providerName = req.params.provider
    const provider = authManager.getProvider(providerName)

    if (!provider || !provider.isConfigured()) {
      return res.status(400).send(`OAuth provider "${providerName}" is not configured or enabled.`)
    }

    const host = req.get('host') || 'localhost:3000'
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http'
    const redirectUri = `${proto}://${host}/api/chat/auth/${providerName}/callback`

    const state = Math.random().toString(36).substring(2) + Date.now().toString(36)
    const authUrl = provider.getAuthorizationUrl(state, redirectUri)
    res.redirect(authUrl)
  })

  // Auth: OAuth Callback
  server.get(['/api/chat/auth/:provider/callback', '/api/auth/:provider/callback'], async (req, res) => {
    const providerName = req.params.provider
    const { code } = req.query

    if (!code) {
      return res.status(400).send('Missing authorization code from OAuth provider.')
    }

    const provider = authManager.getProvider(providerName)
    if (!provider) {
      return res.status(400).send(`Unknown OAuth provider "${providerName}".`)
    }

    try {
      const host = req.get('host') || 'localhost:3000'
      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http'
      const redirectUri = `${proto}://${host}/api/chat/auth/${providerName}/callback`

      const profile = await provider.handleCallback(code, redirectUri)
      const user = authManager.upsertUser(profile)
      const token = authManager.createSessionToken(user)

      res.setHeader('Set-Cookie', `skynet_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`)
      res.redirect('/')
    } catch (err) {
      logger.error(`OAuth Callback Error for "${providerName}": ${err.message}`)
      res.status(500).send(`Authentication failed: ${err.message}`)
    }
  })

  // Discord DM One-Tap Login (User-Agnostic Passwordless Approval via Discord Bot DM)
  const pendingDmLogins = new Map()
  const dmLoginRateByKey = new Map()

  const isRateLimited = (key, maxCount, windowMs) => {
    const now = Date.now()
    const list = (dmLoginRateByKey.get(key) || []).filter(ts => now - ts <= windowMs)
    if (list.length >= maxCount) {
      dmLoginRateByKey.set(key, list)
      return true
    }
    list.push(now)
    dmLoginRateByKey.set(key, list)
    return false
  }

  const resolveDiscordUserByHandle = async (discordClient, rawHandle) => {
    const clean = String(rawHandle || '').trim().replace(/^@+/, '')
    if (!clean || clean.length < 2 || clean.length > 64) return null
    const lower = clean.toLowerCase()

    if (/^\d{17,20}$/.test(clean)) {
      const byId = await discordClient.users.fetch(clean).catch(() => null)
      if (byId && !byId.bot) return byId
    }

    if (discordClient.users?.cache) {
      const cached = discordClient.users.cache.find(u =>
        !u.bot && (
          u.username?.toLowerCase() === lower ||
          u.globalName?.toLowerCase() === lower
        )
      )
      if (cached) return cached
    }

    if (discordClient.guilds?.cache) {
      for (const guild of discordClient.guilds.cache.values()) {
        try {
          const members = await guild.members.fetch({ query: clean, limit: 10 })
          const match = members.find(m =>
            !m.user?.bot && (
              m.user?.username?.toLowerCase() === lower ||
              m.user?.globalName?.toLowerCase() === lower ||
              m.nickname?.toLowerCase() === lower
            )
          )
          if (match?.user) return match.user
        } catch (_) {}
      }
    }

    return null
  }

  const parseDeviceSummary = (ua = '') => {
    const s = String(ua || '')
    const os = /iPhone/i.test(s)
      ? 'iPhone'
      : /iPad/i.test(s)
        ? 'iPad'
        : /Android/i.test(s)
          ? 'Android'
          : /Macintosh|Mac OS X/i.test(s)
            ? 'macOS'
            : /Windows/i.test(s)
              ? 'Windows'
              : /Linux/i.test(s)
                ? 'Linux'
                : 'Unknown Device'
    const browser = /Edg\//i.test(s)
      ? 'Edge'
      : /Chrome\//i.test(s) && !/Edg\//i.test(s)
        ? 'Chrome'
        : /Firefox\//i.test(s)
          ? 'Firefox'
          : /Safari\//i.test(s) && !/Chrome\//i.test(s)
            ? 'Safari'
            : 'Browser'
    return `${os} · ${browser}`
  }

  server.post('/api/chat/auth/discord-dm/request', async (req, res) => {
    const rawUsername = String(req.body?.username || '').trim()
    if (!rawUsername) {
      return res.status(400).json({ success: false, error: 'Enter your Discord username.' })
    }

    const clientIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown'
    if (isRateLimited(`ip:${clientIp}`, 6, 5 * 60 * 1000)) {
      return res.status(429).json({ success: false, error: 'Too many login requests. Please wait a few minutes.' })
    }

    const discordAdapter = coreOrBot?.getClient?.('discord') || (coreOrBot?.id === 'discord' ? coreOrBot : null)
    const discordClient = discordAdapter?.client || (bot?.users ? bot : null)
    if (!discordClient?.users) {
      return res.status(503).json({ success: false, error: 'Discord bot is not connected.' })
    }

    try {
      const targetUser = await resolveDiscordUserByHandle(discordClient, rawUsername)
      if (!targetUser) {
        return res.status(404).json({ success: false, error: 'Discord user not found in any shared server. Use standard Discord OAuth instead.' })
      }

      if (isRateLimited(`user:${targetUser.id}`, 3, 5 * 60 * 1000)) {
        return res.status(429).json({ success: false, error: 'Too many DM login requests for this user. Wait a few minutes.' })
      }

      const dmChannel = targetUser.dmChannel || await targetUser.createDM()
      const now = Date.now()
      const challengeId = crypto.randomBytes(24).toString('hex')
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
      let code = ''
      for (let i = 0; i < 4; i++) {
        code += alphabet[crypto.randomInt(alphabet.length)]
      }
      const deviceInfo = parseDeviceSummary(req.headers['user-agent'])
      const expiresAt = now + 120000

      const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } = require('discord.js')
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`dm_login_approve:${challengeId}`)
          .setLabel(`Approve (${code})`)
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`dm_login_deny:${challengeId}`)
          .setLabel('Deny')
          .setStyle(ButtonStyle.Danger)
      )

      const dmMessage = await dmChannel.send({
        content: `🔐 **Skynet Web Login Request**\nDevice: **${deviceInfo}**\nCode: **\`${code}\`**\n\nTap **Approve** if this is you (expires in 2 min).`,
        components: [row]
      })

      const entry = {
        code,
        status: 'pending',
        deviceInfo,
        expiresAt,
        targetUser: {
          id: targetUser.id,
          username: targetUser.username,
          displayName: targetUser.globalName || targetUser.username,
          avatar: targetUser.displayAvatarURL ? targetUser.displayAvatarURL({ extension: 'png', size: 128 }) : null
        }
      }
      pendingDmLogins.set(challengeId, entry)

      const collector = dmMessage.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: 120000
      })

      collector.on('collect', async (btnInteraction) => {
        if (btnInteraction.user?.id !== targetUser.id) {
          await btnInteraction.reply({ content: 'Unauthorized.', ephemeral: true }).catch(() => {})
          return
        }
        const approved = btnInteraction.customId === `dm_login_approve:${challengeId}`
        entry.status = approved ? 'approved' : 'denied'
        await btnInteraction.update({
          content: approved
            ? `✅ **Skynet Web Login Approved** (${deviceInfo} · Code \`${code}\`)`
            : `❌ **Skynet Web Login Denied** (${deviceInfo} · Code \`${code}\`)`,
          components: []
        }).catch(() => {})
        collector.stop('resolved')
      })

      collector.on('end', async (_collected, reason) => {
        if (reason !== 'resolved' && entry.status === 'pending') {
          entry.status = 'expired'
          await dmMessage.edit({
            content: `⌛ **Skynet Web Login Expired** (${deviceInfo} · Code \`${code}\`)`,
            components: []
          }).catch(() => {})
        }
        setTimeout(() => pendingDmLogins.delete(challengeId), 60000).unref?.()
      })

      return res.status(200).json({ success: true, challengeId, code, expiresInSeconds: 120 })
    } catch (err) {
      logger.error(`Server: Discord DM login request failed: ${err.message}`)
      return res.status(500).json({ success: false, error: 'Could not send Discord DM. Ensure DMs from server members are enabled, or use standard Discord OAuth.' })
    }
  })

  server.get('/api/chat/auth/discord-dm/status/:challengeId', (req, res) => {
    const entry = pendingDmLogins.get(String(req.params.challengeId || ''))
    if (!entry) return res.status(200).json({ status: 'expired' })
    if (entry.status === 'pending' && Date.now() > entry.expiresAt) {
      entry.status = 'expired'
    }
    return res.status(200).json({ status: entry.status })
  })

  server.post('/api/chat/auth/discord-dm/complete', (req, res) => {
    const challengeId = String(req.body?.challengeId || '')
    const entry = pendingDmLogins.get(challengeId)
    if (!entry || entry.status !== 'approved' || Date.now() > entry.expiresAt) {
      return res.status(401).json({ success: false, error: 'Login challenge is not approved or has expired.' })
    }
    pendingDmLogins.delete(challengeId)

    const user = authManager.upsertUser({
      id: entry.targetUser.id,
      provider: 'discord',
      username: entry.targetUser.username,
      displayName: entry.targetUser.displayName,
      avatar: entry.targetUser.avatar
    })
    const token = authManager.createSessionToken(user)
    res.setHeader('Set-Cookie', `skynet_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`)
    return res.status(200).json({
      success: true,
      user: {
        id: user.id,
        profileId: user.profileId,
        username: user.username,
        displayName: user.displayName,
        avatar: user.avatar,
        isOwner: Boolean(user.isOwner)
      }
    })
  })
}

module.exports = { registerAuthRoutes }
