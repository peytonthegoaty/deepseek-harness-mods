// Retry and edit: both run a Turn again from its user message.

import { useCallback, useState, type KeyboardEvent } from 'react'
import { Button, IconRefreshOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChatNodeOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import actionCss from './MessageIconActions.module.css'
import css from './RerunActions.module.css'

type Rerun = NonNullable<ChatNodeOwnerProps['rerun']>
type RerunId = Parameters<Rerun>[0]

/**
 * Icon button that asks for the response again.
 * @param props - the rerun call, the prompt to run again, and the Chat translator.
 * @returns the button, with the failure line beside it when the Host refuses.
 */
export function RetryAction({ rerun, promptId, t }: { rerun: Rerun; promptId: RerunId; t: ChatViewSlotProps['t'] }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const retry = (): void => {
    setBusy(true)
    setError(null)
    void rerun(promptId).then((failure) => { setBusy(false); setError(failure) })
  }
  return (
    <>
      <Tooltip label={t('message.tryAgain')} side="bottom">
        <button type="button" className={`${actionCss.action} ${busy ? css.busy : ''}`} aria-label={t('message.tryAgain')} disabled={busy} onClick={retry}>
          <IconRefreshOutlineRegular />
        </button>
      </Tooltip>
      {error !== null && <span className={css.error} role="status">{error}</span>}
    </>
  )
}

/**
 * The message as an editable box. Enter sends, Shift+Enter adds a line, Escape cancels.
 * @param props - current text, whether attachments stay with the message, the send call, and the close callback.
 * @returns the editor.
 */
export function MessageEditor({ text, hasAttachments, rerun, messageId, onClose, t }: {
  text: string
  hasAttachments: boolean
  rerun: Rerun
  messageId: RerunId
  onClose: () => void
  t: ChatViewSlotProps['t']
}) {
  const [draft, setDraft] = useState(text)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const empty = draft.trim() === '' && !hasAttachments
  const send = useCallback((): void => {
    if (busy || empty) return
    setBusy(true)
    setError(null)
    void rerun(messageId, draft).then((failure) => {
      setBusy(false)
      if (failure === null) onClose()
      else setError(failure)
    })
  }, [busy, empty, rerun, messageId, draft, onClose])
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() }
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send() }
  }
  return (
    <div className={css.editor}>
      <textarea
        className={css.input}
        aria-label={t('message.edit')}
        value={draft}
        autoFocus
        disabled={busy}
        onFocus={(event) => { event.target.setSelectionRange(text.length, text.length) }}
        onChange={(event) => { setDraft(event.target.value) }}
        onKeyDown={onKeyDown}
      />
      <div className={css.row}>
        {error !== null && <span className={css.error} role="status">{error}</span>}
        <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>{t('message.edit.cancel')}</Button>
        <Button variant="primary" size="sm" disabled={busy || empty} onClick={send}>{t('message.edit.send')}</Button>
      </div>
    </div>
  )
}
