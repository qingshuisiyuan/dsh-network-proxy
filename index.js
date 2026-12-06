/**
 * Host half of the network-proxy plugin.
 *
 * DSH resolves its outbound proxy policy once, before any plugin loads, from
 * the process environment and `$DSH_HOME/.env`. This plugin therefore stores
 * the user's choice in its volatile Config and materialises the corresponding
 * proxy variables into `$DSH_HOME/.env`. A restart is required for the new
 * process-wide policy to take effect.
 */
import z from '@deepseek-ai/schemastery'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { execFileSync } from 'node:child_process'

const MANAGED_BEGIN = '# >>> dsh-network-proxy (managed) >>>'
const MANAGED_END = '# <<< dsh-network-proxy (managed) <<<'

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

function managedBlock(mode, proxy, exceptions) {
  if (mode !== 'system' && mode !== 'manual') return ''
  const url = normaliseProxyUrl(proxy)
  if (url === '') return ''
  const body = [
    `HTTP_PROXY=${url}`,
    `HTTPS_PROXY=${url}`,
    `ALL_PROXY=${url}`,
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

function normaliseExceptions(raw) {
  return String(raw ?? '')
    .split(/[;,\s]+/)
    .map(item => item.trim())
    .filter(item => item !== '' && item !== '<local>' && !/\/\d+$/.test(item))
    .map(item => item.toLowerCase() === 'localhost' ? 'localhost' : item)
    .join(',')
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

export function apply(ctx, config) {
  const settings = ctx.get('settings')
  const disposePresentation = settings?.configure?.({ auto: false })
  if (typeof disposePresentation === 'function') ctx.effect(() => disposePresentation)

  let running = false
  let lastTestRequest = valueOf(config.testRequest)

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

  async function syncEnv() {
    const mode = read('mode')
    const proxy = mode === 'system' ? read('systemProxy') : read('proxy')
    const exceptions = [mode === 'system' ? read('systemExceptions') : read('exceptions'), read('extraExceptions')]
      .filter(part => part !== '')
      .join(',')
    const block = managedBlock(mode, proxy, exceptions)
    const file = envFile()
    let current = ''
    try { current = await fs.readFile(file, 'utf8') } catch { /* first run */ }
    const stripped = stripManagedBlock(current)
    const next = block === '' ? stripped : `${stripped}\n${block}\n`.replace(/^\n+/, '')
    if (next === current) return
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, next)
    ctx.logger?.info?.('[network-proxy] wrote %s; restart DSH to apply', file)
  }

  async function refresh() {
    if (running) return
    running = true
    try {
      await syncEnv()
      const request = read('testRequest')
      if (request !== '' && request !== lastTestRequest) {
        lastTestRequest = request
        const result = await testProxy(read('mode') === 'system' ? read('systemProxy') : read('proxy'))
        await writeBack({ testResult: JSON.stringify(result) })
      }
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
