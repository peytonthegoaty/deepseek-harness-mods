import { expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ dialog: {}, ipcMain: {} }))
const { isModelFile } = await import('../src/local-models.ts')

it('lists model files but not vision projectors or later parts of split models', () => {
  expect(isModelFile('Qwen3.5-0.8B-Q4_K_M.gguf')).toBe(true)
  expect(isModelFile('model.GGUF')).toBe(true)
  expect(isModelFile('big-00001-of-00003.gguf')).toBe(true)
  expect(isModelFile('big-00002-of-00003.gguf')).toBe(false)
  expect(isModelFile('mmproj-F16.gguf')).toBe(false)
  expect(isModelFile('notes.txt')).toBe(false)
})

it('sizes a split model as all of its parts', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { modelBytes } = await import('../src/local-models.ts')
  const dir = mkdtempSync(join(tmpdir(), 'gguf-'))
  writeFileSync(join(dir, 'm-00001-of-00002.gguf'), 'abc')
  writeFileSync(join(dir, 'm-00002-of-00002.gguf'), 'defgh')
  expect(modelBytes({ path: join(dir, 'm-00001-of-00002.gguf'), size: 3 })).toBe(8)
  expect(modelBytes({ path: join(dir, 'x.gguf'), size: 7 })).toBe(7)
})

it('turns an effort level into a llama.cpp thinking budget', async () => {
  const { withThinkingBudget } = await import('../src/local-models.ts')
  expect(withThinkingBudget({ reasoning_effort: 'low' })).toEqual({ reasoning_effort: 'low', thinking_budget_tokens: 1024 })
  expect(withThinkingBudget({ reasoning_effort: 'high' })).toEqual({ reasoning_effort: 'high' })
  expect(withThinkingBudget({ reasoning_effort: 'none' })).toEqual({ reasoning_effort: 'none' })
  expect(withThinkingBudget({ messages: [] })).toEqual({ messages: [] })
})

it('splits flags, keeps quoted values whole, and lifts the output cap at 0', async () => {
  const { splitFlags, prepareRequest, sanitize, DEFAULT_FLAGS } = await import('../src/local-models.ts')
  expect(splitFlags('-c 4096  --chat-template-file "C:/my templates/t.jinja" -fa on')).toEqual(['-c', '4096', '--chat-template-file', 'C:/my templates/t.jinja', '-fa', 'on'])
  expect(prepareRequest({ max_tokens: 8192, max_completion_tokens: 8192, reasoning_effort: 'low' }, 0)).toEqual({ reasoning_effort: 'low', thinking_budget_tokens: 1024 })
  expect(prepareRequest({ max_tokens: 8192 }, 2048)).toEqual({ max_tokens: 8192 })
  expect(sanitize({ flags: ` ${DEFAULT_FLAGS} `, context: 100, output: -1 })).toEqual({})
  expect(sanitize({ flags: '-ngl 99', context: 65536, output: 4096 })).toEqual({ flags: '-ngl 99', context: 65536, output: 4096 })
})
