const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js')
const dgram = require('dgram')
const { execFile } = require('child_process')
const fs = require('fs')
const path = require('path')
const logger = require('../logger')

const SSH_KEY = process.env.STEAM_SSH_KEY
const SSH_HOST = process.env.STEAM_SSH_HOST
const STEAMCMD = process.env.STEAM_STEAMCMD_PATH
const { startServerProcess, stopServerProcess, trackServerChannel } = require('../util/gameServerWatchdog')

// Load app configurations
const appConfigPath = path.join(__dirname, '../config/steam_apps.json')
let steamApps = []
try {
  const data = fs.readFileSync(appConfigPath, 'utf8')
  steamApps = JSON.parse(data)
} catch (err) {
  logger.error(`Failed to load steam_apps.json: ${err.message}`)
}

/**
 * Run a command on the remote Windows host via SSH.
 */
function runSSH (command, { timeout = 600000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('ssh', [
      '-i', SSH_KEY,
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=4',
      SSH_HOST,
      command
    ], { timeout }, (error, stdout, stderr) => {
      if (error) {
        const combined = `${stdout}\n${stderr}`
        if (combined.includes('No subscription')) {
          return reject(new Error("Steam Authorization Failed: 'No subscription'."))
        }
        if (combined.includes('Missing configuration')) {
          return reject(new Error('Steam Configuration Error: SteamCMD config is stale.'))
        }
        error.stdout = stdout
        error.stderr = stderr
        return reject(error)
      }
      resolve(stdout.trim())
    })
  })
}

/**
 * Retrieves the current BuildID for a Steam App.
 */
async function getBuildID (app) {
  try {
    const output = await runSSH(
            `${STEAMCMD} +force_install_dir "${app.installDir}" +login anonymous +app_status ${app.appId} +quit`,
            { timeout: 60000 }
    )
    const match = output.match(/BuildID\s+(\d+)/)
    return match ? match[1] : null
  } catch (err) {
    logger.error(`getBuildID for ${app.appId} failed: ${err.message}`)
    return null
  }
}

function formatElapsed (startTime) {
  const seconds = Math.round((Date.now() - startTime) / 1000)
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return m > 0 ? `${m}m ${s}s` : `${s}s`
}

/**
 * Queries the server via Steam A2S_INFO protocol to get full server info.
 */
function getServerInfo (host, port, timeout = (process.env.NODE_ENV === 'test' ? 50 : 5000)) {
  return new Promise((resolve, reject) => {
    const client = dgram.createSocket('udp4')
    const query = Buffer.from([
      0xFF, 0xFF, 0xFF, 0xFF,
      0x54, 0x53, 0x6F, 0x75, 0x72, 0x63, 0x65, 0x20,
      0x45, 0x6E, 0x67, 0x69, 0x6E, 0x65, 0x20, 0x51,
      0x75, 0x65, 0x72, 0x79, 0x00
    ])

    let resolved = false

    const sendQuery = (payload) => {
      client.send(payload, port, host, (err) => {
        if (err && !resolved) {
          resolved = true
          client.close()
          reject(err)
        }
      })
    }

    client.on('message', (msg) => {
      if (resolved) return

      if (msg.length === 9 && msg[4] === 0x41) {
        const challenge = msg.slice(5)
        const challengeQuery = Buffer.concat([query, challenge])
        sendQuery(challengeQuery)
        return
      }

      resolved = true
      client.close()
      try {
        let offset = 6
        const readString = () => {
          const end = msg.indexOf(0, offset)
          if (end === -1) return ''
          const str = msg.toString('utf8', offset, end)
          offset = end + 1
          return str
        }

        const info = {
          name: readString(),
          map: readString(),
          folder: readString(),
          game: readString()
        }

        offset += 2 // ID
        info.players = msg.readUInt8(offset)
        offset += 1
        info.maxPlayers = msg.readUInt8(offset)
        offset += 1
        info.bots = msg.readUInt8(offset)
        offset += 1
        info.serverType = String.fromCharCode(msg.readUInt8(offset))
        offset += 1
        info.environment = String.fromCharCode(msg.readUInt8(offset))
        offset += 1
        info.visibility = msg.readUInt8(offset)
        offset += 1
        info.vac = msg.readUInt8(offset)
        offset += 1
        info.version = readString()

        resolve(info)
      } catch (err) {
        reject(err)
      }
    })

    client.on('error', (err) => {
      if (!resolved) {
        resolved = true
        client.close()
        reject(err)
      }
    })

    sendQuery(query)

    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true
        client.close()
        resolve(null)
      }
    }, timeout)
    if (timer.unref) timer.unref()
  })
}

function getUpdateEmbed (app, stages, error = null, finalResult = null) {
  const embed = new EmbedBuilder()
    .setTitle(`🔄 Updating ${app.name}`)
    .setColor(error ? 0xFF0000 : (finalResult ? 0x00FF00 : 0x0099FF))
    .setTimestamp()

  let description = ''
  stages.forEach((s, i) => {
    let icon = '⚪'
    if (s.status === 'running') icon = '🔵'
    if (s.status === 'done') icon = '✅'
    if (s.status === 'failed') icon = '❌'

    description += `${icon} **Stage ${i}**: ${s.name}\n`
  })

  if (error) {
    description += `\n❌ **Error**: ${error}`
  } else if (finalResult) {
    description += `\n\n${finalResult}`
  } else {
    description += '\n*Please wait, Skynet is managing the process...*'
  }

  embed.setDescription(description)
  return embed
}

function parseStartupActivity (logOutput) {
  if (!logOutput) return 'Initializing server environment...'
  if (logOutput.includes('IsoRegionWorker') || logOutput.includes('DataChunk')) {
    return '🔨 Building World / IsoRegion Index'
  }
  if (logOutput.includes('LOADING ASSETS')) {
    return '📦 Loading Game Assets'
  }
  if (logOutput.includes('Waiting for response from Steam servers')) {
    return '🌐 Connecting to Steam Services'
  }
  if (logOutput.includes('Enter new administrator password')) {
    return '🔑 Waiting for Admin Password Input'
  }
  if (logOutput.includes('SERVER STARTED') || logOutput.includes('Server started')) {
    return '✅ Server Started'
  }

  const lines = logOutput.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('at ') && !l.startsWith('Stack trace'))
  const lastLine = lines[lines.length - 1] || 'Initializing server environment...'
  return lastLine.length > 80 ? lastLine.substring(0, 77) + '...' : lastLine
}

async function fetchStatusPayload (app) {
  const hostIp = SSH_HOST.split('@')[1]
  const info = app.queryPort ? await getServerInfo(hostIp, app.queryPort) : null

  // Get resource usage via SSH
  let resources = 'Unknown'
  try {
    const resOutput = await runSSH('tasklist /FO CSV')
    if (resOutput) {
      const lines = resOutput.split('\n')
      const matchLine = lines.find(l => l.toLowerCase().includes(app.processName.toLowerCase()))
      if (matchLine) {
        const parts = matchLine.split('","')
        if (parts.length >= 5) {
          resources = parts[4].replace('"', '').trim()
        } else {
          resources = 'Running'
        }
      } else {
        resources = 'Offline'
      }
    } else {
      resources = 'Offline'
    }
  } catch (resErr) {
    logger.warn(`Failed to get resource usage for ${app.name}: ${resErr.message}`)
  }

  let activity = null
  if (!info && resources !== 'Offline' && app.logCommand) {
    try {
      const logOutput = await runSSH(app.logCommand)
      activity = parseStartupActivity(logOutput)
    } catch (logErr) {
      logger.warn(`Failed to fetch log activity for ${app.name}: ${logErr.message}`)
    }
  }

  let displayVersion = info ? info.version : null
  if (info && app.versionCommand && (displayVersion === '1.0.0.0' || !displayVersion)) {
    try {
      const customVer = await runSSH(app.versionCommand)
      const verMatch = customVer.match(/version=([\d.]+)/)
      if (verMatch) displayVersion = verMatch[1]
    } catch (verErr) {
      logger.warn(`Failed to run custom version command for ${app.name}: ${verErr.message}`)
    }
  }

  const embed = new EmbedBuilder()
    .setTitle(`${app.name} Server Status`)
    .setColor(info ? 0x00FF00 : (resources !== 'Offline' ? 0xFFA500 : 0xFF0000))
    .setTimestamp()

  if (info) {
    embed.addFields(
      { name: 'Status', value: '🟢 Online', inline: true },
      { name: 'Players', value: `\`${info.players} / ${info.maxPlayers}\``, inline: true },
      { name: 'Map', value: `\`${info.map}\``, inline: true },
      { name: 'Memory', value: `\`${resources}\``, inline: true },
      { name: 'Version', value: `\`${displayVersion}\``, inline: true },
      { name: 'VAC Secure', value: info.vac ? '🛡️ Yes' : '❌ No', inline: true }
    )
    if (info.name) embed.setDescription(`**Server Name**: ${info.name}`)
  } else if (resources !== 'Offline') {
    embed.addFields(
      { name: 'Status', value: '🟡 Starting Up...', inline: true },
      { name: 'Process', value: '⚙️ Running', inline: true },
      { name: 'Memory', value: `\`${resources}\``, inline: true }
    )
    if (activity) {
      embed.addFields({ name: 'Current Step', value: `\`${activity}\``, inline: false })
    }
    embed.setDescription('**Server is initializing** — game ports will open once startup completes.')
  } else {
    embed.addFields(
      { name: 'Status', value: '🔴 Offline', inline: true },
      { name: 'Process', value: '❌ Not Running', inline: true }
    )
  }

  const displayHost = app.host || app.publicIp
  if (displayHost || app.password || app.instructions) {
    const joinLines = []
    if (displayHost) {
      const portPart = app.gamePort ? `:${app.gamePort}` : (app.queryPort ? `:${app.queryPort}` : '')
      joinLines.push(`• **Direct Connect:** \`${displayHost}${portPart}\``)
    }
    if (app.queryPort && app.gamePort && app.queryPort !== app.gamePort) {
      joinLines.push(`• **Steam Query Port:** \`${app.queryPort}\``)
    }
    if (app.password) {
      joinLines.push(`• **Password:** ||\`${app.password}\`||`)
    }
    if (app.instructions) {
      joinLines.push(`• **How to Connect:**\n${app.instructions}`)
    }

    if (joinLines.length > 0) {
      embed.addFields({ name: '🎮 How to Join', value: joinLines.join('\n'), inline: false })
    }
  }

  const buttons = [
    new ButtonBuilder()
      .setCustomId(`server_refresh_${app.key}`)
      .setLabel('Refresh Status')
      .setStyle(ButtonStyle.Primary)
      .setEmoji('🔄')
  ]

  if (!info && resources === 'Offline') {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`server_start_${app.key}`)
        .setLabel('Start Server')
        .setStyle(ButtonStyle.Success)
        .setEmoji('▶️')
    )
  } else {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`server_stop_${app.key}`)
        .setLabel('Stop Server')
        .setStyle(ButtonStyle.Secondary)
        .setEmoji('⏹️')
        .setDisabled(!!(info && info.players > 0))
    )
  }

  buttons.push(
    new ButtonBuilder()
      .setCustomId(`server_update_${app.key}`)
      .setLabel('Update Server')
      .setStyle(ButtonStyle.Danger)
      .setEmoji('📥')
      .setDisabled(!!(info && info.players > 0))
  )

  const row = new ActionRowBuilder().addComponents(buttons)

  return { embeds: [embed], components: [row] }
}

async function runUpdateProcess (interaction, app, force, isAdmin, startTime) {
  const hostIp = SSH_HOST.split('@')[1]
  const stages = [
    { name: 'Check for online players', status: 'pending' },
    { name: 'Snapshot current build', status: 'pending' },
    { name: 'Stop server if running', status: 'pending' },
    { name: 'Update via SteamCMD', status: 'pending' },
    { name: 'Start the server', status: 'pending' },
    { name: 'Verify new build', status: 'pending' }
  ]

  const refresh = async () => {
    await interaction.editReply({ embeds: [getUpdateEmbed(app, stages)], components: [] })
  }

  try {
    // Stage 0: Check for online players
    stages[0].status = 'running'
    await refresh()

    if (app.queryPort) {
      const info = await getServerInfo(hostIp, app.queryPort)
      const playerCount = info ? info.players : 0

      if (playerCount > 0 && !force) {
        stages[0].status = 'failed'
        const abortMsg = `⚠️ **Abort**: There are currently **${playerCount}** player(s) online.\n` +
                                (isAdmin ? 'Use `force: true` to override.' : 'Empty server required for non-admins.')
        return interaction.editReply({ embeds: [getUpdateEmbed(app, stages, abortMsg)] })
      }
    }
    stages[0].status = 'done'

    // Stage 1: Snapshot current build
    stages[1].status = 'running'
    await refresh()
    const oldBuild = await getBuildID(app)
    stages[1].status = 'done'

    // Stage 2: Stop server if running
    stages[2].status = 'running'
    await refresh()
    const taskList = await runSSH('tasklist /FO CSV')
    const isRunning = taskList.includes(app.processName)

    if (isRunning) {
      await runSSH(`taskkill /F /IM ${app.processName} /T`)
      await new Promise(resolve => setTimeout(resolve, 5000))
    }
    stages[2].status = 'done'

    // Stage 3: Update via SteamCMD
    stages[3].status = 'running'
    await refresh()
    let updateOutput
    try {
      updateOutput = await runSSH(
                `${STEAMCMD} +force_install_dir "${app.installDir}" +login anonymous +app_update ${app.appId} validate +quit`
      )
    } catch (steamErr) {
      if (steamErr.stdout && steamErr.stdout.includes(`Success! App '${app.appId}' fully installed.`)) {
        updateOutput = steamErr.stdout
      } else {
        throw steamErr
      }
    }

    if (!updateOutput.includes(`Success! App '${app.appId}'`)) {
      throw new Error('SteamCMD did not report success.')
    }
    stages[3].status = 'done'

    // Stage 4: Start the server
    stages[4].status = 'running'
    await refresh()
    const exeParts = app.executable.split(' ')
    const exePath = `${app.installDir}\\${exeParts[0]}`
    const cmdArgs = exeParts.slice(1).join(' ')
    const fullCmd = cmdArgs ? `\\"${exePath}\\" ${cmdArgs}` : `\\"${exePath}\\"`
    try {
      await runSSH(`powershell -Command "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${fullCmd}'; CurrentDirectory='${app.installDir}'}"`)
    } catch {
      await runSSH(`wmic process call create "${app.installDir}\\${app.executable}", "${app.installDir}"`)
    }
    trackServerChannel(app.key, interaction.channelId, interaction.guildId)
    stages[4].status = 'done'

    // Stage 5: Verify new build
    stages[5].status = 'running'
    await refresh()
    const newBuild = await getBuildID(app)
    stages[5].status = 'done'

    const elapsed = formatElapsed(startTime)
    let finalMsg
    if (oldBuild && newBuild && oldBuild === newBuild) {
      finalMsg = `✅ **Server is already up to date!** (Build: \`${newBuild}\`)\nElapsed: ${elapsed}`
    } else {
      finalMsg = `✅ **Update successful!**\nBuild: \`${oldBuild || '?'}\` ➡️ \`${newBuild || '?'}\`\nElapsed: ${elapsed}`
    }

    await interaction.editReply({ embeds: [getUpdateEmbed(app, stages, null, finalMsg)], components: [] })

    // Auto-transition back to status after 30 seconds
    const timer = setTimeout(async () => {
      try {
        const updatedPayload = await fetchStatusPayload(app)
        await interaction.editReply(updatedPayload)
      } catch (transitionErr) {
        logger.warn(`Auto-transition back to status failed for ${app.name}: ${transitionErr.message}`)
      }
    }, 30000)
    if (timer.unref) timer.unref()
  } catch (err) {
    logger.error(`${app.name} update error: ${err.message}`)
    const current = stages.find(s => s.status === 'running')
    if (current) current.status = 'failed'
    return interaction.editReply({ embeds: [getUpdateEmbed(app, stages, err.message)], components: [] })
  }
}

module.exports = {
  // Exported for testing
  _getServerInfo: getServerInfo,
  _getBuildID: getBuildID,
  _formatElapsed: formatElapsed,
  _steamApps: steamApps,

  data: new SlashCommandBuilder()
    .setName('server')
    .setDescription('Manage dedicated game servers')
    .setDMPermission(false)
    .addSubcommand(sub =>
      sub.setName('status')
        .setDescription('Check detailed status and performance of a server')
        .addStringOption(opt =>
          opt.setName('name')
            .setDescription('The server to check')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand(sub =>
      sub.setName('start')
        .setDescription('Start a dedicated game server')
        .addStringOption(opt =>
          opt.setName('name')
            .setDescription('The server to start')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand(sub =>
      sub.setName('stop')
        .setDescription('Stop a dedicated game server')
        .addStringOption(opt =>
          opt.setName('name')
            .setDescription('The server to stop')
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addBooleanOption(opt =>
          opt.setName('force')
            .setDescription('Force stop even if players are online')
            .setRequired(false)
        )
    )
    .addSubcommand(sub =>
      sub.setName('update')
        .setDescription('Update and restart a server')
        .addStringOption(opt =>
          opt.setName('name')
            .setDescription('The server to update')
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addBooleanOption(opt =>
          opt.setName('force')
            .setDescription('Force restart even if players are online')
            .setRequired(false)
        )
    ),

  async autocomplete (interaction) {
    const focusedValue = interaction.options.getFocused().toLowerCase()

    // Filter by guild restriction first, then by user input
    const filtered = steamApps.filter(app => {
      const matchesGuild = !app.guildId || interaction.guildId === app.guildId
      const matchesInput = app.name.toLowerCase().includes(focusedValue) ||
                                 app.key.toLowerCase().includes(focusedValue)
      return matchesGuild && matchesInput
    })

    await interaction.respond(
      filtered.map(app => ({ name: app.name, value: app.key })).slice(0, 25)
    )
  },

  async handleButton (interaction) {
    const isAdmin = interaction.member?.permissions?.has(PermissionFlagsBits.Administrator)

    if (interaction.customId.startsWith('server_refresh_')) {
      const key = interaction.customId.replace('server_refresh_', '')
      const app = steamApps.find(a => a.key === key)
      if (!app) return interaction.reply({ content: 'Server not found.', ephemeral: true })

      // 1. Immediately disable buttons and show loading state
      const firstEmbed = interaction.message.embeds[0]
      const currentEmbed = firstEmbed ? EmbedBuilder.from(firstEmbed) : new EmbedBuilder().setTitle('Server Status').setColor('#3498db')
      currentEmbed.setFooter({ text: 'Refreshing status... please wait.' })

      const disabledButtons = (interaction.message.components[0]?.components || []).map(btn =>
        ButtonBuilder.from(btn).setDisabled(true)
      )
      const disabledRow = new ActionRowBuilder().addComponents(disabledButtons)

      await interaction.update({ embeds: [currentEmbed], components: [disabledRow] })

      try {
        const payload = await fetchStatusPayload(app)
        await interaction.editReply(payload)
      } catch (err) {
        logger.error(`Refresh error: ${err.message}`)
        const errorEmbed = EmbedBuilder.from(currentEmbed).setFooter({ text: `Failed to refresh: ${err.message}` })
        await interaction.editReply({ embeds: [errorEmbed], components: interaction.message.components })
      }
    }

    if (interaction.customId.startsWith('server_start_')) {
      const key = interaction.customId.replace('server_start_', '')
      const app = steamApps.find(a => a.key === key)
      if (!app) return interaction.reply({ content: 'Server not found.', ephemeral: true })

      const firstEmbed = interaction.message.embeds[0]
      const currentEmbed = firstEmbed ? EmbedBuilder.from(firstEmbed) : new EmbedBuilder().setTitle('Server Status').setColor('#3498db')
      currentEmbed.setFooter({ text: 'Starting server... please wait.' })

      const disabledButtons = (interaction.message.components[0]?.components || []).map(btn =>
        ButtonBuilder.from(btn).setDisabled(true)
      )
      const disabledRow = new ActionRowBuilder().addComponents(disabledButtons)

      await interaction.update({ embeds: [currentEmbed], components: [disabledRow] })

      try {
        await startServerProcess(app, {
          channelId: interaction.channelId,
          guildId: interaction.guildId
        })
        const payload = await fetchStatusPayload(app)
        await interaction.editReply(payload)
      } catch (err) {
        logger.error(`Start button error: ${err.message}`)
        const errorEmbed = EmbedBuilder.from(currentEmbed).setFooter({ text: `Failed to start: ${err.message}` })
        await interaction.editReply({ embeds: [errorEmbed], components: interaction.message.components })
      }
    }

    if (interaction.customId.startsWith('server_stop_')) {
      const key = interaction.customId.replace('server_stop_', '')
      const app = steamApps.find(a => a.key === key)
      if (!app) return interaction.reply({ content: 'Server not found.', ephemeral: true })

      const stopResult = await stopServerProcess(app, { force: isAdmin })
      if (!stopResult.success && stopResult.reason === 'players_online') {
        return interaction.reply({
          content: `⚠️ Cannot stop: There are currently **${stopResult.playerCount}** player(s) online. Only administrators can force stop.`,
          ephemeral: true
        })
      }

      const firstEmbed = interaction.message.embeds[0]
      const currentEmbed = firstEmbed ? EmbedBuilder.from(firstEmbed) : new EmbedBuilder().setTitle('Server Status').setColor('#3498db')
      currentEmbed.setFooter({ text: 'Stopping server... please wait.' })

      const disabledButtons = (interaction.message.components[0]?.components || []).map(btn =>
        ButtonBuilder.from(btn).setDisabled(true)
      )
      const disabledRow = new ActionRowBuilder().addComponents(disabledButtons)

      await interaction.update({ embeds: [currentEmbed], components: [disabledRow] })

      try {
        const payload = await fetchStatusPayload(app)
        await interaction.editReply(payload)
      } catch (err) {
        logger.error(`Stop button error: ${err.message}`)
        const errorEmbed = EmbedBuilder.from(currentEmbed).setFooter({ text: `Failed to stop: ${err.message}` })
        await interaction.editReply({ embeds: [errorEmbed], components: interaction.message.components })
      }
    }

    if (interaction.customId.startsWith('server_update_')) {
      const key = interaction.customId.replace('server_update_', '')
      const app = steamApps.find(a => a.key === key)
      if (!app) return interaction.reply({ content: 'Server not found.', ephemeral: true })

      await interaction.deferUpdate()
      await runUpdateProcess(interaction, app, false, isAdmin, Date.now())
    }
  },

  async execute (interaction) {
    await interaction.deferReply()
    const startTime = Date.now()
    const sub = interaction.options.getSubcommand()
    const name = interaction.options.getString('name')
    const app = steamApps.find(a => a.key === name)

    if (!app) {
      return interaction.editReply(`❌ Error: Application definition for \`${name}\` not found.`)
    }

    // Guild restriction
    if (app.guildId && interaction.guildId !== app.guildId) {
      return interaction.editReply(`❌ Error: This server is not authorized to manage the **${app.name}** game server.`)
    }

    // --- SUBCOMMAND: STATUS ---
    if (sub === 'status') {
      try {
        trackServerChannel(app.key, interaction.channelId, interaction.guildId)
        const payload = await fetchStatusPayload(app)
        return interaction.editReply(payload)
      } catch (err) {
        logger.error(`Status error: ${err.message}`)
        return interaction.editReply(`❌ Error retrieving status: ${err.message}`)
      }
    }

    // --- SUBCOMMAND: START ---
    if (sub === 'start') {
      try {
        const startResult = await startServerProcess(app, {
          channelId: interaction.channelId,
          guildId: interaction.guildId
        })
        const payload = await fetchStatusPayload(app)
        if (startResult.alreadyRunning) {
          payload.content = `ℹ️ **${app.name}** server is already running.`
        } else {
          payload.content = `▶️ Started **${app.name}** server process. Initializing...`
        }
        return interaction.editReply(payload)
      } catch (err) {
        logger.error(`Start error: ${err.message}`)
        return interaction.editReply(`❌ Error starting server: ${err.message}`)
      }
    }

    // --- SUBCOMMAND: STOP ---
    if (sub === 'stop') {
      const force = interaction.options.getBoolean('force') || false
      const isAdmin = interaction.member?.permissions?.has(PermissionFlagsBits.Administrator)

      if (force && !isAdmin) {
        return interaction.editReply('❌ Error: Only administrators can use the `force` option.')
      }

      try {
        const stopResult = await stopServerProcess(app, { force })
        if (!stopResult.success) {
          if (stopResult.reason === 'players_online') {
            return interaction.editReply(
              `⚠️ **Abort**: There are currently **${stopResult.playerCount}** player(s) online.\n` +
              (isAdmin ? 'Use `force: true` to override.' : 'Empty server required for non-admins.')
            )
          }
          return interaction.editReply(`❌ Error stopping server: ${stopResult.error || 'Unknown error'}`)
        }

        const payload = await fetchStatusPayload(app)
        if (stopResult.alreadyStopped) {
          payload.content = `ℹ️ **${app.name}** server is already stopped.`
        } else {
          payload.content = `⏹️ Stopped **${app.name}** server process.`
        }
        return interaction.editReply(payload)
      } catch (err) {
        logger.error(`Stop error: ${err.message}`)
        return interaction.editReply(`❌ Error stopping server: ${err.message}`)
      }
    }

    // --- SUBCOMMAND: UPDATE ---
    if (sub === 'update') {
      const force = interaction.options.getBoolean('force') || false
      const isAdmin = interaction.member?.permissions?.has(PermissionFlagsBits.Administrator)

      if (force && !isAdmin) {
        return interaction.editReply('❌ Error: Only administrators can use the `force` option.')
      }

      return runUpdateProcess(interaction, app, force, isAdmin, startTime)
    }
  }
}
