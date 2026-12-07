/**
 * Host half of the network-proxy plugin.
 *
 * DSH resolves its outbound proxy policy once, before any plugin loads, from
 * the process environment and `$DSH_HOME/.env`. This plugin therefore stores
 * the user's choice in its volatile Config and materialises the corresponding
 * proxy variables into `$DSH_HOME/.env`. A restart is required for the new
 * process-wide policy to take effect.
 *
 * "All API requests through proxy" runs a local smart proxy that forwards only
 * the API domains discovered from key-configured model providers to the
 * upstream proxy, while every other request is connected directly.
 */
import z from '@deepseek-ai/schemastery'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { execFileSync } from 'node:child_process'

const MANAGED_BEGIN = '# >>> dsh-network-proxy (managed) >>>'
const MANAGED_END = '# <<< dsh-network-proxy (managed) <<<'
const LOCAL_PROXY_HOST = '127.0.0.1'
const LOCAL_PROXY_PORT = 18080

const SYSTEM_PROXY = detectSystemProxy()
const EXPORTED_PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']
  .filter(name => process.env[name] !== undefined || process.env[name.toLowerCase()] !== undefined)
  .join(', ')

export const Config = z.object({
  mode: z.string().default('off').volatile(),
  proxy: z.string().default('').volatile(),
  exceptions: z.string().default('').volatile(),
  extraExceptions: z.string().default('').volatile(),
  systemProxy: z.string().default(SYSTEM_PROXY.proxy).volatile(),
  systemExceptions: z.string().default(SYSTEM_PROXY.exceptions).volatile(),
  testRequest: z.string().default('').volatile(),
  testResult: z.string().default('').volatile(),
  lastApplied: z.string().default('').volatile(),
  envOverride: z.string().default(EXPORTED_PROXY_VARS).volatile(),
  // 'default' | 'proxy' | 'direct' — mutually exclusive API routing shortcut.
  apiRouting: z.string().default('default').volatile(),
  apiDomains: z.string().default('').volatile(),
  apiProxyAddress: z.string().default('').volatile(),
  apiRoutingNote: z.string().default('').volatile(),
  localProxy: z.string().default('').volatile(),
})

function valueOf(ref) {
  if (ref === undefined || ref === null) return ''
  if (typeof ref.get === 'function') {
    try { return String(ref.get() ?? '') } catch { return '' }
  }
  return String(ref)
}

function homeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function envFile() {
  return path.join(homeDir(), '.env')
}

/**
 * Candidate profile directories. The host process does not always export
 * DSH_PROFILE / DSH_PROFILE_DIR, so also use the CLI argument passed by the
 * desktop host and, as a final fallback, every profile under DSH_HOME.
 */
function profileDirs() {
  const dirs = []
  if (process.env.DSH_PROFILE_DIR) dirs.push(process.env.DSH_PROFILE_DIR)
  if (process.env.DSH_PROFILE) dirs.push(path.join(homeDir(), 'profiles', process.env.DSH_PROFILE))
  for (const arg of process.argv.slice(2)) {
    if (typeof arg === 'string' && /[\\/]profiles[\\/][^\\/]+$/.test(arg)) dirs.push(arg)
  }
  try {
    const root = path.join(homeDir(), 'profiles')
    for (const entry of fsSync.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(path.join(root, entry.name))
    }
  } catch { /* no profiles directory */ }
  return [...new Set(dirs)]
}

/** Remove only our own managed block; leave the user's other .env lines untouched. */
function stripManagedBlock(text) {
  const lines = String(text).split(/\r?\n/)
  const out = []
  let managed = false
  for (const line of lines) {
    if (line.trim() === MANAGED_BEGIN) { managed = true; continue }
    if (line.trim() === MANAGED_END) { managed = false; continue }
    if (!managed) out.push(line)
  }
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  return out.join('\n')
}

function managedBlock(url, exceptions) {
  const normalised = normaliseProxyUrl(url)
  if (normalised === '') return ''
  const body = [
    `HTTP_PROXY=${normalised}`,
    `HTTPS_PROXY=${normalised}`,
    `ALL_PROXY=${normalised}`,
    `NO_PROXY=${normaliseExceptions(exceptions)}`,
  ]
  return [MANAGED_BEGIN, ...body, MANAGED_END].join('\n')
}

function normaliseProxyUrl(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') return ''
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.href
  } catch {
    return ''
  }
}

function splitList(raw) {
  return String(raw ?? '')
    .split(/[;,\s]+/)
    .map(item => item.trim())
    .filter(item => item !== '' && item !== '<local>' && !/\/\d+$/.test(item))
}

function normaliseExceptions(raw) {
  return splitList(raw).join(',')
}

/** Hostname from a provider baseURL, or '' when it is not an http(s) URL. */
function hostnameOf(baseURL) {
  const value = String(baseURL ?? '').trim()
  if (value === '') return ''
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** Loopback / private endpoints must never be routed through a proxy. */
function isDirectAddress(host) {
  const h = String(host ?? '').toLowerCase()
  if (h === 'localhost' || h === '::1') return true
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  if (/^169\.254\./.test(h)) return true
  return false
}

/** Names present under .credentials.yaml refs — i.e. providers with a key. */
function credentialRefs() {
  const refs = new Set()
  try {
    const text = fsSync.readFileSync(path.join(homeDir(), '.credentials.yaml'), 'utf8')
    let inRefs = false
    for (const line of String(text).split(/\r?\n/)) {
      if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
      const indent = line.match(/^\s*/)[0].length
      const trimmed = line.trim()
      if (indent === 0) { inRefs = /^refs:\s*$/.test(trimmed); continue }
      if (!inRefs || indent !== 2) continue
      const matched = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:/)
      if (matched) refs.add(matched[1])
    }
  } catch { /* no credentials file yet */ }
  return refs
}

/** Minimal indentation parser for the llm-pi-ai.providers block of a patch. */
function parseLlmProviders(text) {
  const providers = []
  let inLlm = false
  let inProviders = false
  let providersIndent = -1
  let current = null
  let currentIndent = -1
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    const indent = line.match(/^\s*/)[0].length
    const trimmed = line.trim()
    if (indent === 0 && /^-\s/.test(trimmed)) {
      inLlm = /^-\s*id:\s*['"]?llm-pi-ai['"]?\s*$/.test(trimmed)
      inProviders = false
      current = null
      continue
    }
    if (!inLlm) continue
    if (/^providers:\s*$/.test(trimmed)) { inProviders = true; providersIndent = indent; continue }
    if (!inProviders) continue
    if (indent <= providersIndent) { inProviders = false; current = null; continue }
    if (indent === providersIndent + 2 && /:\s*$/.test(trimmed)) {
      current = {
        name: trimmed.replace(/:\s*$/, '').replace(/^['"]|['"]$/g, ''),
        baseURL: '',
        apiKeyEnv: '',
      }
      providers.push(current)
      currentIndent = indent
      continue
    }
    if (current === null || indent <= currentIndent) { current = null; continue }
    const matched = trimmed.match(/^(baseURL|baseUrl|apiKeyEnv)\s*:\s*(.+?)\s*$/)
    if (matched === null) continue
    const value = matched[2].replace(/^['"]|['"]$/g, '')
    if (matched[1] === 'apiKeyEnv') current.apiKeyEnv = value
    else current.baseURL = value
  }
  return providers
}

/** API domains = baseURL hosts of providers that have a credential ref. */
function discoverApiDomains() {
  const refs = credentialRefs()
  const domains = new Set()
  for (const dir of profileDirs()) {
    let text = ''
    try { text = fsSync.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8') } catch { continue }
    for (const provider of parseLlmProviders(text)) {
      if (provider.apiKeyEnv === '' || !refs.has(provider.apiKeyEnv)) continue
      const host = hostnameOf(provider.baseURL)
      if (host !== '' && !isDirectAddress(host)) domains.add(host)
    }
  }
  return [...domains]
}

/** Whether a discovered API domain is explicitly listed as a bypass. */
function coveredByBypass(domain, items) {
  const host = String(domain ?? '').toLowerCase()
  return items.some((raw) => {
    const item = String(raw ?? '').trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '')
    if (item === '' || item.includes('*')) return false
    return host === item || host.endsWith('.' + item)
  })
}

/** Read the Windows per-user proxy configuration without changing it. */
function detectSystemProxy() {
  if (process.platform !== 'win32') return { proxy: '', exceptions: '' }
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
  const read = (name) => {
    try {
      const stdout = execFileSync('reg', ['query', key, '/v', name], {
        timeout: 4000, windowsHide: true, encoding: 'utf8',
      })
      const match = stdout.match(/REG_\w+\s+(.+)/)
      return match === null ? '' : match[1].trim()
    } catch {
      return ''
    }
  }
  const enable = read('ProxyEnable')
  const server = read('ProxyServer')
  const override = read('ProxyOverride')
  if (enable !== '0x1' || server === '') return { proxy: '', exceptions: '' }
  let proxy = server
  if (server.includes('=')) {
    const parts = new Map(server.split(';').filter(Boolean).map(pair => {
      const at = pair.indexOf('=')
      return [pair.slice(0, at).trim().toLowerCase(), pair.slice(at + 1).trim()]
    }))
    proxy = parts.get('https') ?? parts.get('http') ?? ''
  }
  return { proxy: normaliseProxyUrl(proxy), exceptions: normaliseExceptions(override) }
}

/** Check that the proxy accepts a CONNECT tunnel to a public HTTPS endpoint. */
function testProxy(rawUrl) {
  return new Promise((resolve) => {
    let proxy
    try { proxy = new URL(normaliseProxyUrl(rawUrl)) } catch {
      resolve({ ok: false, reason: 'invalid proxy address' })
      return
    }
    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
      resolve({ ok: false, reason: 'only http:// and https:// proxies are supported' })
      return
    }
    const transport = proxy.protocol === 'https:' ? https : http
    const request = transport.request({
      host: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: 'www.microsoft.com:443',
      headers: { Host: 'www.microsoft.com:443' },
      timeout: 8000,
    })
    let done = false
    const finish = (result) => {
      if (done) return
      done = true
      request.destroy()
      resolve(result)
    }
    request.on('connect', (response) => {
      finish(response.statusCode === 200
        ? { ok: true, status: response.statusCode }
        : { ok: false, reason: `proxy returned ${response.statusCode}` })
    })
    request.on('error', error => finish({ ok: false, reason: error.message }))
    request.on('timeout', () => finish({ ok: false, reason: 'connection timed out' }))
    request.end()
  })
}

/** Mutable routing state read by the local smart proxy on every request. */
const router = {
  enabled: false,
  apiDomains: new Set(),
  upstream: '',
}
let localProxyServer = null
let localProxyStarting = null

/** host:port from a CONNECT target, including IPv6 brackets. */
function parseHostPort(target) {
  const value = String(target ?? '')
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    const host = value.slice(0, end + 1)
    const rest = value.slice(end + 1)
    return { host, port: rest.startsWith(':') ? Number(rest.slice(1)) || 443 : 443 }
  }
  const at = value.lastIndexOf(':')
  if (at > 0 && /^\d+$/.test(value.slice(at + 1))) {
    return { host: value.slice(0, at), port: Number(value.slice(at + 1)) }
  }
  return { host: value, port: 443 }
}

function shouldUseUpstream(host) {
  return router.enabled && router.upstream !== '' && router.apiDomains.has(String(host ?? '').toLowerCase())
}

/** Forward a plain HTTP proxy request either to the upstream proxy or direct. */
function handleHttp(req, res) {
  let target
  try { target = new URL(req.url) } catch {
    res.writeHead(400); res.end('bad request'); return
  }
  const host = target.hostname.toLowerCase()
  const useUpstream = shouldUseUpstream(host)
  const headers = { ...req.headers }
  let options
  let transport
  if (useUpstream) {
    const proxy = new URL(router.upstream)
    transport = proxy.protocol === 'https:' ? https : http
    options = {
      host: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
    }
  } else {
    transport = http
    options = {
      host,
      port: target.port || 80,
      method: req.method,
      path: (target.pathname || '/') + target.search,
      headers: { ...headers, host: target.host },
    }
  }
  const outgoing = transport.request(options, (response) => {
    res.writeHead(response.statusCode ?? 502, response.headers)
    response.pipe(res)
  })
  outgoing.on('error', (error) => {
    if (!res.headersSent) res.writeHead(502)
    res.end(String(error?.message ?? error))
  })
  req.pipe(outgoing)
}

/** Handle a CONNECT tunnel: upstream proxy for API domains, direct otherwise. */
function handleConnect(req, clientSocket, head) {
  const { host, port } = parseHostPort(req.url)
  if (shouldUseUpstream(host)) {
    const proxy = new URL(router.upstream)
    const transport = proxy.protocol === 'https:' ? https : http
    const upstreamReq = transport.request({
      host: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { Host: `${host}:${port}` },
    })
    upstreamReq.on('connect', (response, upstreamSocket, upstreamHead) => {
      if (response.statusCode !== 200) {
        clientSocket.end(`HTTP/1.1 ${response.statusCode} Proxy Error\r\n\r\n`)
        upstreamSocket.destroy()
        return
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (upstreamHead.length > 0) clientSocket.write(upstreamHead)
      if (head.length > 0) upstreamSocket.write(head)
      clientSocket.pipe(upstreamSocket)
      upstreamSocket.pipe(clientSocket)
    })
    upstreamReq.on('error', (error) => {
      clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${String(error?.message ?? error)}`)
    })
    upstreamReq.end()
    return
  }
  const directSocket = net.connect(port, host.replace(/^\[|\]$/g, ''), () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) directSocket.write(head)
    clientSocket.pipe(directSocket)
    directSocket.pipe(clientSocket)
  })
  directSocket.on('error', (error) => {
    clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${String(error?.message ?? error)}`)
  })
  clientSocket.on('error', () => directSocket.destroy())
}

/** Start the local smart proxy only while layer 2 needs it. */
function startLocalProxy(ctx) {
  if (localProxyServer !== null) return Promise.resolve(true)
  if (localProxyStarting !== null) return localProxyStarting
  localProxyStarting = new Promise((resolve) => {
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      localProxyStarting = null
      if (!ok) localProxyServer = null
      resolve(ok)
    }
    try {
      const server = http.createServer(handleHttp)
      server.on('connect', handleConnect)
      server.on('error', (error) => {
        ctx.logger?.warn?.('[network-proxy] local proxy error: %s', error?.message ?? String(error))
        finish(false)
      })
      server.listen(LOCAL_PROXY_PORT, LOCAL_PROXY_HOST, () => {
        localProxyServer = server
        ctx.logger?.info?.('[network-proxy] local smart proxy on %s:%d', LOCAL_PROXY_HOST, LOCAL_PROXY_PORT)
        finish(true)
      })
    } catch (error) {
      ctx.logger?.warn?.('[network-proxy] could not start local proxy: %s', error?.message ?? String(error))
      finish(false)
    }
  })
  return localProxyStarting
}

/** Stop the local proxy when layer 2 is off, releasing the port. */
function stopLocalProxy() {
  const server = localProxyServer
  localProxyServer = null
  if (server === null) return Promise.resolve()
  return new Promise((resolve) => {
    try { server.close(() => resolve()) } catch { resolve() }
  })
}

export function apply(ctx, config) {
  const settings = ctx.get('settings')
  const disposePresentation = settings?.configure?.({ auto: false })
  if (typeof disposePresentation === 'function') ctx.effect(() => disposePresentation)

  let running = false
  let lastTestRequest = valueOf(config.testRequest)
  ctx.effect(() => () => { void stopLocalProxy() })

  const read = field => valueOf(config[field])

  async function writeBack(patch, retry = true) {
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (editor === undefined || entry === undefined) return false
    try {
      await editor.edit(entry, current => ({ ...current, ...patch }))
      return true
    } catch (error) {
      const text = `[network-proxy] could not save configuration: ${error?.message ?? String(error)}`
      if (retry) setTimeout(() => { void writeBack(patch, false) }, 500)
      ctx.logger?.warn?.('%s', text)
      return false
    }
  }

  /** Recompute the managed .env block; return derived UI state. */
  async function syncEnv() {
    const mode = read('mode')
    // Layer 2 only exists when layer 1 actually routes through a proxy.
    const layer1 = mode === 'system' || mode === 'manual'
    const routing = layer1 ? (read('apiRouting') || 'default') : 'default'
    const apiDomains = discoverApiDomains()
    const manualProxy = read('proxy')
    const systemProxy = read('systemProxy')
    const modeProxy = mode === 'system' ? systemProxy : manualProxy
    const fallbackProxy = mode === 'system' ? manualProxy : systemProxy
    const effectiveProxy = modeProxy !== '' ? modeProxy : fallbackProxy
    const hasProxy = normaliseProxyUrl(effectiveProxy) !== ''

    let note = ''
    let appliedRouting = routing
    if (routing === 'proxy' && !hasProxy) {
      appliedRouting = 'default'
      note = 'no-proxy'
    }

    const baseExceptions = splitList(mode === 'system' ? read('systemExceptions') : read('exceptions'))
    const extraExceptions = splitList(read('extraExceptions'))
    const bypass = [...baseExceptions, ...extraExceptions]

    if (routing !== 'default' && appliedRouting !== 'default') {
      const overridden = apiDomains.filter(domain => coveredByBypass(domain, bypass))
      if (overridden.length > 0) note = 'overridden:' + overridden.join(',')
    }

    // 'Only API through proxy': global proxy points at the local smart proxy,
    // which forwards only API domains upstream and connects all else direct.
    // 'Only API direct': global proxy stays on layer 1's proxy, but API domains
    // are written into NO_PROXY so they bypass it.
    const noProxy = new Set([...baseExceptions, ...extraExceptions])
    const apiSet = new Set()
    if (appliedRouting === 'direct') {
      for (const domain of apiDomains) noProxy.add(domain)
    } else if (appliedRouting === 'proxy') {
      for (const domain of apiDomains) {
        if (!coveredByBypass(domain, bypass)) {
          noProxy.delete(domain)
          apiSet.add(domain)
        }
      }
    }

    // Only listen when layer 2 actually needs the local proxy.
    let localProxyLive = false
    if (appliedRouting === 'proxy' && apiSet.size > 0) {
      localProxyLive = await startLocalProxy(ctx)
      if (!localProxyLive) {
        appliedRouting = 'default'
        note = 'no-proxy'
        for (const domain of apiDomains) {
          if (coveredByBypass(domain, bypass)) continue
          noProxy.add(domain)
          apiSet.delete(domain)
        }
      }
    } else {
      await stopLocalProxy()
    }
    router.enabled = appliedRouting === 'proxy' && apiSet.size > 0
    router.apiDomains = apiSet
    router.upstream = router.enabled ? normaliseProxyUrl(effectiveProxy) : ''

    const localProxyUrl = 'http://' + LOCAL_PROXY_HOST + ':' + LOCAL_PROXY_PORT + '/'
    const proxyForBlock = appliedRouting === 'proxy'
      ? localProxyUrl
      : (layer1 ? effectiveProxy : '')
    const block = managedBlock(proxyForBlock, [...noProxy].join(','))
    const file = envFile()
    let current = ''
    try { current = await fs.readFile(file, 'utf8') } catch { /* first run */ }
    const stripped = stripManagedBlock(current)
    const next = block === '' ? stripped : (stripped + '\n' + block + '\n').replace(/^\n+/, '')
    if (next !== current) {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, next)
      ctx.logger?.info?.('[network-proxy] wrote %s; restart DSH to apply', file)
    }

    return {
      apiDomains: apiDomains.join(','),
      apiProxyAddress: appliedRouting !== 'default' && hasProxy ? normaliseProxyUrl(effectiveProxy) : '',
      apiRoutingNote: note,
      localProxy: appliedRouting === 'proxy' && localProxyLive ? localProxyUrl : '',
    }
  }


  async function refresh() {
    if (running) return
    running = true
    try {
      const derived = await syncEnv()
      // Only write fields that actually changed: every write bumps the
      // settings revision and would invalidate the open settings page.
      const patch = {}
      for (const [key, value] of Object.entries(derived)) {
        if (read(key) !== value) patch[key] = value
      }
      const request = read('testRequest')
      if (request !== '' && request !== lastTestRequest) {
        lastTestRequest = request
        const mode = read('mode')
        const modeProxy = mode === 'system' ? read('systemProxy') : read('proxy')
        const fallbackProxy = mode === 'system' ? read('proxy') : read('systemProxy')
        const result = await testProxy(modeProxy !== '' ? modeProxy : fallbackProxy)
        patch.testResult = JSON.stringify(result)
      }
      if (Object.keys(patch).length > 0) await writeBack(patch)
    } catch (error) {
      ctx.logger?.warn?.('[network-proxy] refresh failed: %s', error?.message ?? String(error))
    } finally {
      running = false
    }
  }

  ctx.on('loader/volatile-update', () => { void refresh() })
  const bootTimer = setTimeout(() => { void refresh() }, 150)
  ctx.effect(() => () => clearTimeout(bootTimer))
}
