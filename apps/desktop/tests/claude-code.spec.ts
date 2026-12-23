import { describe, expect, it } from 'vitest'
import { decideLogin, family, limitedNow, orderModels, signInUrl } from '../src/claude-accounts.ts'
import { LIMIT_HIT, imagesOf, isToolImages, mcpTools, replay } from '../src/claude-gateway.ts'

describe('Claude Code accounts', () => {
  const accounts = [{ id: '1', email: 'a@x.com' }, { id: '2', email: 'b@x.com' }]
  it('sorts out a finished sign-in', () => {
    expect(decideLogin('', accounts)).toEqual({ outcome: 'cancelled' })
    expect(decideLogin('c@x.com', accounts)).toEqual({ outcome: 'added' })
    expect(decideLogin('A@x.com', accounts)).toEqual({ outcome: 'exists', target: '1' })
    expect(decideLogin('a@x.com', accounts, '1')).toEqual({ outcome: 'relogged', target: '1' })
    expect(decideLogin('b@x.com', accounts, '1')).toEqual({ outcome: 'exists', target: '2' })
    expect(decideLogin('c@x.com', accounts, '1')).toEqual({ outcome: 'swapped', target: '1' })
  })
  it('groups models by family, newest first', () => {
    expect(family('claude-haiku-4-5-20251001')).toBe('Haiku')
    expect(family('claude-3-weird')).toBe('Other')
    const ids = orderModels(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-opus-4-8']
      .map(id => ({ id, name: id, family: family(id), context: 1, output: 1 }))).map(m => m.id)
    expect(ids).toEqual(['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-4-8', 'claude-sonnet-5-5', 'claude-haiku-5-5'])
  })
})

describe('Claude Code limits and sign-in', () => {
  it('knows when an account is out of usage', () => {
    const now = Date.parse('2026-12-15T12:00:00Z')
    expect(limitedNow({}, now)).toBe(false)
    expect(limitedNow({ limitedUntil: now + 1 }, now)).toBe(true)
    expect(limitedNow({ usage: { five_hour: { utilization: 100, resets_at: '2026-12-15T13:00:00Z' } } }, now)).toBe(true)
    expect(limitedNow({ usage: { five_hour: { utilization: 100, resets_at: '2026-12-15T11:00:00Z' } } }, now)).toBe(false)
    expect(limitedNow({ usage: { seven_day: { utilization: 63, resets_at: null } } }, now)).toBe(false)
    expect(LIMIT_HIT.test("You've hit your limit · resets 3pm")).toBe(true)
    expect(LIMIT_HIT.test('Claude AI usage limit reached|1797400000')).toBe(true)
    expect(LIMIT_HIT.test('Not logged in · Please run /login')).toBe(false)
  })
  it('finds the sign-in link in claude auth login output', () => {
    expect(signInUrl("Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?code=true&x=1\nPaste code here if prompted > "))
      .toBe('https://claude.ai/oauth/authorize?code=true&x=1')
    expect(signInUrl('Opening browser to sign in…')).toBe('')
  })
})

describe('Claude gateway', () => {
  it('turns OpenAI tools into MCP tools', () => {
    expect(mcpTools([{ type: 'function', function: { name: 'read', description: 'd', parameters: { type: 'object' } } }, {}]))
      .toEqual([{ name: 'read', description: 'd', inputSchema: { type: 'object' } }])
  })
  it('sends a lone first message as is and replays longer histories', () => {
    expect(replay([{ role: 'system', content: 's' }, { role: 'user', content: 'hi' }])).toBe('hi')
    const text = replay([
      { role: 'user', content: 'read it' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'done' }] },
    ])
    expect(text).toContain('Assistant called tool read with {}')
    expect(text).toContain('Tool result (c1): done')
    expect(text).toContain('Continue from the tool results above.')
  })

  it('turns attached and tool-returned images into Claude image blocks', () => {
    const user = { role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }, { type: 'image_url', image_url: { url: 'https://x.test/a.jpg' } }] }
    expect(imagesOf([{ role: 'system', content: 's' }, user])).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'image', source: { type: 'url', url: 'https://x.test/a.jpg' } },
    ])
    expect(imagesOf([{ role: 'user', content: 'plain' }])).toEqual([])
    expect(isToolImages({ role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }] })).toBe(true)
    expect(isToolImages(user)).toBe(false)
  })
})
