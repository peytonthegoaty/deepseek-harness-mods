/**
 * Public API: Claude Code through the gateway, reachable from anywhere through a Cloudflare quick tunnel
 * (a random https://….trycloudflare.com address). Every request needs the API key, only the model list and chat
 * are served, and chats run only on the accounts picked in Settings.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { ACCOUNTS_ROOT, listAccounts, listClaudeModels, readJson, writeJson } from './claude-accounts.ts'
import { chat, json } from './claude-gateway.ts'

const CONFIG = join(ACCOUNTS_ROOT, 'api.json')
const TOOLS = join(homedir(), '.dsh', 'tools')
const CLOUDFLARED_URL = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
// Pictures make chat bodies large; past this a request is refused.
const MAX_BODY = 32 * 1024 * 1024
const TUNNEL_URL = /https:\/\/[-a-z0-9]+\.trycloudflare\.com/

interface Config { key: string; accounts: string[] }

/** What Settings shows. */
export interface ApiState {
  on: boolean
  starting: boolean
  url: string
  key: string
  accounts: string[]
  error: string
}

let server: Server | undefined
let tunnel: ChildProcess | undefined
let url = ''
let starting = false
let error = ''

const newKey = (): string => `dsh-${randomBytes(32).toString('hex')}`

function config(): Config {
  const c = readJson<Partial<Config>>(CONFIG, {})
  if (typeof c.key === 'string' && c.key.length >= 32 && Array.isArray(c.accounts)) return { key: c.key, accounts: c.accounts }
  const fresh = { key: newKey(), accounts: c.accounts ?? [] }
  writeJson(CONFIG, fresh)
  return fresh
}

/** Settings' view of the API; accounts that were removed since they were picked drop out. */
export function apiState(): ApiState {
  const c = config()
  const known = new Set(listAccounts().map(a => a.id))
  return { on: server !== undefined && url !== '', starting, url: url === '' ? '' : `${url}/v1`, key: c.key, accounts: c.accounts.filter(id => known.has(id)), error }
}

export function setApiAccounts(ids: unknown): void {
  const known = new Set(listAccounts().map(a => a.id))
  const accounts = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && known.has(id)) : []
  writeJson(CONFIG, { ...config(), accounts })
}

/** A new key; the old one stops working at once, since each request reads the current one. */
export function newApiKey(): void {
  writeJson(CONFIG, { ...config(), key: newKey() })
}

/** Compares every byte, so how long it takes says nothing about how much of the key was right. */
export function keyMatches(header: string | undefined, key: string): boolean {
  const given = Buffer.from((header ?? '').replace(/^Bearer\s+/i, ''))
  const want = Buffer.from(key)
  return given.length === want.length && timingSafeEqual(given, want)
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown> | 'too large' | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) { resolve('too large'); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) } catch { resolve(undefined) }
    })
  })
}

/** The public request handler: key first, then only the model list and chat. */
export function handle(req: IncomingMessage, res: ServerResponse): void {
  const c = config()
  if (!keyMatches(req.headers.authorization, c.key)) {
    // slows down guessing
    setTimeout(() => { json(res, 401, { error: { message: 'Wrong or missing API key.' } }) }, 500)
    return
  }
  const path = (req.url ?? '/').split('?')[0]?.replace(/\/+$/, '') ?? ''
  if (req.method === 'GET' && path === '/v1/models') {
    json(res, 200, { object: 'list', data: listClaudeModels().map(m => ({ id: m.id, object: 'model', owned_by: 'anthropic', context_length: m.context })) })
    return
  }
  if (req.method !== 'POST' || path !== '/v1/chat/completions') {
    json(res, 404, { error: { message: 'Only GET /v1/models and POST /v1/chat/completions are served.' } })
    return
  }
  if (c.accounts.length === 0) { json(res, 403, { error: { message: 'No Claude account is allowed for this API yet.' } }); return }
  void readBody(req).then((body) => {
    if (body === 'too large') { json(res, 413, { error: { message: 'Request too large.' } }); return }
    if (body === undefined) { json(res, 400, { error: { message: 'Bad JSON' } }); return }
    chat(body, res, c.accounts)
  })
}

/** cloudflared on PATH or in its usual install folders, else one downloaded into ~/.dsh/tools. */
async function cloudflared(): Promise<string> {
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
  const dirs = [...(process.env['PATH'] ?? '').split(delimiter), 'C:\\Program Files (x86)\\cloudflared', 'C:\\Program Files\\cloudflared', TOOLS]
  const found = dirs.map(d => join(d, exe)).find(p => existsSync(p))
  if (found !== undefined) return found
  // shortcut: the download is Windows x64 only, like the rest of these mods; other systems need cloudflared installed.
  if (process.platform !== 'win32') throw new Error('Install cloudflared first (developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads).')
  const res = await fetch(CLOUDFLARED_URL, { signal: AbortSignal.timeout(300_000) })
  if (!res.ok) throw new Error(`Could not download cloudflared (${String(res.status)}).`)
  mkdirSync(TOOLS, { recursive: true })
  const target = join(TOOLS, exe)
  writeFileSync(`${target}.part`, Buffer.from(await res.arrayBuffer()))
  renameSync(`${target}.part`, target)
  return target
}

/** Starts the local server and the tunnel; resolves once the tunnel has an address or failed. */
export async function startApi(): Promise<void> {
  if (server !== undefined || starting) return
  starting = true
  error = ''
  try {
    const local = createServer(handle)
    await new Promise<void>((resolve, reject) => { local.once('error', reject); local.listen(0, '127.0.0.1', resolve) })
    server = local
    const port = (local.address() as AddressInfo).port
    const bin = await cloudflared()
    const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${String(port)}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    tunnel = child
    url = await new Promise<string>((resolve, reject) => {
      let log = ''
      const timer = setTimeout(() => { reject(new Error('Cloudflare did not give a link within a minute. Check your internet connection.')) }, 60_000)
      const read = (c: Buffer): void => {
        log = (log + c.toString()).slice(-4000)
        const found = TUNNEL_URL.exec(log)?.[0]
        if (found !== undefined) { clearTimeout(timer); resolve(found) }
      }
      child.stdout.on('data', read)
      child.stderr.on('data', read)
      child.once('error', (e) => { clearTimeout(timer); reject(e) })
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`cloudflared stopped.\n${log.trim().split('\n').slice(-4).join('\n')}`)) })
    })
    child.once('exit', () => {
      if (tunnel !== child) return
      error = 'The Cloudflare tunnel closed. Start the API again for a new link.'
      stopApi(false)
    })
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
    stopApi(false)
  } finally {
    starting = false
  }
}

/** Ends the tunnel and the server; a quick tunnel's link is gone for good once it stops. */
export function stopApi(clearError = true): void {
  const child = tunnel
  tunnel = undefined
  child?.kill()
  server?.close()
  server = undefined
  url = ''
  if (clearError) error = ''
}
