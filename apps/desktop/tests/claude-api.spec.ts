import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Account files live in memory and Claude Code is a fake process, so nothing here touches real logins.
const fake = vi.hoisted(() => ({ files: new Map<string, unknown>(), spawned: [] as string[], limited: new Set<string>() }))

vi.mock('node:child_process', async original => ({
  ...await original<object>(),
  spawn: (_exe: string, _args: string[], options: { env: Record<string, string> }) => {
    fake.spawned.push(options.env['CLAUDE_CONFIG_DIR'] ?? '')
    const pipes = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }
    return Object.assign(new EventEmitter(), { ...pipes, kill: () => true })
  },
}))
vi.mock('../src/claude-accounts.ts', async original => ({
  ...await original<object>(),
  readJson: (file: string, fallback: unknown) => fake.files.get(file) ?? fallback,
  writeJson: (file: string, value: unknown) => { fake.files.set(file, value) },
  listAccounts: () => [{ id: '1' }, { id: '2' }, { id: '3' }],
  activeAccount: () => '1',
  usable: (id: string) => !fake.limited.has(id),
  listClaudeModels: () => [{ id: 'm', context: 1000 }],
  refreshModels: () => {},
}))

const api = await import('../src/claude-api.ts')
const { apiAccount } = await import('../src/claude-gateway.ts')

describe('Claude public API', () => {
  let server: Server
  let base = ''
  beforeAll(async () => {
    server = createServer(api.handle)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  })
  afterAll(() => { server.close() })
  beforeEach(() => { fake.spawned.length = 0; fake.limited.clear() })

  const key = (): string => api.apiState().key
  const call = (path: string, auth?: string, body?: unknown) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: auth === undefined ? {} : { authorization: `Bearer ${auth}` },
    ...body === undefined ? {} : { body: JSON.stringify(body) },
    signal: AbortSignal.timeout(3000),
  })

  it('makes a long random key and compares it whole', () => {
    expect(key()).toMatch(/^dsh-[0-9a-f]{64}$/)
    expect(api.keyMatches(`Bearer ${key()}`, key())).toBe(true)
    expect(api.keyMatches(`Bearer ${key().slice(0, -1)}`, key())).toBe(false)
    expect(api.keyMatches(undefined, key())).toBe(false)
  })

  it('refuses requests without the key and serves only models and chat', async () => {
    expect((await call('/v1/models')).status).toBe(401)
    expect((await call('/v1/models', 'dsh-wrong')).status).toBe(401)
    const models = await call('/v1/models', key())
    expect(await models.json()).toEqual({ object: 'list', data: [{ id: 'm', object: 'model', owned_by: 'anthropic', context_length: 1000 }] })
    expect((await call('/mcp/abc', key(), {})).status).toBe(404)
  })

  it('needs at least one account, keeps only known ones, and chats on an allowed account', async () => {
    api.setApiAccounts([])
    expect((await call('/v1/chat/completions', key(), { model: 'm', messages: [] })).status).toBe(403)
    api.setApiAccounts(['2', 'nope'])
    expect(api.apiState().accounts).toEqual(['2'])
    const res = call('/v1/chat/completions', key(), { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }).catch(() => undefined)
    await vi.waitFor(() => { expect(fake.spawned).toHaveLength(1) })
    // The active account (1) is not allowed, so the chat runs on account 2.
    expect(fake.spawned[0]).toMatch(/[\\/]2$/)
    void res
  })

  it('a new key replaces the old one at once', async () => {
    const old = key()
    api.newApiKey()
    expect(key()).not.toBe(old)
    expect((await call('/v1/models', old)).status).toBe(401)
    expect((await call('/v1/models', key())).status).toBe(200)
  })

  it('picks the account DSH uses when allowed, else the first allowed one with usage left', () => {
    expect(apiAccount(['2', '1'])).toBe('1')
    expect(apiAccount(['3', '2'])).toBe('3')
    fake.limited.add('3')
    expect(apiAccount(['3', '2'])).toBe('2')
    fake.limited.add('2')
    expect(apiAccount(['3', '2'])).toBeUndefined()
  })
})
