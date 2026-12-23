import { EventEmitter } from 'node:events'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Json = Record<string, unknown>
const fake = vi.hoisted(() => ({ children: [] as { args: string[]; sent: string[]; emit: (e: unknown) => void }[] }))

vi.mock('node:child_process', async original => ({
  ...await original<object>(),
  spawn: (_exe: string, args: string[]) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const child = { args, sent: [] as string[], emit: (e: unknown) => { stdout.write(`${JSON.stringify(e)}\n`) } }
    stdin.on('data', (c: Buffer) => child.sent.push(c.toString()))
    fake.children.push(child)
    return Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => true })
  },
}))
vi.mock('../src/claude-accounts.ts', async original => ({
  ...await original<object>(),
  activeAccount: () => '1', autoSwitchOn: () => false, listClaudeModels: () => [{ id: 'm' }],
}))

const { startClaudeGateway } = await import('../src/claude-gateway.ts')

describe('Claude gateway', () => {
  let gateway: ReturnType<typeof startClaudeGateway>
  let base = ''
  beforeAll(async () => {
    gateway = startClaudeGateway(() => {}, 0)
    await new Promise(r => gateway.server.once('listening', r))
    base = `http://127.0.0.1:${String((gateway.server.address() as AddressInfo).port)}`
  })
  afterAll(() => { gateway.stop() })
  beforeEach(() => { fake.children.length = 0 })

  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', body: JSON.stringify(body) }).then(r => r.text())
  const chat = (messages: Json[]) => post('/v1/chat/completions', { model: 'm', messages, tools: [{ function: { name: 'look' } }] })
  const user = (content: string): Json => ({ role: 'user', content })
  const time = user('<system-reminder>Time sampled</system-reminder>')
  const done = { type: 'result', subtype: 'success' }

  it('keeps one process when DSH adds reminders after a message', async () => {
    const history: Json[] = [user('first chat'), time]
    const one = chat(history)
    await vi.waitFor(() => { expect(fake.children[0]?.sent.length).toBe(1) })
    fake.children[0]?.emit(done)
    await one
    const two = chat([...history, { role: 'assistant', content: 'ok' }, user('second message'), time])
    await vi.waitFor(() => { expect(fake.children[0]?.sent.length).toBe(2) })
    expect(fake.children[0]?.sent[1]).toContain('second message')
    expect(fake.children[0]?.sent[1]).toContain('Time sampled')
    expect(fake.children[0]?.sent[1]).not.toContain('first chat')
    fake.children[0]?.emit(done)
    await two
    expect(fake.children).toHaveLength(1)
  })

  it('answers a waiting tool call with its result, images and a message sent meanwhile', async () => {
    const history: Json[] = [user('second chat')]
    const one = chat(history)
    await vi.waitFor(() => { expect(fake.children[0]?.sent.length).toBe(1) })
    const args = fake.children[0]?.args ?? []
    const mcpPath = /\/mcp\/[\w-]+/.exec(args[args.indexOf('--mcp-config') + 1] ?? '')?.[0] ?? ''
    const call = post(mcpPath, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look', arguments: {} } })
    const id = /call_\w+/.exec(await one)?.[0] ?? ''
    const two = chat([...history, { role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'look', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: id, content: 'a cat' },
      { role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
      user('use blue instead'), time])
    const content = (JSON.parse(await call) as { result: { content: { type: string; text?: string }[] } }).result.content
    expect(content.map(c => c.type)).toEqual(['text', 'image', 'text'])
    expect(content[0]?.text).toBe('a cat')
    const tag = /<(dsh-message-\w+)>/.exec(content[2]?.text ?? '')?.[1] ?? 'missing'
    expect(content[2]?.text).toContain('use blue instead')
    expect(args[args.indexOf('--system-prompt') + 1]).toContain(tag)
    fake.children[0]?.emit(done)
    await two
    expect(fake.children).toHaveLength(1)
  })

  it('resumes after the last shared reply when a message is retried or edited', async () => {
    const reply = (n: number): void => {
      const child = fake.children[n]
      child?.emit({ type: 'assistant', uuid: `reply-${String(n)}`, session_id: `claude-${String(n)}` })
      child?.emit(done)
    }
    const first: Json[] = [user('fourth chat')]
    const one = chat(first)
    await vi.waitFor(() => { expect(fake.children[0]?.sent.length).toBe(1) })
    reply(0)
    await one
    const base = [...first, { role: 'assistant', content: 'hello' }]
    const two = chat([...base, user('original question'), time])
    await vi.waitFor(() => { expect(fake.children[0]?.sent.length).toBe(2) })
    reply(0)
    await two
    const three = chat([...base, user('edited question'), time])
    await vi.waitFor(() => { expect(fake.children[1]?.sent.length).toBe(1) })
    const args = fake.children[1]?.args ?? []
    expect(args.slice(args.indexOf('--resume'))).toEqual(['--resume', 'claude-0', '--resume-session-at', 'reply-0', '--fork-session'])
    expect(fake.children[1]?.sent[0]).toContain('edited question')
    expect(fake.children[1]?.sent[0]).not.toContain('fourth chat')
    reply(1)
    await three
    // The chat the edit replaced still has its own history, not the edited one.
    const four = chat([...base, user('original question'), time, { role: 'assistant', content: 'answer' }, user('go on')])
    await vi.waitFor(() => { expect(fake.children[2]?.sent.length).toBe(1) })
    expect(fake.children[2]?.args).toContain('claude-0')
    expect(fake.children[2]?.sent[0]).toContain('go on')
    reply(2)
    await four
  })

  it('resumes where Claude was after Stop instead of sending the chat again', async () => {
    const asked: Json[] = [user('fifth chat'), time]
    const stop = new AbortController()
    const one = fetch(`${base}/v1/chat/completions`, { method: 'POST', signal: stop.signal, body: JSON.stringify({ model: 'm', messages: asked, tools: [{ function: { name: 'look' } }] }) }).then(r => r.text()).catch(() => 'stopped')
    await vi.waitFor(() => { expect(fake.children[0]?.sent.length).toBe(1) })
    fake.children[0]?.emit({ type: 'system', session_id: 'claude-stopped' })
    fake.children[0]?.emit({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1 } } } })
    fake.children[0]?.emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'wor' } } })
    await new Promise(r => setTimeout(r, 50))
    stop.abort()
    expect(await one).toBe('stopped')
    await new Promise(r => setTimeout(r, 50))
    const two = chat([...asked, user('do it differently')])
    await vi.waitFor(() => { expect(fake.children[1]?.sent.length).toBe(1) })
    const args = fake.children[1]?.args ?? []
    expect(args.slice(args.indexOf('--resume'))).toEqual(['--resume', 'claude-stopped', '--fork-session'])
    expect(fake.children[1]?.sent[0]).toContain('do it differently')
    expect(fake.children[1]?.sent[0]).not.toContain('fifth chat')
    fake.children[1]?.emit(done)
    await two
  })

  it('keeps a silent connection alive and still reports a later error', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const one = chat([user('sixth chat')])
      await vi.waitFor(() => { expect(fake.children[0]?.sent.length).toBe(1) })
      vi.advanceTimersByTime(45_000)
      fake.children[0]?.emit({ type: 'result', subtype: 'error', is_error: true, result: 'it broke' })
      const body = await one
      expect(body.match(/: working/g)).toHaveLength(2)
      expect(body).toContain('it broke')
    } finally { vi.useRealTimers() }
  })

  it('starts again when the history was rewritten', async () => {
    const one = chat([user('third chat')])
    await vi.waitFor(() => { expect(fake.children[0]?.sent.length).toBe(1) })
    fake.children[0]?.emit(done)
    await one
    const two = chat([user('third chat'), { role: 'assistant', content: 'ok' }, { role: 'assistant', content: 'more' }, user('next')])
    await vi.waitFor(() => { expect(fake.children[1]?.sent.length).toBe(1) })
    fake.children[1]?.emit(done)
    await two
  })
})
