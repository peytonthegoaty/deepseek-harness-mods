/**
 * The desktop app's loaded local model, so the picker offers only what is in memory under "Local".
 * Outside the desktop app there is no bridge and the picker is left unfiltered.
 */
import { useEffect, useState } from 'react'

/** The provider route the desktop app's Claude Code gateway is registered under. */
export const CLAUDE_ROUTE = 'claude'
const FAMILIES = ['Fable', 'Mythos', 'Opus', 'Sonnet', 'Haiku']

/**
 * Split Claude models into families, in family order, keeping each family's model order.
 * @param models - the Claude provider's models.
 * @returns [family, models] pairs; ids naming no known family go under "Other", last.
 */
export function claudeFamilies<T extends { readonly id: string }>(models: readonly T[]): [string, T[]][] {
  const of = (id: string): string => FAMILIES.find(f => id.toLowerCase().includes(f.toLowerCase())) ?? 'Other'
  return [...FAMILIES, 'Other'].map(f => [f, models.filter(m => of(m.id) === f)] as [string, T[]]).filter(([, list]) => list.length > 0)
}

/** The provider route the desktop app's local model gateway is registered under. */
export const LOCAL_ROUTE = 'local'

const bridge = (globalThis as { __DSH_LOCAL_MODELS__?: { state(): Promise<{ loaded: string; loading: string }> } }).__DSH_LOCAL_MODELS__

/**
 * Poll which local model is loaded (or loading).
 * @returns the model ids in memory, or undefined outside the desktop app.
 */
export function useLoadedLocalModels(): readonly string[] | undefined {
  const [ids, setIds] = useState<readonly string[] | undefined>(bridge === undefined ? undefined : [])
  useEffect(() => {
    if (bridge === undefined) return undefined
    let live = true
    const tick = (): void => {
      bridge.state().then((s) => {
        if (!live) return
        const next = [s.loaded, s.loading].filter(id => id !== '')
        setIds(prev => prev !== undefined && prev.join('\n') === next.join('\n') ? prev : next)
      }, () => { /* the next tick retries */ })
    }
    tick()
    const timer = setInterval(tick, 3000)
    return () => { live = false; clearInterval(timer) }
  }, [])
  return ids
}
