/**
 * Claude Code accounts on the desktop app. Each account is its own Claude Code login, made here and
 * never imported from the user's normal Claude Code. The card keeps a "Claude" provider pointing at
 * the desktop shell's gateway, which runs Claude Code with DeepSeek Harness's tools only.
 * Renders nothing outside the desktop app.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { IconChevronDownOutlineRegular, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ReactNode } from 'react'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ModelsOperations } from './operations.ts'
import styles from './ModelsSection.module.css'
import css from './LocalModelsCard.module.css'

interface UsageWindow { utilization: number; resets_at: string | null }
interface Account {
  id: string
  email: string
  plan: string
  active: boolean
  loggedOut: boolean
  limited: boolean
  fiveHour?: UsageWindow
  weekly?: UsageWindow
  checkedAt?: number
}
interface Model { id: string; name: string; family: string; context: number; output: number }
interface ClaudeState {
  accounts: Account[]
  models: Model[]
  signingIn: boolean
  signInUrl: string
  autoSwitch: boolean
  notice: string
  gateway: string
  gatewayError: string
  api?: ApiState | undefined
}
interface ApiState {
  on: boolean
  starting: boolean
  url: string
  key: string
  accounts: string[]
  error: string
}
interface ClaudeBridge {
  state(): Promise<ClaudeState>
  login(replaces?: string): Promise<ClaudeState>
  remove(id: string): Promise<ClaudeState>
  activate(id: string): Promise<ClaudeState>
  dismiss(): Promise<ClaudeState>
  code(code: string): Promise<ClaudeState>
  cancel(): Promise<ClaudeState>
  autoSwitch(on: boolean): Promise<ClaudeState>
  open(): Promise<ClaudeState>
  apiStart(): Promise<ClaudeState>
  apiStop(): Promise<ClaudeState>
  apiAccounts(ids: string[]): Promise<ClaudeState>
  apiKey(): Promise<ClaudeState>
}

/** Public API: a Cloudflare link and key that serve Claude from the accounts picked here. */
function PublicApi({ api, accounts, act }: {
  api: ApiState
  accounts: readonly Account[]
  act: (run: () => Promise<ClaudeState>) => void
}): ReactNode {
  const [shown, setShown] = useState(false)
  const [copied, setCopied] = useState('')
  if (bridge === undefined) return null
  const copy = (what: string, text: string): void => {
    void navigator.clipboard.writeText(text).then(() => { setCopied(what); setTimeout(() => { setCopied('') }, 1500) })
  }
  const toggle = (id: string, on: boolean): void => {
    act(() => bridge.apiAccounts(on ? [...api.accounts, id] : api.accounts.filter(a => a !== id)))
  }
  return (
    <div className={css['api']}>
      <div className={css['toggleRow']}>
        <span>
          Public API
          <small>
            An OpenAI-style link anyone with the key can use from anywhere, through Cloudflare. Chats run only on the accounts
            ticked below.
          </small>
        </span>
        {api.starting
          ? <span className={css['spin']} aria-label="Starting" />
          : api.on
            ? <button type="button" className={styles['secondaryButton']} onClick={() => { act(bridge.apiStop) }}>Stop API</button>
            : <button type="button" className={styles['primaryButton']} disabled={api.accounts.length === 0} title={api.accounts.length === 0 ? 'Tick at least one account first' : undefined}
              onClick={() => { act(bridge.apiStart) }}>Start API</button>}
      </div>
      {api.on ? (
        <div className={css['apiRow']}>
          <span className={css['apiLabel']}>Link</span>
          <code className={css['apiValue']}>{api.url}</code>
          <button type="button" className={styles['secondaryButton']} onClick={() => { copy('url', api.url) }}>{copied === 'url' ? 'Copied' : 'Copy'}</button>
        </div>
      ) : null}
      <div className={css['apiRow']}>
        <span className={css['apiLabel']}>API key</span>
        <code className={css['apiValue']}>{shown ? api.key : '•'.repeat(24)}</code>
        <button type="button" className={styles['secondaryButton']} onClick={() => { setShown(v => !v) }}>{shown ? 'Hide' : 'Show'}</button>
        <button type="button" className={styles['secondaryButton']} onClick={() => { copy('key', api.key) }}>{copied === 'key' ? 'Copied' : 'Copy'}</button>
        <button type="button" className={styles['secondaryButton']} title="The old key stops working at once" onClick={() => { act(bridge.apiKey) }}>New key</button>
      </div>
      <fieldset className={css['apiAccounts']}>
        <legend>Accounts the API can use</legend>
        {accounts.length === 0 ? <small>No accounts yet.</small> : accounts.map(a => (
          <label key={a.id}>
            <input type="checkbox" checked={api.accounts.includes(a.id)} onChange={(e) => { toggle(a.id, e.target.checked) }} />
            {a.email || 'Claude account'}
          </label>
        ))}
      </fieldset>
      {api.error === '' ? null : <p role="alert" className={`${styles['error']} ${css['error']}`}>{api.error}</p>}
    </div>
  )
}

const bridge = (globalThis as { __DSH_CLAUDE__?: ClaudeBridge }).__DSH_CLAUDE__
const FOLD_KEY = 'dsh.claudeCode.open'
/** The route id of the provider this card maintains. */
export const CLAUDE_ROUTE = 'claude'
let written = ''

const message = (error: unknown): string => error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error)

function resets(at: string | null): string {
  if (at === null) return ''
  const ms = new Date(at).getTime() - Date.now()
  if (!(ms > 0)) return ''
  const h = Math.floor(ms / 3_600_000)
  return h >= 24 ? ` · resets in ${String(Math.round(h / 24))}d` : ` · resets in ${h > 0 ? `${String(h)}h ` : ''}${String(Math.ceil((ms % 3_600_000) / 60_000))}m`
}

function Meter({ label, window }: { label: string; window: UsageWindow | undefined }): ReactNode {
  if (window === undefined) return null
  const used = Math.max(0, Math.min(100, Math.round(window.utilization)))
  return (
    <div className={css['meter']}>
      <span>{label}</span>
      <span className={css['track']} role="meter" aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} aria-label={`${label} used`}>
        <span className={`${css['fill']} ${used >= 90 ? css['fillHot'] : ''}`} style={{ width: `${String(used)}%` }} />
      </span>
      <small>{used}%{resets(window.resets_at)}</small>
    </div>
  )
}

/**
 * Render the Claude Code card.
 * @param props - the page's Host operations and a reload of the provider list.
 * @returns the card, or nothing outside the desktop app.
 */
export function ClaudeCodeCard({ operations, reload, readOnly }: {
  operations: ModelsOperations
  reload: () => void
  readOnly: boolean
}): ReactNode {
  const [state, setState] = useState<ClaudeState>()
  const [failure, setFailure] = useState('')
  const [code, setCode] = useState('')
  const [open, setOpen] = useState(() => localStorage.getItem(FOLD_KEY) !== '0')
  const mounted = useRef(true)

  // Keep the Claude provider listing exactly the models Claude Code can run.
  const register = useCallback(async (next: ClaudeState): Promise<void> => {
    const key = `v3\n${next.gateway}\n${next.models.map(m => `${m.id} ${String(m.context)} ${String(m.output)}`).join('\n')}`
    if (readOnly || next.models.length === 0 || key === written) return
    written = key
    const profile = {
      displayName: 'Claude',
      api: 'openai-completions',
      baseURL: next.gateway,
      // The gateway signs in with the chosen account; the OpenAI protocol still wants a key to send.
      headers: { Authorization: 'Bearer claude' },
      // Writing one large file can take Claude many minutes without visible output; the default five would cut it off and start over.
      streamIdleTimeoutMs: 3_600_000,
      models: next.models.map(m => ({
        id: m.id, name: m.name, contextWindow: m.context, maxTokens: m.output,
        // Every Claude model reads images.
        input: ['text', 'image'],
        // Claude Code's own effort levels.
        reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
      })),
    }
    const outcome = await operations.writeSettings('llm-pi-ai', [{ op: 'set', path: ['providers', CLAUDE_ROUTE], value: profile as JsonValue }], undefined)
    if (outcome.kind === 'written') reload()
    else { written = ''; setFailure(outcome.message) }
  }, [operations, readOnly, reload])

  const apply = useCallback((next: ClaudeState): void => {
    if (!mounted.current) return
    setState(next)
    void register(next)
  }, [register])

  useEffect(() => {
    mounted.current = true
    if (bridge === undefined) return undefined
    const tick = (): void => { bridge.state().then(apply, (e: unknown) => { if (mounted.current) setFailure(message(e)) }) }
    tick()
    const timer = setInterval(tick, 2000)
    return () => { mounted.current = false; clearInterval(timer) }
  }, [apply])

  const act = useCallback((run: () => Promise<ClaudeState>): void => {
    setFailure('')
    run().then(apply, (e: unknown) => { setFailure(message(e)) })
  }, [apply])
  const setAutoSwitch = useCallback((on: boolean): void => {
    if (bridge !== undefined) act(() => bridge.autoSwitch(on))
  }, [act])
  if (bridge === undefined || state === undefined) return null
  const active = state.accounts.find(a => a.active)
  const error = failure || state.gatewayError

  return (
    <section className={`${styles['rowCard']} ${css['card']}`} aria-label="Claude Code">
      <button type="button" className={css['fold']} aria-expanded={open}
        onClick={() => { setOpen((v) => { localStorage.setItem(FOLD_KEY, v ? '0' : '1'); return !v }) }}>
        <span className={styles['rowName']}>Claude Code</span>
        <span className={css['summary']}>
          {state.accounts.length === 0 ? 'No accounts' : `${String(state.accounts.length)} account${state.accounts.length === 1 ? '' : 's'}`}
          {active === undefined ? '' : ` · ${active.email || 'signed in'}${active.loggedOut ? ' (logged out)' : ''}`}
        </span>
        <IconChevronDownOutlineRegular className={`${css['chevron']} ${open ? css['chevronOpen'] : ''}`} aria-hidden="true" />
      </button>
      <div className={`${css['body']} ${open ? css['bodyOpen'] : ''}`} inert={!open}>
        <div className={css['bodyInner']}>
          <div className={css['head']}>
            <p className={css['note']}>
              Claude models run through Claude Code on your account, with DeepSeek&apos;s tools only. Pick one under <b>Claude</b> in
              the composer. Accounts are signed in here; your normal Claude Code login is not used.
            </p>
            <div className={css['actions']}>
              <button type="button" className={styles['primaryButton']} disabled={state.signingIn} onClick={() => { act(() => bridge.login()) }}>
                {state.signingIn ? 'Signing in…' : 'Add account'}
              </button>
            </div>
          </div>

          <div className={css['toggleRow']}>
            <span>
              Switch accounts automatically
              <small>When the account in use hits its limit, chats move to the next account with usage left.</small>
            </span>
            <Switch checked={state.autoSwitch} label="Switch accounts automatically" onChange={setAutoSwitch} />
          </div>

          {state.api === undefined ? null : <PublicApi api={state.api} accounts={state.accounts} act={act} />}

          {state.signingIn ? (
            <div className={css['signIn']}>
              <p className={css['note']}>
                Sign in in the browser tab that opened. {state.signInUrl === '' ? 'Starting Claude Code…' : 'No tab? '}
                {state.signInUrl === '' ? null : <button type="button" className={css['link']} onClick={() => { act(bridge.open) }}>Open the sign-in page</button>}
              </p>
              <form className={css['codeRow']} onSubmit={(e) => { e.preventDefault(); const c = code; setCode(''); act(() => bridge.code(c)) }}>
                <input className={styles['input']} value={code} placeholder="If the page shows a code, paste it here" spellCheck={false} autoComplete="off"
                  aria-label="Sign-in code" onChange={(e) => { setCode(e.target.value) }} />
                <button type="submit" className={styles['primaryButton']} disabled={code.trim() === ''}>Submit code</button>
                <button type="button" className={styles['secondaryButton']} onClick={() => { setCode(''); act(bridge.cancel) }}>Cancel</button>
              </form>
            </div>
          ) : null}
          {state.notice === '' ? null : (
            <p role="status" className={css['notice']}>
              {state.notice}
              <button type="button" className={css['x']} aria-label="Dismiss" onClick={() => { act(bridge.dismiss) }}>×</button>
            </p>
          )}
          {error === '' ? null : <p role="alert" className={`${styles['error']} ${css['error']}`}>{error}</p>}

          <ul className={css['list']}>
            {state.accounts.length === 0
              ? <li className={css['empty']}>No accounts yet. Add one to use Claude models.</li>
              : state.accounts.map(a => (
                <li key={a.id} className={css['item']}>
                  <div className={`${css['row']} ${a.active ? css['on'] : ''}`}>
                    <div className={css['text']}>
                      <b>{a.email || 'Claude account'}</b>
                      <small>{[a.plan === '' ? '' : `${a.plan.charAt(0).toUpperCase()}${a.plan.slice(1)} plan`, a.checkedAt === undefined ? '' : `usage checked ${new Date(a.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`].filter(Boolean).join(' · ')}</small>
                    </div>
                    {a.loggedOut
                      ? <span className={`${css['badge']} ${css['badgeWarn']}`}>Logged out</span>
                      : a.limited ? <span className={`${css['badge']} ${css['badgeWarn']}`}>Limit reached</span>
                        : a.active ? <span className={css['badge']}>In use</span> : null}
                    {a.loggedOut
                      ? <button type="button" className={styles['primaryButton']} disabled={state.signingIn} onClick={() => { act(() => bridge.login(a.id)) }}>Log in again</button>
                      : a.active ? (a.limited ? <span className={css['badge']}>In use</span> : null) : <button type="button" className={styles['secondaryButton']} onClick={() => { act(() => bridge.activate(a.id)) }}>Use this</button>}
                    <button type="button" className={css['x']} title="Remove account" aria-label={`Remove ${a.email}`} onClick={() => { act(() => bridge.remove(a.id)) }}>×</button>
                  </div>
                  {a.fiveHour === undefined && a.weekly === undefined ? null : (
                    <div className={css['meters']}>
                      <Meter label="5-hour" window={a.fiveHour} />
                      <Meter label="Weekly" window={a.weekly} />
                    </div>
                  )}
                </li>
              ))}
          </ul>
        </div>
      </div>
    </section>
  )
}
