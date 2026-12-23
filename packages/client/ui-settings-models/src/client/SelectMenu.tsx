/**
 * A drop-in replacement for the native `<select>` on the Models page: the same
 * field look, but the list is the app's own animated menu (checkmark on the
 * current choice, search once the list is long) instead of the OS popup.
 */

import { useCallback, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './SelectMenu.module.css'

// Menu ids must be non-empty; the prefix lets '' stay a real choice.
const ID = 'v:'

/** One choice: the stored value and the text shown for it. */
export interface SelectChoice {
  readonly value: string
  readonly label: string
}

/**
 * Render a select-like field that opens a custom menu.
 * @param props - current value, choices, change callback, and field attributes;
 *   `tag` comes back as the callback's second argument, so rows of a list can share one handler.
 * @returns the field and its menu.
 */
export function SelectMenu({ value, options, onChange, tag = '', disabled, className, ...aria }: {
  value: string
  options: readonly SelectChoice[]
  onChange: (value: string, tag: string) => void
  tag?: string | undefined
  disabled?: boolean | undefined
  className?: string | undefined
  'aria-label'?: string | undefined
  'aria-labelledby'?: string | undefined
  'aria-describedby'?: string | undefined
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => { setOpen(false); setQuery('') }, [])
  const select = useCallback((id: string) => {
    trigger.current?.focus({ preventScroll: true })
    close()
    onChange(id.slice(ID.length), tag)
  }, [close, onChange, tag])
  const q = query.trim().toLowerCase()
  const items = options
    .filter(o => q === '' || o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q))
    .map(o => ({ id: ID + o.value, label: o.label }))
  const anchor = (
    <button ref={trigger} type="button" className={`${className ?? ''} ${css['trigger']}`} disabled={disabled}
      aria-haspopup="menu" aria-expanded={open} {...aria}
      onClick={() => { setOpen(v => !v) }}>
      {options.find(o => o.value === value)?.label ?? ''}
    </button>
  )
  return (
    <Menu open={open} onClose={close} anchor={anchor} items={items} selectedId={ID + value}
      onSelect={select}
      portal autoFocus maxVisibleRows={8} className={css['root']} listClassName={css['list']}
      search={options.length > 8 ? { label: 'Search', value: query, onChange: setQuery, emptyMessage: 'No matches' } : undefined} />
  )
}
