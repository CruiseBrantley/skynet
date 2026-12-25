/**
 * Determines whether an incoming HTTP request originated from the trusted home LAN subnet
 * (default: 192.168.50.0/24). Only trusts X-Real-IP when the TCP peer is local loopback
 * (Caddy reverse proxy overwrites X-Real-IP with {remote_host}).
 */
function normalizeIp (raw) {
  const ip = String(raw || '').trim()
  if (!ip) return ''
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

function isLoopbackIp (ip) {
  return ip === '127.0.0.1' || ip === '::1'
}

function isHomeSubnetIp (ip) {
  const prefix = (process.env.HOME_LAN_PREFIX || '192.168.50.').trim()
  if (!ip.startsWith(prefix)) return false
  const rest = ip.slice(prefix.length)
  if (!/^\d{1,3}$/.test(rest)) return false
  const octet = Number(rest)
  return octet >= 1 && octet <= 254
}

function isTrustedHomeLan (req) {
  const peerIp = normalizeIp(req?.socket?.remoteAddress)
  if (!peerIp) return false

  if (isLoopbackIp(peerIp)) {
    const proxiedIp = normalizeIp(req?.headers?.['x-real-ip'])
    return Boolean(proxiedIp && isHomeSubnetIp(proxiedIp))
  }

  return isHomeSubnetIp(peerIp)
}

module.exports = {
  isTrustedHomeLan,
  normalizeIp,
  isHomeSubnetIp
}
