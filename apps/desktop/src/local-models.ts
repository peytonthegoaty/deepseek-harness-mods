/**
 * Local GGUF models, done the way Ark does them: llama.cpp's llama-server with
 * tuned flags, models found in a folder or picked by hand. One OpenAI-compatible
 * gateway on a fixed port lists every model and loads the one a request names
 * on demand, so the "Local" provider just works from the composer; it unloads
 * after a while idle so the GPU is free again.
 */

import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { DESKTOP_IPC, assertDesktopSender } from './ipc.ts'

/** Where the gateway listens; the Local provider's base URL is this plus /v1. */
export const LOCAL_GATEWAY_PORT = 18080
/** Context every local model is started with; 32K fits chat and agent work on a 12 GB card. */
export const LOCAL_CONTEXT = 32768
const ROOT = join(homedir(), '.dsh', 'local-models')
const BACKEND = join(ROOT, 'llama.cpp')
const CONFIG = join(ROOT, 'local-models.json')
const IDLE_MS = 10 * 60_000
const SERVER_EXE = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'

/** One model file the gateway can serve. */
/** Ark's llama-server flags: the model's own chat template, thinking as reasoning_content, one slot,
 * flash attention with a q8 KV cache, and -fit sizing GPU layers while leaving 2 GB of VRAM free. */
export const DEFAULT_FLAGS = '--jinja --reasoning-format deepseek -np 1 -ub 1024 -fa on -ctk q8_0 -ctv q8_0 -fit on -fitt 2048'

/** One model's run settings; an absent field takes the default. */
export interface ModelSettings { flags?: string; context?: number; output?: number }

/** One model file the gateway can serve, with its resolved run settings. `output` 0 means no output cap. */
export interface LocalModel { id: string; path: string; size: number; flags: string; context: number; output: number; customized: boolean }

interface Config { files: string[]; folders: string[]; settings: Record<string, ModelSettings> }

function readConfig(): Config {
  try {
    const c = JSON.parse(readFileSync(CONFIG, 'utf8')) as Partial<Config>
    return { files: c.files ?? [], folders: c.folders ?? [], settings: c.settings ?? {} }
  } catch {
    return { files: [], folders: [], settings: {} }
  }
}

/** Split a flag line into arguments, keeping "double quoted" values whole. */
export function splitFlags(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2] ?? '')
}

function writeConfig(c: Config): void {
  mkdirSync(ROOT, { recursive: true })
  writeFileSync(CONFIG, JSON.stringify(c, null, 2))
}

/** Vision projectors and the later parts of split models are not models of their own. */
export function isModelFile(name: string): boolean {
  if (!/\.gguf$/i.test(name) || /mmproj/i.test(name)) return false
  const part = /-(\d{5})-of-\d{5}\.gguf$/i.exec(name)
  return part === null || part[1] === '00001'
}

function scan(dir: string, depth: number, out: string[]): void {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory() && depth > 0) scan(p, depth - 1, out)
    else if (e.isFile() && isModelFile(e.name)) out.push(p)
  }
}

/** Every model in the models folder, the added folders, and the added files; ids are file names, made unique. */
export function listModels(): LocalModel[] {
  const c = readConfig()
  const found: string[] = []
  for (const d of [join(ROOT, 'models'), ...c.folders]) scan(d, 3, found)
  const paths = [...new Set([...found, ...c.files.filter(f => existsSync(f))])]
  const used = new Map<string, number>()
  return paths.map((path) => {
    const stem = basename(path).replace(/(-00001-of-\d{5})?\.gguf$/i, '')
    const n = (used.get(stem) ?? 0) + 1
    used.set(stem, n)
    let size = 0
    try { size = statSync(path).size } catch { /* vanished mid-scan */ }
    const own = c.settings[path] ?? {}
    return {
      id: n === 1 ? stem : `${stem}-${String(n)}`,
      path,
      size: modelBytes({ path, size }),
      flags: own.flags ?? DEFAULT_FLAGS,
      context: own.context ?? LOCAL_CONTEXT,
      output: own.output ?? 0,
      customized: Object.keys(own).length > 0,
    }
  })
}

// ARK Studio's llama.cpp is reused when present, so it is not downloaded twice.
const BACKENDS = [BACKEND, join(homedir(), '.ark-studio', 'llama')]

function findServer(): string | undefined {
  for (const dir of BACKENDS) {
    const top = join(dir, SERVER_EXE)
    if (existsSync(top)) return top
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name, SERVER_EXE)
        if (e.isDirectory() && existsSync(p)) return p
      }
    } catch { /* not installed here */ }
  }
  return undefined
}

/* ---------------- llama-server ---------------- */

let server: ChildProcess | undefined
let serverPort = 0
let serverModel: LocalModel | undefined
let loading: Promise<number> | undefined
let lastError = ''
let active = 0
let idleTimer: NodeJS.Timeout | undefined

function stopServer(): void {
  clearTimeout(idleTimer)
  server?.kill()
  server = undefined
  serverModel = undefined
  loading = undefined
}

function armIdle(): void {
  clearTimeout(idleTimer)
  if (active === 0 && server !== undefined) idleTimer = setTimeout(stopServer, IDLE_MS)
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const address = s.address()
      s.close(() => { resolve(typeof address === 'object' && address !== null ? address.port : 0) })
    })
  })
}

async function healthy(port: number): Promise<boolean> {
  try { return (await fetch(`http://127.0.0.1:${String(port)}/health`)).ok } catch { return false }
}

// Repos often keep the vision projector one folder above a quant's subfolder.
function mmprojNear(model: string): string | undefined {
  for (const dir of [dirname(model), dirname(dirname(model))]) {
    try {
      const name = readdirSync(dir).find(f => /mmproj.*\.gguf$/i.test(f))
      if (name !== undefined) return join(dir, name)
    } catch { /* unreadable */ }
  }
  return undefined
}

let vramMiB: Promise<number> | undefined
/** Total VRAM of the first NVIDIA GPU in MiB, 0 when there is none. */
function vram(): Promise<number> {
  vramMiB ??= new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { windowsHide: true },
      (error, out) => { resolve(error === null ? Number.parseInt(out, 10) || 0 : 0) })
  })
  return vramMiB
}

/** A split model's size is all its parts, since all of them load. */
export function modelBytes(model: Pick<LocalModel, 'path' | 'size'>): number {
  const split = /-00001-of-(\d{5})\.gguf$/i.exec(model.path)
  if (split === null) return model.size
  let total = 0
  for (let i = 1; i <= Number(split[1]); i++) {
    try { total += statSync(model.path.replace(/-00001-of-/, `-${String(i).padStart(5, '0')}-of-`)).size } catch { /* missing part */ }
  }
  return total
}

/** Start llama-server with this model unless it already runs; resolves with its port once it answers. */
function ensure(model: LocalModel): Promise<number> {
  // Changed settings restart the server on the next request.
  const same = serverModel?.path === model.path && serverModel.flags === model.flags && serverModel.context === model.context
  if (server !== undefined && same) {
    return loading ?? Promise.resolve(serverPort)
  }
  stopServer()
  const exe = findServer()
  if (exe === undefined) return Promise.reject(new Error('llama.cpp is not installed. Open Settings → Models → Local models and install it.'))
  const start = async (): Promise<number> => {
    const port = await freePort()
    const mmproj = mmprojNear(model.path)
    const gpu = await vram()
    // Ark: a model bigger than VRAM minus 2 GB streams from disk instead of being copied into RAM first.
    const big = gpu > 0 && modelBytes(model) > (gpu - 2048) * 1024 ** 2
    const own = splitFlags(model.flags)
    const args = ['-m', model.path, '--host', '127.0.0.1', '--port', String(port), '-c', String(model.context), ...own,
      '--no-webui', '--log-colors', 'off',
      ...big && !own.includes('--load-mode') ? ['--load-mode', 'none'] : [],
      ...mmproj === undefined || own.includes('--mmproj') || own.includes('--no-mmproj') ? [] : ['--mmproj', mmproj]]
    const child = spawn(exe, args, { cwd: dirname(exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let log = ''
    const keep = (chunk: Buffer): void => { log = (log + chunk.toString()).slice(-4000) }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('error', (e) => { log += `\n${e.message}` })
    server = child
    serverModel = model
    serverPort = port
    for (;;) {
      if (server !== child) throw new Error('The model was unloaded while loading.')
      if (child.exitCode !== null || child.killed) throw new Error(`llama-server stopped while loading ${model.id}.\n${log.trim().split('\n').slice(-8).join('\n')}`)
      if (await healthy(port)) return port
      await new Promise(resolve => setTimeout(resolve, 300))
    }
  }
  const run = start().then((port) => { lastError = ''; return port }, (error: unknown) => {
    lastError = error instanceof Error ? error.message : String(error)
    if (serverModel?.path === model.path) stopServer()
    throw error
  }).finally(() => { if (loading === run) loading = undefined })
  loading = run
  return run
}

/* ---------------- gateway ---------------- */

// llama-server turns thinking off for reasoning_effort "none" itself; the other levels become a token budget.
const THINKING_BUDGET: Record<string, number> = { minimal: 256, low: 1024, medium: 4096 }

/**
 * Apply a model's settings to one request: the effort level's thinking budget, and with output 0
 * no token cap, so llama.cpp generates until the reply ends or the context is full.
 */
export function prepareRequest(body: Record<string, unknown>, output: number): Record<string, unknown> {
  const next = withThinkingBudget(body)
  if (output !== 0) return next
  const { max_tokens: _a, max_completion_tokens: _b, ...uncapped } = next
  return uncapped
}

/** Translate the composer's effort level into llama-server's per-request thinking budget. */
export function withThinkingBudget(body: Record<string, unknown>): Record<string, unknown> {
  const budget = THINKING_BUDGET[String(body['reasoning_effort'])]
  return budget === undefined || 'thinking_budget_tokens' in body ? body : { ...body, thinking_budget_tokens: budget }
}

let gatewayError = ''

function json(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function startGateway(): import('node:http').Server {
  const gateway = createServer((req, res) => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && /^\/v1\/models\/?$/.test(url)) {
      json(res, 200, { object: 'list', data: listModels().map(m => ({ id: m.id, object: 'model', owned_by: 'local' })) })
      return
    }
    if (req.method !== 'POST' || !url.startsWith('/v1/')) { json(res, 404, { error: { message: 'Not found' } }); return }
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      let body = Buffer.concat(chunks)
      let parsed: Record<string, unknown> | undefined
      try { parsed = JSON.parse(body.toString()) as Record<string, unknown> } catch { /* not JSON: forwarded as is */ }
      const wanted = String(parsed?.['model'] ?? '')
      const models = listModels()
      const model = models.find(m => m.id === wanted) ?? (models.length === 1 ? models[0] : undefined)
      if (model === undefined) { json(res, 404, { error: { message: `No local model named "${wanted}". Add it under Settings → Models → Local models.` } }); return }
      if (parsed !== undefined) body = Buffer.from(JSON.stringify(prepareRequest(parsed, model.output)))
      active++
      clearTimeout(idleTimer)
      let done = false
      const finish = (): void => { if (!done) { done = true; active--; armIdle() } }
      res.on('close', finish)
      ensure(model).then((port) => {
        const upstream = httpRequest({ host: '127.0.0.1', port, path: url, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length } }, (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers)
          answer.pipe(res)
        })
        upstream.on('error', (e) => { if (!res.headersSent) json(res, 502, { error: { message: e.message } }); else res.end() })
        res.on('close', () => { upstream.destroy() })
        upstream.end(body)
      }, (e: unknown) => {
        json(res, 503, { error: { message: e instanceof Error ? e.message : String(e) } })
      })
    })
  })
  gateway.on('error', (e) => { gatewayError = `The local model gateway could not use port ${String(LOCAL_GATEWAY_PORT)}: ${e.message}` })
  gateway.listen(LOCAL_GATEWAY_PORT, '127.0.0.1')
  return gateway
}

/* ---------------- llama.cpp install ---------------- */

let installing = ''

function hasNvidia(): Promise<boolean> {
  return new Promise((resolve) => { execFile('nvidia-smi', ['-L'], { windowsHide: true }, (error) => { resolve(error === null) }) })
}

async function download(url: string, to: string): Promise<void> {
  const res = await fetch(url, { headers: { 'user-agent': 'dsh-desktop' } })
  if (!res.ok || res.body === null) throw new Error(`Download failed (${String(res.status)}): ${url}`)
  const total = Number(res.headers.get('content-length') ?? 0)
  let done = 0
  const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream)
  body.on('data', (c: Buffer) => {
    done += c.length
    if (total > 0) installing = `Downloading ${basename(to)} · ${String(Math.round((done / total) * 100))}%`
  })
  await pipeline(body, createWriteStream(to))
}

function extract(zip: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('tar', ['-xf', zip, '-C', to], { windowsHide: true }, (error) => {
      if (error === null) resolve()
      else reject(error)
    })
  })
}

/** Download the latest llama.cpp release: the CUDA 12 build with its runtime on NVIDIA cards, Vulkan otherwise. */
async function installBackend(): Promise<void> {
  if (process.platform !== 'win32') throw new Error(`Automatic install is Windows-only; put ${SERVER_EXE} in ${BACKEND}`)
  if (installing !== '') return
  installing = 'Finding the latest llama.cpp'
  try {
    const res = await fetch('https://api.github.com/repos/ggml-org/llama.cpp/releases/latest', { headers: { 'user-agent': 'dsh-desktop' } })
    if (!res.ok) throw new Error(`GitHub answered ${String(res.status)}`)
    const assets = (await res.json() as { assets: { name: string; browser_download_url: string }[] }).assets
    const cuda = (await hasNvidia()) ? assets.find(a => /^llama-.*-bin-win-cuda-12[\d.]*-x64\.zip$/.test(a.name)) : undefined
    const version = cuda === undefined ? undefined : /cuda-([\d.]+)-x64/.exec(cuda.name)?.[1]
    const runtime = version === undefined ? undefined : assets.find(a => a.name === `cudart-llama-bin-win-cuda-${version}-x64.zip`)
    const main = cuda ?? assets.find(a => /^llama-.*-bin-win-vulkan-x64\.zip$/.test(a.name))
    if (main === undefined) throw new Error('No Windows build in the latest llama.cpp release')
    stopServer()
    rmSync(BACKEND, { recursive: true, force: true })
    mkdirSync(BACKEND, { recursive: true })
    for (const asset of [main, runtime]) {
      if (asset === undefined) continue
      const zip = join(tmpdir(), asset.name)
      await download(asset.browser_download_url, zip)
      installing = `Unpacking ${asset.name}`
      await extract(zip, BACKEND)
      rmSync(zip, { force: true })
    }
    if (findServer() === undefined) throw new Error(`${SERVER_EXE} was not in the downloaded release`)
    lastError = ''
  } catch (e) {
    lastError = `Installing llama.cpp failed: ${e instanceof Error ? e.message : String(e)}`
    throw e
  } finally {
    installing = ''
  }
}

/* ---------------- IPC ---------------- */

/** Keep only valid settings: a flag line, a context of at least 512, an output of 0 (no cap) or more. */
export function sanitize(input: ModelSettings): ModelSettings {
  const out: ModelSettings = {}
  if (typeof input.flags === 'string' && input.flags.trim() !== DEFAULT_FLAGS) out.flags = input.flags.trim()
  const { context, output } = input
  if (context !== undefined && Number.isInteger(context) && context >= 512 && context !== LOCAL_CONTEXT) out.context = context
  if (output !== undefined && Number.isInteger(output) && output > 0) out.output = output
  return out
}

/** What the Models page shows. */
export interface LocalModelsState {
  backend: boolean
  installing: string
  gateway: string
  gatewayError: string
  context: number
  defaultFlags: string
  loaded: string
  loading: string
  error: string
  models: LocalModel[]
  folders: string[]
  root: string
}

function state(): LocalModelsState {
  return {
    backend: findServer() !== undefined,
    installing,
    gateway: `http://127.0.0.1:${String(LOCAL_GATEWAY_PORT)}/v1`,
    gatewayError,
    context: LOCAL_CONTEXT,
    defaultFlags: DEFAULT_FLAGS,
    loaded: loading === undefined ? serverModel?.id ?? '' : '',
    loading: loading === undefined ? '' : serverModel?.id ?? '',
    error: lastError,
    models: listModels(),
    folders: readConfig().folders,
    root: join(ROOT, 'models'),
  }
}

/**
 * Install the local-model IPC handlers and the gateway; both live for the whole application.
 * @param getWindow - Current application window, the owner of the file dialogs.
 * @param onQuit - Registers cleanup for application quit.
 */
export function installLocalModels(getWindow: () => BrowserWindow | undefined, onQuit: (cleanup: () => void) => void): void {
  mkdirSync(join(ROOT, 'models'), { recursive: true })
  const gateway = startGateway()
  onQuit(() => { stopServer(); gateway.close() })
  const handle = (channel: string, fn: (...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      assertDesktopSender(event, ['app'])
      return fn(...args)
    })
  }
  const pick = async (properties: ('openFile' | 'openDirectory')[]): Promise<string | undefined> => {
    const window = getWindow()
    const options = { properties, filters: properties.includes('openFile') ? [{ name: 'GGUF models', extensions: ['gguf'] }] : [] }
    const { canceled, filePaths } = window === undefined
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(window, options)
    return canceled ? undefined : filePaths[0]
  }
  handle(DESKTOP_IPC.localModelsState, () => state())
  handle(DESKTOP_IPC.localModelsAddFile, async () => {
    const file = await pick(['openFile'])
    if (file !== undefined) { const c = readConfig(); if (!c.files.includes(file)) writeConfig({ ...c, files: [...c.files, file] }) }
    return state()
  })
  handle(DESKTOP_IPC.localModelsAddFolder, async () => {
    const folder = await pick(['openDirectory'])
    if (folder !== undefined) {
      const c = readConfig()
      if (!c.folders.includes(folder)) writeConfig({ ...c, folders: [...c.folders, folder] })
    }
    return state()
  })
  handle(DESKTOP_IPC.localModelsForget, (path) => {
    const c = readConfig()
    writeConfig({ ...c, files: c.files.filter(f => f !== path), folders: c.folders.filter(f => f !== path) })
    return state()
  })
  handle(DESKTOP_IPC.localModelsInstall, async () => { await installBackend(); return state() })
  handle(DESKTOP_IPC.localModelsLoad, async (id) => {
    const model = listModels().find(m => m.id === id)
    if (model === undefined) throw new Error(`No local model named ${String(id)}`)
    await ensure(model)
    armIdle()
    return state()
  })
  handle(DESKTOP_IPC.localModelsUnload, () => { stopServer(); return state() })
  handle(DESKTOP_IPC.localModelsConfigure, (path, settings) => {
    const c = readConfig()
    const rest = Object.fromEntries(Object.entries(c.settings).filter(([key]) => key !== path))
    const own = settings === null || typeof settings !== 'object' ? undefined : sanitize(settings as ModelSettings)
    writeConfig({ ...c, settings: own === undefined || Object.keys(own).length === 0 ? rest : { ...rest, [String(path)]: own } })
    return state()
  })
}
