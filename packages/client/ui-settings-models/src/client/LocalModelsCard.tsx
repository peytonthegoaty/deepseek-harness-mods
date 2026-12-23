/**
 * Local models on the desktop app: GGUF files found in the models folder, in
 * folders the user adds, or picked one by one ("browse local", as in Ark).
 * The desktop shell serves them all through one llama.cpp gateway, and this
 * card keeps a "Local" provider pointing at it, so every model shows up in the
 * composer's picker and loads on first use. Renders nothing outside the
 * desktop app, where there is no shell to run llama.cpp.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { IconChevronDownOutlineRegular, IconSettingsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ReactNode } from 'react'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ModelsOperations } from './operations.ts'
import styles from './ModelsSection.module.css'
import css from './LocalModelsCard.module.css'

interface LocalModel { id: string; path: string; size: number; flags: string; context: number; output: number; customized: boolean }
interface ModelSettings { flags?: string; context?: number; output?: number }
interface LocalState {
  backend: boolean
  installing: string
  gateway: string
  gatewayError: string
  context: number
  loaded: string
  loading: string
  error: string
  models: LocalModel[]
  folders: string[]
  root: string
  defaultFlags: string
}
interface LocalBridge {
  state(): Promise<LocalState>
  addFile(): Promise<LocalState>
  addFolder(): Promise<LocalState>
  forget(path: string): Promise<LocalState>
  install(): Promise<LocalState>
  load(id: string): Promise<LocalState>
  unload(): Promise<LocalState>
  configure(path: string, settings: ModelSettings | null): Promise<LocalState>
}

const bridge = (globalThis as { __DSH_LOCAL_MODELS__?: LocalBridge }).__DSH_LOCAL_MODELS__
const FOLD_KEY = 'dsh.localModels.open'

/**
 * Poll the desktop shell's local model state every two seconds.
 * @param apply - receives each state; must be stable.
 * @param onError - receives a failed read.
 * @returns nothing; polling stops on unmount.
 */
function usePolledState(apply: (next: LocalState) => void, onError?: (message: string) => void): void {
  useEffect(() => {
    if (bridge === undefined) return undefined
    let live = true
    const tick = (): void => {
      bridge.state().then((next) => { if (live) apply(next) }, (e: unknown) => { if (live) onError?.(message(e)) })
    }
    tick()
    const timer = setInterval(tick, 2000)
    return () => { live = false; clearInterval(timer) }
  }, [apply, onError])
}

/**
 * The Local provider row's status: which model is in memory, or that none is.
 * @returns the status chip, or nothing outside the desktop app.
 */
export function LocalLoadedStatus(): ReactNode {
  const [state, setState] = useState<LocalState>()
  usePolledState(setState)
  if (state === undefined) return null
  const text = state.loading !== '' ? `Loading ${state.loading}…` : state.loaded !== '' ? `${state.loaded} loaded` : 'No model loaded'
  return (
    <span className={css['status']} title={text}>
      <span className={`${css['dot']} ${state.loaded !== '' ? css['dotOn'] : state.loading !== '' ? css['dotBusy'] : ''}`} aria-hidden="true" />
      {text}
    </span>
  )
}
/** The route id of the provider this card maintains. */
export const LOCAL_ROUTE = 'local'
// The model list last written this session, so the provider is rewritten only when it changes.
let written = ''

const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 2 : 1)} GB`
const message = (error: unknown): string => error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error)

/**
 * Render the local models card.
 * @param props - the page's Host operations and a reload of the provider list.
 * @returns the card, or nothing outside the desktop app.
 */
export function LocalModelsCard({ operations, reload, readOnly }: {
  operations: ModelsOperations
  reload: () => void
  readOnly: boolean
}): ReactNode {
  const [state, setState] = useState<LocalState>()
  const [busy, setBusy] = useState('')
  const [failure, setFailure] = useState('')
  const mounted = useRef(true)
  const [open, setOpen] = useState(() => localStorage.getItem(FOLD_KEY) === '1')
  const [editing, setEditing] = useState('')

  // Keep the Local provider in step with the files found: one model entry per file.
  const register = useCallback(async (next: LocalState): Promise<void> => {
    // The shape version is part of the key, so a profile written by an older build is rewritten.
    const ids = `v3\n${next.models.map(m => `${m.id} ${String(m.context)} ${String(m.output)}`).join('\n')}`
    if (readOnly || next.models.length === 0 || ids === written) return
    written = ids
    const profile = {
      displayName: 'Local',
      api: 'openai-completions',
      baseURL: next.gateway,
      // The gateway needs no key, but the OpenAI protocol refuses to send without one.
      headers: { Authorization: 'Bearer local' },
      models: next.models.map(m => ({
        // Output 0 is uncapped: the gateway drops the request's max_tokens, so the window is only the nominal cap.
        id: m.id, name: m.id, contextWindow: m.context, maxTokens: m.output === 0 ? m.context : Math.min(m.output, m.context),
        // The gateway turns these into llama.cpp thinking budgets; off disables thinking.
        reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high' },
      })),
    }
    const outcome = await operations.writeSettings('llm-pi-ai', [{ op: 'set', path: ['providers', LOCAL_ROUTE], value: profile as JsonValue }], undefined)
    if (outcome.kind === 'written') reload()
    else { written = ''; setFailure(outcome.message) }
  }, [operations, readOnly, reload])

  const apply = useCallback((next: LocalState): void => {
    if (!mounted.current) return
    setState(next)
    void register(next)
  }, [register])

  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  usePolledState(apply, setFailure)

  const act = useCallback((label: string, run: () => Promise<LocalState>): void => {
    setBusy(label)
    setFailure('')
    run().then(apply, (e: unknown) => { setFailure(message(e)) }).finally(() => { if (mounted.current) setBusy('') })
  }, [apply])
  // One handler for every row's settings.
  const configure = useCallback((path: string, settings: ModelSettings | null): void => {
    if (bridge !== undefined) act('configure', () => bridge.configure(path, settings))
  }, [act])
  if (bridge === undefined || state === undefined) return null

  const owned = (path: string): boolean => [state.root, ...state.folders].some(dir => path.toLowerCase().startsWith(dir.toLowerCase()))
  const error = failure || state.error || state.gatewayError

  return (
    <section className={`${styles['rowCard']} ${css['card']}`} aria-label="Local models">
      <button type="button" className={css['fold']} aria-expanded={open}
        onClick={() => { setOpen((v) => { localStorage.setItem(FOLD_KEY, v ? '0' : '1'); return !v }) }}>
        <span className={styles['rowName']}>Local models</span>
        <span className={css['summary']}>
          {`${String(state.models.length)} model${state.models.length === 1 ? '' : 's'}`}
          {state.loaded === '' ? '' : ` · ${state.loaded} loaded`}
        </span>
        <IconChevronDownOutlineRegular className={`${css['chevron']} ${open ? css['chevronOpen'] : ''}`} aria-hidden="true" />
      </button>
      <div className={`${css['body']} ${open ? css['bodyOpen'] : ''}`} inert={!open}>
        <div className={css['bodyInner']}>
          <div className={css['head']}>
            <div>
              <p className={css['note']}>
                GGUF files on this PC, run with llama.cpp. Load a model and it shows under <b>Local</b> in the composer; it
                unloads after 10 idle minutes.
              </p>
            </div>
            <div className={css['actions']}>
              <button type="button" className={styles['secondaryButton']} disabled={busy !== ''} onClick={() => { act('file', bridge.addFile) }}>Browse for a model…</button>
              <button type="button" className={styles['secondaryButton']} disabled={busy !== ''} onClick={() => { act('folder', bridge.addFolder) }}>Add a folder…</button>
            </div>
          </div>

          {!state.backend || state.installing !== '' ? (
            <div className={css['row']}>
              <div className={css['text']}>
                <b>{state.installing === '' ? 'llama.cpp is not installed' : 'Installing llama.cpp'}</b>
                <small>{state.installing || 'Downloads the latest release from github.com/ggml-org/llama.cpp (CUDA on NVIDIA cards, Vulkan otherwise).'}</small>
              </div>
              {state.installing === ''
                ? <button type="button" className={styles['primaryButton']} disabled={busy !== ''} onClick={() => { act('install', bridge.install) }}>Install</button>
                : <span className={css['spin']} aria-hidden="true" />}
            </div>
          ) : null}

          {error === '' ? null : <p role="alert" className={`${styles['error']} ${css['error']}`}>{error}</p>}

          <ul className={css['list']}>
            {state.models.length === 0
              ? <li className={css['empty']}>No models yet. Put .gguf files in {state.root}, or browse for one.</li>
              : state.models.map((m) => {
                const on = state.loaded === m.id
                const starting = state.loading === m.id || busy === m.id
                return (
                  <li key={m.path} className={css['item']}>
                    <div className={`${css['row']} ${on ? css['on'] : ''}`}>
                      <div className={css['text']}>
                        <b>{m.id}</b>
                        <small title={m.path}>{gb(m.size)} · {m.path}</small>
                      </div>
                      {on ? <span className={css['badge']}>Loaded</span> : null}
                      {starting ? <span className={css['spin']} aria-label="Loading" /> : null}
                      {on
                        ? <button type="button" className={styles['secondaryButton']} onClick={() => { act('unload', bridge.unload) }}>Unload</button>
                        : <button type="button" className={styles['secondaryButton']} disabled={!state.backend || starting || busy !== ''} onClick={() => { act(m.id, () => bridge.load(m.id)) }}>Load</button>}
                      <button type="button" className={`${css['gear']} ${editing === m.path ? css['gearOn'] : ''}`} title="Model settings"
                        aria-label={`Settings for ${m.id}`} aria-expanded={editing === m.path}
                        onClick={() => { setEditing(v => v === m.path ? '' : m.path) }}>
                        <IconSettingsOutlineRegular aria-hidden="true" />
                      </button>
                      {owned(m.path) ? null : (
                        <button type="button" className={css['x']} title="Remove from the list" aria-label={`Remove ${m.id}`} onClick={() => { act('forget', () => bridge.forget(m.path)) }}>×</button>
                      )}
                    </div>
                    <div className={`${css['body']} ${editing === m.path ? css['bodyOpen'] : ''}`} inert={editing !== m.path}>
                      <div className={css['bodyInner']}>
                        <SettingsEditor key={`${m.path} ${m.flags} ${String(m.context)} ${String(m.output)}`} model={m} defaultFlags={state.defaultFlags}
                          defaultContext={state.context} loaded={on}
                          save={configure} />
                      </div>
                    </div>
                  </li>
                )
              })}
          </ul>

          {state.folders.length === 0 ? null : (
            <div className={css['folders']}>
              {state.folders.map(folder => (
                <span key={folder} className={css['chip']} title={folder}>
                  {folder}
                  <button type="button" className={css['x']} aria-label={`Stop watching ${folder}`} onClick={() => { act('forget', () => bridge.forget(folder)) }}>×</button>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

/**
 * One model's run settings: context size, output cap (0 for none), and the llama-server flags, Ark's by default.
 * @param props - the model, the defaults, whether it is loaded, and the save action (null resets to defaults).
 * @returns the editor.
 */
function SettingsEditor({ model, defaultFlags, defaultContext, loaded, save }: {
  model: LocalModel
  defaultFlags: string
  defaultContext: number
  loaded: boolean
  save: (path: string, settings: ModelSettings | null) => void
}): ReactNode {
  const [context, setContext] = useState(String(model.context))
  const [output, setOutput] = useState(String(model.output))
  const [flags, setFlags] = useState(model.flags)
  const ctx = Number(context)
  const out = Number(output)
  const invalid = !Number.isInteger(ctx) || ctx < 512 ? 'Context must be a whole number of at least 512.'
    : !Number.isInteger(out) || out < 0 ? 'Max output must be 0 (no limit) or a whole number.' : ''
  const changed = ctx !== model.context || out !== model.output || flags.trim() !== model.flags
  return (
    <div className={css['editor']}>
      <div className={css['fields']}>
        <label className={css['field']}>
          <span>Context (tokens)</span>
          <input className={styles['input']} inputMode="numeric" value={context} onChange={(e) => { setContext(e.target.value.replace(/[^\d]/g, '')) }} />
          <small>Default {String(defaultContext)}</small>
        </label>
        <label className={css['field']}>
          <span>Max output (tokens)</span>
          <input className={styles['input']} inputMode="numeric" value={output} onChange={(e) => { setOutput(e.target.value.replace(/[^\d]/g, '')) }} />
          <small>0 = no limit</small>
        </label>
      </div>
      <label className={css['field']}>
        <span>llama-server flags</span>
        <textarea className={`${styles['input']} ${css['flags']}`} rows={3} spellCheck={false} value={flags} onChange={(e) => { setFlags(e.target.value) }} />
        <small>Model, port, context and vision file are added for you. Defaults are Ark&apos;s.</small>
      </label>
      {invalid === '' ? null : <p className={styles['error']}>{invalid}</p>}
      <div className={css['editorActions']}>
        {loaded && changed ? <small className={css['hint']}>Reloads the model on the next message.</small> : null}
        <button type="button" className={styles['secondaryButton']} disabled={!model.customized && !changed}
          onClick={() => { setContext(String(defaultContext)); setOutput('0'); setFlags(defaultFlags); save(model.path, null) }}>Reset to defaults</button>
        <button type="button" className={styles['primaryButton']} disabled={!changed || invalid !== ''}
          onClick={() => { save(model.path, { context: ctx, output: out, flags: flags.trim() }) }}>Save</button>
      </div>
    </div>
  )
}
