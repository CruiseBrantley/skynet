const inFlightChannels = new Set()
const inFlightStatusMessages = new Set()
const inFlightListeners = new Set()

function markChannelInFlight (channelId) {
  if (channelId) {
    inFlightChannels.add(channelId)
    for (const fn of inFlightListeners) {
      try { fn(channelId) } catch {}
    }
  }
}

function clearChannelInFlight (channelId) {
  if (channelId) inFlightChannels.delete(channelId)
}

function isChannelInFlight (channelId) {
  return channelId ? inFlightChannels.has(channelId) : false
}

function hasAnyChannelInFlight () {
  return inFlightChannels.size > 0
}

function getInFlightChannels () {
  return Array.from(inFlightChannels)
}

function getInFlightCount () {
  return inFlightChannels.size
}

function onChannelInFlight (listener) {
  if (typeof listener === 'function') {
    inFlightListeners.add(listener)
  }
}

function markStatusMessage (messageId) {
  if (messageId) inFlightStatusMessages.add(String(messageId))
}

function clearStatusMessage (messageId) {
  if (messageId) inFlightStatusMessages.delete(String(messageId))
}

function isStatusMessageId (messageId) {
  return messageId ? inFlightStatusMessages.has(String(messageId)) : false
}

module.exports = {
  markChannelInFlight,
  clearChannelInFlight,
  isChannelInFlight,
  hasAnyChannelInFlight,
  getInFlightChannels,
  getInFlightCount,
  onChannelInFlight,
  markStatusMessage,
  clearStatusMessage,
  isStatusMessageId
}
