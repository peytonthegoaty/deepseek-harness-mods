// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageEditor, RetryAction } from '../src/client/chat/RerunActions.tsx'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'

const t = ((key: string) => key) as Parameters<typeof RetryAction>[0]['t']
afterEach(cleanup)

describe('retry and edit', () => {
  it('asks again and shows why the Host refused', async () => {
    const rerun = vi.fn(() => Promise.resolve('busy right now'))
    render(<RetryAction rerun={rerun} promptId={'p1' as MessageId} t={t} />)
    fireEvent.click(screen.getByLabelText('message.tryAgain'))
    expect(rerun).toHaveBeenCalledExactlyOnceWith('p1')
    await screen.findByText('busy right now')
  })

  it('sends the edited text on Enter, keeps the editor open on failure and closes on success', async () => {
    const onClose = vi.fn()
    const onSend = vi.fn<(id: string, text?: string) => Promise<string | null>>().mockResolvedValueOnce('refused').mockResolvedValueOnce(null)
    render(<MessageEditor text="old" hasAttachments={false} rerun={onSend} messageId={'m1' as MessageId} onClose={onClose} t={t} />)
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'new' } })
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onSend).toHaveBeenCalledWith('m1', 'new')
    await screen.findByText('refused')
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('message.edit.send'))
    await waitFor(() => { expect(onClose).toHaveBeenCalledOnce() })
  })

  it('does not send an empty message and cancels on Escape', () => {
    const onClose = vi.fn()
    const onSend = vi.fn(() => Promise.resolve(null))
    render(<MessageEditor text="old" hasAttachments={false} rerun={onSend} messageId={'m1' as MessageId} onClose={onClose} t={t} />)
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '  ' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })
})
