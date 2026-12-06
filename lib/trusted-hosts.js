/**
 * The `Host` authorities this API answers to.
 *
 * The gate used to trust the TCP peer instead of the name: every request whose
 * socket was not loopback got a 403, so the whole IDE went dead as soon as DSH
 * stopped binding `127.0.0.1` — a `--host <lan-ip>` bind, or a reverse-proxied
 * domain in front of it. The boundary is now the request's `Host` name, and it
 * mirrors DSH's own browser-trust fence:
 *
 *   1. loopback names (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`);
 *   2. the listener's own bind address literal, on any port — a browser dialing
 *      `http://<ip>:<port>` sends that literal as `Host`;
 *   3. every authority DSH was configured to trust with `--trusted-host`, read
 *      from the `webStartup` service or, when that service is not visible from
 *      this context, from the launcher's `cmdlineArgs` snapshot;
 *   4. `DSH_IDE_TRUSTED_HOSTS`, an extra comma / space / semicolon separated list.
 *
 * `--public-url` grants no trust, exactly as in DSH: it only says where the UI is
 * advertised. The set is never derived from a request, so DNS rebinding still
 * fails — an attacker's name is not in it.
 *
 * `DSH_IDE_STRICT_LOCAL=1` restores the old boundary (loopback peers only).
 *
 * Nothing is cached: the services appear at different times during startup
 * (`webServer.getOrigin()` throws before `listen`), and resolving costs a handful
 * of string operations next to the filesystem work each request does anyway.
 */
export const ENV_TRUSTED_HOSTS = 'DSH_IDE_TRUSTED_HOSTS'
export const ENV_STRICT_LOCAL = 'DSH_IDE_STRICT_LOCAL'

/** Canonical text of a host name or address literal: lower case, no brackets, no root dot. */
export function normalizeHostname(value) {
  if (typeof value !== 'string') return ''
  let host = value.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host.endsWith('.')) host = host.slice(0, -1)
  return host
}

/** True for `localhost`, `foo.localhost`, `127.0.0.0/8` and `::1`. */
export function isLoopbackHostname(value) {
  const host = normalizeHostname(value)
  if (host === '') return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  return isLoopbackAddress(host)
}

/** True for a loopback address literal (`127.x.y.z`, `::1`, `::ffff:127.x.y.z`). */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  let value = address.trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  if (value === '::1' || value === '0:0:0:0:0:0:0:1') return true
  if (value.startsWith('::ffff:')) value = value.slice('::ffff:'.length)
  const parts = value.split('.')
  if (parts.length !== 4) return false
  if (parts[0] !== '127') return false
  return parts.every(part => /^\d{1,3}$/u.test(part) && Number(part) <= 255)
}

/**
 * Read the host name out of an authority: a bare name, `name:port`, a bracketed
 * IPv6 literal, a bare IPv6 literal, or a full URL. The port is never part of the
 * answer — a proxy's forwarded port is not the port the browser used.
 */
export function hostnameFromAuthority(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(text)) {
    try {
      return normalizeHostname(new URL(text).hostname)
    }
    catch {
      return ''
    }
  }
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    return end < 0 ? '' : normalizeHostname(text.slice(1, end))
  }
  // A bare IPv6 literal has more than one colon and carries no port.
  if ((text.match(/:/gu) ?? []).length > 1) return normalizeHostname(text)
  const colon = text.lastIndexOf(':')
  if (colon < 0) return normalizeHostname(text)
  return /^\d+$/u.test(text.slice(colon + 1))
    ? normalizeHostname(text.slice(0, colon))
    : normalizeHostname(text)
}

/** The port an authority declares, or '' when it declares none. */
export function portFromAuthority(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end < 0) return ''
    const rest = text.slice(end + 1)
    return rest.startsWith(':') && /^\d+$/u.test(rest.slice(1)) ? rest.slice(1) : ''
  }
  if ((text.match(/:/gu) ?? []).length > 1) return ''
  const colon = text.lastIndexOf(':')
  return colon >= 0 && /^\d+$/u.test(text.slice(colon + 1)) ? text.slice(colon + 1) : ''
}

/**
 * Whether one `Host` matches a configured authority. A port-less entry names the
 * host on any port; an entry with a port names that exact authority (a `Host`
 * without a port does not match it).
 */
export function matchesAuthority(entry, name, port) {
  const entryName = hostnameFromAuthority(entry)
  if (entryName === '' || entryName !== normalizeHostname(name)) return false
  const entryPort = portFromAuthority(entry)
  if (entryPort === '') return true
  return entryPort === String(port ?? '')
}

/** Split a comma / space / semicolon separated authority list; loopback entries are dropped. */
export function parseAuthorityList(value) {
  const entries = []
  if (typeof value !== 'string' || value.trim() === '') return entries
  for (const entry of value.split(/[\s,;]+/u)) {
    const name = hostnameFromAuthority(entry)
    if (name === '' || isLoopbackHostname(name)) continue
    entries.push(entry.trim())
  }
  return entries
}

/**
 * Read the Web flags out of the launcher's argument snapshot. Both `--flag value`
 * and `--flag=value` are accepted, and `--trusted-host` may repeat.
 */
export function parseCmdlineHosts(args) {
  const result = { publicUrl: '', trustedHosts: [], host: '' }
  if (!Array.isArray(args)) return result
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (typeof token !== 'string') continue
    const equals = token.indexOf('=')
    const flag = equals > 0 ? token.slice(0, equals) : token
    if (flag !== '--public-url' && flag !== '--trusted-host' && flag !== '--host') continue
    const inline = equals > 0 ? token.slice(equals + 1) : undefined
    const value = inline === undefined ? args[index + 1] : inline
    if (typeof value !== 'string' || value === '' || value.startsWith('--')) continue
    if (inline === undefined) index += 1
    if (flag === '--public-url') result.publicUrl = value
    else if (flag === '--host') result.host = value
    else result.trustedHosts.push(value)
  }
  return result
}

function readSafely(callback) {
  try {
    return callback()
  }
  catch {
    return undefined
  }
}

/**
 * Build the trusted-authority set for one plugin instance.
 *
 * @param options.getService - reads a named service without the `inject`
 *   requirement (`ctx.get`); a TUI-only host provides none of them.
 * @param options.getWebServer - reads the `webServer` service.
 * @param options.env - environment to read; defaults to `process.env`.
 * @returns `{ strict, allows(name, port), bindHost(), entries() }`.
 */
export function createTrustedHosts({ getService, getWebServer, env = process.env } = {}) {
  const strict = Boolean(env && env[ENV_STRICT_LOCAL] === '1')
  const fromEnv = strict ? [] : parseAuthorityList(env && env[ENV_TRUSTED_HOSTS])

  /** The launcher's argument snapshot, when this context can see it. */
  function launcherFlags() {
    const launcher = readSafely(() => (typeof getService === 'function' ? getService('cmdlineArgs') : undefined))
    const snapshot = launcher && typeof launcher.get === 'function' ? readSafely(() => launcher.get()) : undefined
    return parseCmdlineHosts(snapshot)
  }

  /** The literal the listener is bound to, or '' when it is not known yet. */
  function bindHost() {
    if (strict) return ''
    const startup = readSafely(() => (typeof getService === 'function' ? getService('webStartup') : undefined))
    const fromStartup = startup && typeof startup === 'object' ? hostnameFromAuthority(startup.host) : ''
    if (fromStartup !== '') return fromStartup
    const fromArgs = hostnameFromAuthority(launcherFlags().host)
    if (fromArgs !== '') return fromArgs
    const server = readSafely(() => (typeof getWebServer === 'function' ? getWebServer() : undefined))
    const origin = server && typeof server.getOrigin === 'function' ? readSafely(() => server.getOrigin()) : undefined
    return hostnameFromAuthority(origin)
  }

  /** Every configured authority: `--trusted-host` first, then the env list. */
  function entries() {
    if (strict) return []
    const startup = readSafely(() => (typeof getService === 'function' ? getService('webStartup') : undefined))
    const list = startup && typeof startup === 'object' && Array.isArray(startup.trustedHosts)
      ? [...startup.trustedHosts]
      : []
    list.push(...launcherFlags().trustedHosts)
    list.push(...fromEnv)
    return [...new Set(list)]
  }

  return {
    strict,
    bindHost,
    entries,
    /** Whether a `Host` name/port pair is one this deployment answers to. */
    allows(name, port = '') {
      const host = normalizeHostname(name)
      if (host === '') return false
      if (isLoopbackHostname(host)) return true
      if (strict) return false
      const bind = bindHost()
      if (bind !== '' && host === bind) return true
      return entries().some(entry => matchesAuthority(entry, host, port))
    },
    /** Human-readable summary for `dev.log`. */
    describe() {
      const parts = [...(strict ? [] : ['loopback'])]
      const bind = bindHost()
      if (bind !== '') parts.push(`bind:${bind}`)
      parts.push(...entries())
      return parts.join(', ')
    },
  }
}
