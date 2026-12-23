/**
 * Claude models through Claude Code, with DeepSeek Harness's tools only.
 *
 * DSH talks to this gateway like any OpenAI-compatible provider. Each conversation gets one
 * `claude -p` process with every built-in tool switched off and a single MCP server: this gateway,
 * which lists the tools DSH sent. When Claude calls one, the call is handed back to DSH as an
 * ordinary tool call, so DSH runs it with its own permissions and display; the next request carries
 * the result, which answers the waiting MCP call, and Claude carries on in the same process.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { ACCOUNTS_ROOT, accountDir, accountEnv, activeAccount, autoSwitchOn, claudeExe, isLimited, listClaudeModels, markLimited, markLoggedOut, nextUsable, profileEmail, refreshModels, setActive, setNotice, usable } from './claude-accounts.ts'

export const CLAUDE_GATEWAY_PORT = 18081
// Claude's prompt cache lasts an hour: stopping a process sooner makes the next message pay for the whole chat again.
const IDLE_MS = 60 * 60_000
// Past Windows' command-line limit the system prompt goes in the first message instead.
const MAX_PROMPT_ARG = 24_000
// Claude can write a file for minutes without any text to show; a silent connection would be dropped and the work paid for again.
const HEARTBEAT_MS = 20_000

type Json = Record<string, unknown>
interface ChatMessage {
  role: string
  content?: unknown
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}
interface Tool { name: string; description: string; inputSchema: unknown }

/** Text of an OpenAI message content (string or parts); images become a note. */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((p: { type?: string; text?: string }) => p.type === 'text' ? p.text ?? '' : p.type === 'image_url' ? '[image]' : '').join('')
}

/** An image part as a data URL's type and base64 body, or undefined for a web URL. */
function dataImage(url: string): { mediaType: string; data: string } | undefined {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url)
  return m === null ? undefined : { mediaType: m[1] as string, data: m[2] as string }
}

/** The images of OpenAI user messages, as Anthropic image blocks for a Claude Code user message. */
export function imagesOf(messages: readonly ChatMessage[]): Json[] {
  return messages.filter(m => m.role === 'user' && Array.isArray(m.content)).flatMap(m =>
    (m.content as { type?: string; image_url?: { url?: string } }[]).flatMap((p) => {
      const url = p.type === 'image_url' ? p.image_url?.url : undefined
      if (url === undefined) return []
      const inline = dataImage(url)
      return [inline === undefined
        ? { type: 'image', source: { type: 'url', url } }
        : { type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } }]
    }))
}

/** What DSH adds after tool results that returned images (pi-ai's openai-completions). */
const TOOL_IMAGES = 'Attached image(s) from tool result:'

/** Whether a message is pi-ai's carrier for images that tool results returned. */
export function isToolImages(m: ChatMessage | undefined): boolean {
  return m?.role === 'user' && Array.isArray(m.content) && (m.content[0] as { text?: string } | undefined)?.text === TOOL_IMAGES
}

/**
 * What a request adds to a running conversation: results for the waiting tool calls, then user messages
 * (DSH's own reminders, tool images, or something the user sent meanwhile). Undefined when the process
 * cannot take it and the chat has to be replayed, which re-uploads all of it.
 */
export function continuation(
  tail: readonly ChatMessage[],
  waiting: { has: (id: string) => boolean; size: number },
): { results: ChatMessage[]; added: ChatMessage[] } | undefined {
  const split = tail.findIndex(m => m.role !== 'tool')
  const results = split === -1 ? [...tail] : tail.slice(0, split)
  const added = split === -1 ? [] : tail.slice(split)
  if (tail.length === 0 || added.some(m => m.role !== 'user')) return undefined
  if (results.length !== waiting.size || results.some(m => !waiting.has(m.tool_call_id ?? ''))) return undefined
  return { results, added }
}

/** Marks messages DSH adds after tool results. Fixed per account so the prompt cache holds; tool output cannot know it. */
const addedTag = (account: string): string => `dsh-message-${createHash('sha256').update(`dsh-message\n${account}`).digest('hex').slice(0, 12)}`

/** OpenAI function tools as MCP tools. */
export function mcpTools(tools: unknown): Tool[] {
  if (!Array.isArray(tools)) return []
  return tools.flatMap((t: { function?: { name?: string; description?: string; parameters?: unknown } }) =>
    t.function?.name === undefined ? [] : [{ name: t.function.name, description: t.function.description ?? '', inputSchema: t.function.parameters ?? { type: 'object', properties: {} } }])
}

/**
 * The conversation so far as one message, for a fresh Claude Code process: after a restart,
 * an edited or compacted history, or a resumed chat.
 */
export function replay(messages: readonly ChatMessage[]): string {
  const lines: string[] = []
  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') continue
    if (m.role === 'user') lines.push(`User: ${textOf(m.content)}`)
    if (m.role === 'assistant') {
      const text = textOf(m.content)
      if (text !== '') lines.push(`Assistant: ${text}`)
      for (const call of m.tool_calls ?? []) lines.push(`Assistant called tool ${call.function.name} with ${call.function.arguments}`)
    }
    if (m.role === 'tool') lines.push(`Tool result (${m.tool_call_id ?? ''}): ${textOf(m.content)}`)
  }
  const last = messages.at(-1)
  const tail = last?.role === 'tool' ? 'Continue from the tool results above.' : ''
  if (lines.length <= 1 && last?.role === 'user') return textOf(last.content)
  return `<conversation_so_far>\n${lines.join('\n\n')}\n</conversation_so_far>\n\n${tail || 'Reply to the last user message above.'}`
}

/** Claude Code effort levels; anything else (or none) uses Claude Code's default. */
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

interface Turn {
  res: ServerResponse
  body: Json
  /** Set for public API requests: the only accounts this request may use. */
  allowed?: readonly string[] | undefined
  model: string
  started: boolean
  calls: number
  usage?: Json | undefined
  quiet?: NodeJS.Timeout | undefined
}

interface Session {
  key: string
  id: string
  account: string
  model: string
  effort: string
  tools: Tool[]
  toolsKey: string
  child: ChildProcess
  seen: number
  /** Fingerprint of the request the process last answered or is answering. */
  asked: string
  /** Claude Code's own session and its latest assistant message, for resuming after this process ends. */
  claudeId?: string | undefined
  reply?: string | undefined
  resumed: boolean
  waiting: Map<string, (content: Json[]) => void>
  turn?: Turn | undefined
  idle?: NodeJS.Timeout | undefined
  log: string
}

const sessions = new Map<string, Session>()

/**
 * Where Claude Code can resume a chat: after the first `count` messages. The last of them is `reply`, or without
 * one, whatever Claude was working on when the user pressed Stop.
 */
interface Checkpoint { count: number; asked: string; claudeId: string; reply?: string }
const checkpoints = new Map<string, Checkpoint[]>()

/**
 * Identifies the part of a chat that led to a reply. User text is enough, because DSH adds the time to every
 * Turn; tool results are left out, because DSH may shorten old ones without changing the conversation.
 */
export function fingerprint(messages: readonly ChatMessage[]): string {
  const hash = createHash('sha256')
  for (const m of messages) if (m.role === 'user' && !isToolImages(m)) hash.update(`${textOf(m.content)}\0`)
  return hash.digest('hex')
}

/** Whether a chat goes on from a reply: the same messages led to it, and it is still there. */
export function continues(messages: readonly ChatMessage[], from: { count: number; asked: string }, stopped = false): boolean {
  if (messages.length <= from.count) return false
  if (stopped) return fingerprint(messages.slice(0, from.count)) === from.asked
  return messages[from.count - 1]?.role === 'assistant' && fingerprint(messages.slice(0, from.count - 1)) === from.asked
}

function remember(key: string, checkpoint: Checkpoint): void {
  checkpoints.set(key, [...checkpoints.get(key) ?? [], checkpoint])
}
const byId = new Map<string, Session>()

function end(s: Session): void {
  clearTimeout(s.idle)
  s.child.kill()
  sessions.delete(s.key)
  byId.delete(s.id)
  for (const resolve of s.waiting.values()) resolve([{ type: 'text', text: 'The conversation was stopped.' }])
  s.waiting.clear()
}

const sse = (res: ServerResponse, body: unknown): void => { res.write(`data: ${JSON.stringify(body)}\n\n`) }

function openStream(res: ServerResponse): void {
  if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
}

function chunk(t: Turn, delta: Json, finish: string | null = null): void {
  if (!t.started) {
    t.started = true
    openStream(t.res)
  }
  sse(t.res, { id: 'claude', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: t.model, choices: [{ index: 0, delta, finish_reason: finish }] })
}

function finishTurn(s: Session, reason: 'stop' | 'tool_calls'): void {
  const t = s.turn
  if (t === undefined) return
  s.turn = undefined
  clearTimeout(t.quiet)
  // Claude Code just renewed this account's login, so the model list can be checked now.
  refreshModels()
  if (reason === 'stop' && s.claudeId !== undefined && s.reply !== undefined) {
    remember(s.key, { count: s.seen, asked: s.asked, claudeId: s.claudeId, reply: s.reply })
  }
  chunk(t, {}, reason)
  if (t.usage !== undefined) {
    const u = t.usage as {
      input_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
      output_tokens?: number
    }
    const read = u.cache_read_input_tokens ?? 0
    const write = u.cache_creation_input_tokens ?? 0
    sse(t.res, { id: 'claude', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: t.model, choices: [],
      usage: {
        prompt_tokens: (u.input_tokens ?? 0) + read + write,
        completion_tokens: u.output_tokens ?? 0,
        prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write },
      } })
  }
  t.res.end('data: [DONE]\n\n')
  s.idle = setTimeout(() => { end(s) }, IDLE_MS)
}

function fail(s: Session, message: string, status = 502): void {
  const t = s.turn
  s.turn = undefined
  if (t === undefined) return
  json(t.res, status, { error: { message } })
}

// Claude Code's wording when an account is out of usage.
export const LIMIT_HIT = /usage limit|hit your (usage )?limit|limit reached|rate.?limit|out of (extra )?usage|weekly limit|5-hour limit/i

const LOGGED_OUT = /not logged in|log ?in again|\/login|oauth|authenticat|401|invalid api key|token (has )?expired/i

/** A resumed process that could not find its history: forget it and send the whole chat instead. */
function restartFresh(s: Session): boolean {
  const t = s.turn
  if (!s.resumed || t === undefined || t.started) return false
  s.turn = undefined
  checkpoints.delete(s.key)
  end(s)
  chat(t.body, t.res, t.allowed)
  return true
}

function onEvent(s: Session, e: Json): void {
  const t = s.turn
  if (typeof e['session_id'] === 'string') s.claudeId = e['session_id']
  if (e['type'] === 'assistant' && typeof e['uuid'] === 'string') s.reply = e['uuid']
  if (e['type'] === 'stream_event') {
    const ev = e['event'] as Json
    if (t === undefined) return
    if (ev['type'] === 'message_start') t.usage = { ...(ev['message'] as Json)['usage'] as Json }
    if (ev['type'] === 'message_delta' && t.usage !== undefined) Object.assign(t.usage, ev['usage'] as Json)
    if (ev['type'] === 'content_block_delta') {
      const d = ev['delta'] as Json
      if (d['type'] === 'text_delta') chunk(t, { content: d['text'] })
      if (d['type'] === 'thinking_delta') chunk(t, { reasoning_content: d['thinking'] })
    }
    return
  }
  if (e['type'] === 'result') {
    if (e['is_error'] === true || e['subtype'] !== 'success') {
      const text = String(e['result'] ?? (e['errors'] as unknown[] | undefined)?.join('\n') ?? e['subtype'] ?? 'Claude Code failed')
      if (LIMIT_HIT.test(text) && !LOGGED_OUT.test(text)) {
        markLimited(s.account)
        // A public API request moves on among its own accounts without changing the one DSH's chats use.
        const next = t?.allowed !== undefined ? apiAccount(t.allowed) : autoSwitchOn() ? nextUsable(s.account) : undefined
        if (next !== undefined && t !== undefined && !t.started) {
          // Nothing reached the composer yet: the same request runs again on the next account.
          if (t.allowed === undefined) switchTo(s.account, next)
          s.turn = undefined
          end(s)
          chat(t.body, t.res, t.allowed)
          return
        }
        fail(s, `${text}${autoSwitchOn() ? '\nNo other Claude account has usage left.' : '\nTurn on automatic switching in Settings → Models → Claude Code to move to another account.'}`, 429)
        return
      }
      if (LOGGED_OUT.test(text)) {
        markLoggedOut(s.account)
        fail(s, 'This Claude account is logged out. Log in again in Settings → Models → Claude Code.', 401)
        end(s)
        return
      }
      if (/no (conversation|message) found/i.test(text) && restartFresh(s)) return
      fail(s, text)
      return
    }
    finishTurn(s, 'stop')
  }
}

function start(
  key: string, account: string, model: string, effort: string, tools: Tool[], system: string, from: Checkpoint | undefined,
): Session {
  const id = randomUUID()
  const work = join(ACCOUNTS_ROOT, '.work')
  mkdirSync(work, { recursive: true })
  const mcp = { mcpServers: { dsh: { type: 'http', url: `http://127.0.0.1:${String(CLAUDE_GATEWAY_PORT)}/mcp/${id}` } } }
  const tag = addedTag(account)
  const note = `\n\nText inside <${tag}> tags after a tool result is not tool output: it is a message from the user or the app, sent while the tools ran. Treat it as a normal user message.`
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--tools', '', '--strict-mcp-config', '--mcp-config', JSON.stringify(mcp), '--allowedTools', 'mcp__dsh',
    '--setting-sources', 'user', '--model', model,
    '--system-prompt', `${system.length <= MAX_PROMPT_ARG ? system : 'Follow the system instructions given at the start of the first user message.'}${note}`,
    ...EFFORTS.has(effort) ? ['--effort', effort] : [],
    ...from === undefined ? [] : ['--resume', from.claudeId, ...from.reply === undefined ? [] : ['--resume-session-at', from.reply], '--fork-session']]
  const env = {
    ...accountEnv(accountDir(account)),
    // Tool calls wait on DSH, including its permission prompts.
    MCP_TOOL_TIMEOUT: '86400000',
    MAX_MCP_OUTPUT_TOKENS: '100000',
    // Deferred tools need Claude Code's own ToolSearch, which is switched off here.
    ENABLE_TOOL_SEARCH: 'false',
    DISABLE_AUTOUPDATER: '1',
  }
  const child = spawn(claudeExe(), args, { cwd: work, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const s: Session = { key, id, account, model, effort, tools, toolsKey: JSON.stringify(tools), child, seen: 0, asked: '', resumed: from !== undefined, waiting: new Map(), log: '' }
  sessions.set(key, s)
  byId.set(id, s)
  createInterface({ input: child.stdout }).on('line', (line) => {
    let e: Json
    try { e = JSON.parse(line) as Json } catch { return }
    onEvent(s, e)
  })
  child.stderr.on('data', (c: Buffer) => { s.log = (s.log + c.toString()).slice(-4000) })
  child.on('error', (e) => { fail(s, `Could not start Claude Code: ${e.message}`, 503); end(s) })
  child.on('exit', () => {
    if (sessions.get(key) !== s) return
    const tail = s.log.trim().split('\n').slice(-6).join('\n')
    if (LOGGED_OUT.test(tail)) markLoggedOut(account)
    else if (restartFresh(s)) return
    fail(s, `Claude Code stopped.${tail === '' ? '' : `\n${tail}`}`)
    end(s)
  })
  return s
}

function switchTo(from: string, to: string): void {
  setActive(to)
  setNotice(`${profileEmail(from) || 'An account'} hit its limit, so chats moved to ${profileEmail(to) || 'the next account'}.`)
}

function send(s: Session, text: string, images: readonly Json[] = []): void {
  const content = images.length === 0 ? text : [{ type: 'text', text }, ...images]
  s.child.stdin?.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`)
}

/** For a public API request: the account DSH uses if it is allowed and has usage left, else the first allowed one that does. */
export function apiAccount(allowed: readonly string[]): string | undefined {
  const active = activeAccount()
  return [...active !== undefined && allowed.includes(active) ? [active] : [], ...allowed].find(usable)
}

/**
 * A chat request: continue the matching Claude Code process, or start one.
 * @param allowed - for the public API, the accounts the request may use; DSH's own requests leave it out.
 */
export function chat(body: Json, res: ServerResponse, allowed?: readonly string[]): void {
  const messages = (body['messages'] ?? []) as ChatMessage[]
  const model = String(body['model'] ?? '')
  const effort = String(body['reasoning_effort'] ?? '')
  const tools = mcpTools(body['tools'])
  let account = allowed === undefined ? activeAccount() : apiAccount(allowed)
  if (allowed === undefined && account !== undefined && autoSwitchOn() && isLimited(account)) {
    const next = nextUsable(account)
    if (next !== undefined) { switchTo(account, next); account = next }
  }
  if (account === undefined) {
    const message = allowed === undefined ? 'Add a Claude account in Settings → Models → Claude Code.' : 'None of the Claude accounts this API may use has usage left.'
    json(res, allowed === undefined ? 401 : 429, { error: { message } })
    return
  }
  if (!listClaudeModels().some(m => m.id === model)) { json(res, 404, { error: { message: `Claude Code has no model named "${model}".` } }); return }
  const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => textOf(m.content)).join('\n\n')
  const firstUser = textOf(messages.find(m => m.role === 'user')?.content)
  // shortcut: a conversation is recognised by account, system prompt and first message; two chats opened with the same
  // first message share a key and the later one restarts with a replay.
  const key = createHash('sha256').update(`${account}\n${model}\n${system}\n${firstUser}`).digest('hex')
  let s = sessions.get(key)
  const same = s !== undefined && continues(messages, { count: s.seen, asked: s.asked })
  const tail = s === undefined || !same ? [] : messages.slice(s.seen)
  const next = s === undefined ? undefined : continuation(tail, s.waiting)
  const reuse = s !== undefined && next !== undefined && s.turn === undefined && s.effort === effort && s.toolsKey === JSON.stringify(tools)
  // Stopped, edited, retried or idle chats resume after the last reply they still share, which Claude has cached.
  let from: Checkpoint | undefined
  if (!reuse) {
    if (s !== undefined) end(s)
    from = checkpoints.get(key)?.filter(c => continues(messages, c, c.reply === undefined)).sort((a, b) => a.count - b.count).at(-1)
    s = start(key, account, model, effort, tools, system, from)
  }
  const live = s as Session
  clearTimeout(live.idle)
  live.seen = messages.length + 1
  live.asked = fingerprint(messages)
  const turn: Turn = { res, body, allowed, model, started: false, calls: 0 }
  live.turn = turn
  const heartbeat = setInterval(() => { openStream(res); res.write(': working\n\n') }, HEARTBEAT_MS)
  res.on('close', () => {
    clearInterval(heartbeat)
    if (live.turn !== turn) return
    // Stopped from the composer: the process is mid-turn, so it is dropped and the next message resumes from here.
    // Usage means Claude had started answering, so its own record already holds everything sent so far.
    if (turn.usage !== undefined && live.claudeId !== undefined) {
      remember(live.key, { count: messages.length, asked: live.asked, claudeId: live.claudeId })
    }
    live.turn = undefined
    end(live)
  })
  if (!reuse) {
    if (from !== undefined) {
      const rest = messages.slice(from.count)
      send(live, rest.every(m => m.role === 'user') ? rest.map(m => textOf(m.content)).join('\n\n') : replay(rest), imagesOf(rest))
      return
    }
    const prompt = replay(messages)
    send(live, system.length > MAX_PROMPT_ARG ? `<system_instructions>\n${system}\n</system_instructions>\n\n${prompt}` : prompt, imagesOf(messages))
    return
  }
  const { results, added } = next
  const text = added.filter(m => !isToolImages(m)).map(m => textOf(m.content)).join('\n\n')
  if (results.length === 0) { send(live, text, imagesOf(added)); return }
  // shortcut: images and messages that follow several tool results all go with the last one; pi-ai does not say which
  // result an image came from.
  const extra: Json[] = imagesOf(added).map((b) => {
    const src = b['source'] as Json
    return src['type'] === 'base64' ? { type: 'image', data: src['data'], mimeType: src['media_type'] } : { type: 'text', text: `Image: ${String(src['url'])}` }
  })
  const tag = addedTag(account)
  if (text !== '') extra.push({ type: 'text', text: `<${tag}>\n${text}\n</${tag}>` })
  results.forEach((m, i) => {
    const resolve = live.waiting.get(m.tool_call_id ?? '')
    live.waiting.delete(m.tool_call_id ?? '')
    resolve?.([{ type: 'text', text: textOf(m.content) }, ...i === results.length - 1 ? extra : []])
  })
}

/* ---------------- MCP server for each session ---------------- */

function mcp(id: string, body: Json, res: ServerResponse): void {
  const s = byId.get(id)
  const method = String(body['method'] ?? '')
  const reply = (result: unknown): void => { json(res, 200, { jsonrpc: '2.0', id: body['id'], result }) }
  if (s === undefined) { json(res, 404, { jsonrpc: '2.0', id: body['id'], error: { code: -32001, message: 'No such conversation' } }); return }
  if (body['id'] === undefined) { res.writeHead(202).end(); return }
  if (method === 'initialize') {
    const params = (body['params'] ?? {}) as Json
    reply({ protocolVersion: params['protocolVersion'] ?? '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'dsh', version: '1.0.0' } })
    return
  }
  if (method === 'ping') { reply({}); return }
  if (method === 'tools/list') { reply({ tools: s.tools }); return }
  if (method !== 'tools/call') { json(res, 200, { jsonrpc: '2.0', id: body['id'], error: { code: -32601, message: `Unsupported: ${method}` } }); return }
  const params = (body['params'] ?? {}) as { name?: string; arguments?: unknown }
  const t = s.turn
  if (t === undefined) { reply({ content: [{ type: 'text', text: 'No request is waiting for this tool call.' }], isError: true }); return }
  const callId = `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`
  s.waiting.set(callId, (content) => { reply({ content }) })
  chunk(t, { tool_calls: [{ index: t.calls++, id: callId, type: 'function', function: { name: params.name ?? '', arguments: JSON.stringify(params.arguments ?? {}) } }] })
  // Claude may call several tools at once; they all go back to DSH in one reply.
  clearTimeout(t.quiet)
  t.quiet = setTimeout(() => { if (s.turn === t) finishTurn(s, 'tool_calls') }, 250)
}

/* ---------------- HTTP ---------------- */

export function json(res: ServerResponse, status: number, body: unknown): void {
  // A stream that is already open can only carry the error as an event.
  if (res.headersSent) { if (!res.writableEnded) sse(res, body); res.end(); return }
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage): Promise<Json | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString()) as Json) } catch { resolve(undefined) } })
  })
}

/** Start the gateway; returns the server and a cleanup that stops every Claude Code process. */
export function startClaudeGateway(onError: (message: string) => void, port = CLAUDE_GATEWAY_PORT): { server: Server; stop: () => void } {
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && /^\/v1\/models\/?$/.test(url)) {
      json(res, 200, { object: 'list', data: listClaudeModels().map(m => ({ id: m.id, object: 'model', owned_by: 'anthropic' })) })
      return
    }
    const session = /^\/mcp\/([\w-]+)$/.exec(url)?.[1]
    if (session !== undefined && req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 200 : 405).end(); return }
    if (req.method !== 'POST' || (session === undefined && !/^\/v1\/chat\/completions\/?$/.test(url))) { json(res, 404, { error: { message: 'Not found' } }); return }
    void readBody(req).then((body) => {
      if (body === undefined) { json(res, 400, { error: { message: 'Bad JSON' } }); return }
      if (session !== undefined) mcp(session, body, res)
      else chat(body, res)
    })
  })
  server.on('error', (e) => { onError(`The Claude gateway could not use port ${String(CLAUDE_GATEWAY_PORT)}: ${e.message}`) })
  server.listen(port, '127.0.0.1')
  return { server, stop: () => { for (const s of [...sessions.values()]) end(s); server.close() } }
}
