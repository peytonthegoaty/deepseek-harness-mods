/**
 * Claude Code accounts of our own: each is a separate CLAUDE_CONFIG_DIR under ~/.dsh/claude-accounts/<id>,
 * signed in with `claude auth login`. The user's normal Claude Code login (~/.claude) is never read.
 */

import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const ACCOUNTS_ROOT = join(homedir(), '.dsh', 'claude-accounts')
const SETTINGS = join(ACCOUNTS_ROOT, 'accounts.json')
const MODELS = join(ACCOUNTS_ROOT, 'models.json')

/** One window of Claude usage: percent used and when it resets. */
export interface UsageWindow { utilization: number; resets_at: string | null }

/** What Settings shows for one account. */
export interface ClaudeAccount {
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

/** One model Claude Code can run, with its family for grouping in the picker. */
export interface ClaudeModel { id: string; name: string; family: string; context: number; output: number }

interface Settings { active?: string; autoSwitch?: boolean }
interface Credentials { accessToken?: string; expiresAt?: number; refreshTokenExpiresAt?: number; subscriptionType?: string }
interface UsageCache { usage?: Record<string, UsageWindow | null>; next?: number; loggedOut?: boolean; at?: number; limitedUntil?: number }

export const readJson = <T>(file: string, fallback: T): T => {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T } catch { return fallback }
}
export const writeJson = (file: string, value: unknown): void => {
  mkdirSync(ACCOUNTS_ROOT, { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

/** The Claude Code executable: the standalone install, else whatever PATH finds. */
export function claudeExe(): string {
  const local = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude')
  return existsSync(local) ? local : 'claude'
}

/** Ambient credentials would override the account's own login, so children never see them. */
export function accountEnv(dir: string): NodeJS.ProcessEnv {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir }
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) Reflect.deleteProperty(env, key)
  return env
}

export const accountDir = (id: string): string => {
  if (!/^\d{1,20}$/.test(id)) throw new Error('Bad Claude account id')
  return join(ACCOUNTS_ROOT, id)
}

const credentials = (dir: string): Credentials => readJson<{ claudeAiOauth?: Credentials }>(join(dir, '.credentials.json'), {}).claudeAiOauth ?? {}
const profile = (dir: string): { email: string; plan: string } => readJson(join(dir, 'dsh-account.json'), { email: '', plan: '' })

function ids(): string[] {
  try {
    return readdirSync(ACCOUNTS_ROOT, { withFileTypes: true })
      .filter(e => (e.isDirectory() || e.isSymbolicLink()) && /^\d+$/.test(e.name))
      .map(e => e.name)
      .sort()
  } catch { return [] }
}

/** The account chats run on: the chosen one if it still exists, else the first. */
export function activeAccount(): string | undefined {
  const all = ids()
  const chosen = readJson<Settings>(SETTINGS, {}).active
  return chosen !== undefined && all.includes(chosen) ? chosen : all[0]
}

export function setActive(id: string): void { accountDir(id); writeJson(SETTINGS, { ...readJson<Settings>(SETTINGS, {}), active: id }) }

export const autoSwitchOn = (): boolean => readJson<Settings>(SETTINGS, {}).autoSwitch === true
export function setAutoSwitch(on: boolean): void { writeJson(SETTINGS, { ...readJson<Settings>(SETTINGS, {}), autoSwitch: on }) }

/**
 * Whether an account is out of usage: Claude Code said so recently, or a usage window is full and not yet reset.
 * @param cache - the account's saved usage.
 * @param now - the current time in ms.
 */
export function limitedNow(cache: UsageCache, now: number): boolean {
  if ((cache.limitedUntil ?? 0) > now) return true
  return [cache.usage?.['five_hour'], cache.usage?.['seven_day']].some(w =>
    w != null && w.utilization >= 100 && (w.resets_at === null || new Date(w.resets_at).getTime() > now))
}

const usageOf = (id: string): UsageCache => readJson<UsageCache>(join(accountDir(id), 'dsh-usage.json'), {})
export const isLimited = (id: string): boolean => limitedNow(usageOf(id), Date.now())

/** Remember that Claude Code refused this account for its limit, until its window resets (an hour if unknown). */
export function markLimited(id: string): void {
  const cache = usageOf(id)
  const resets = [cache.usage?.['five_hour'], cache.usage?.['seven_day']]
    .filter(w => w != null && w.utilization >= 100)
    .map(w => new Date(w?.resets_at ?? 0).getTime())
  writeJson(join(accountDir(id), 'dsh-usage.json'), { ...cache, limitedUntil: Math.max(Date.now() + 3_600_000, ...resets) })
}

/** Signed in, with usage left. */
export const usable = (id: string): boolean =>
  ids().includes(id) && !isLimited(id) && !usageOf(id).loggedOut && credentials(accountDir(id)).accessToken !== undefined

/** The next account after this one that is signed in and has usage left, if any. */
export function nextUsable(after: string): string | undefined {
  const all = ids()
  const start = all.indexOf(after)
  return [...all.slice(start + 1), ...all.slice(0, Math.max(0, start))].find(usable)
}

/** Mark an account logged out after Claude Code itself refused its login. */
export function markLoggedOut(id: string): void {
  const file = join(accountDir(id), 'dsh-usage.json')
  writeJson(file, { ...readJson<UsageCache>(file, {}), loggedOut: true })
}

/**
 * Refresh one account's usage, at most every few minutes: the endpoint rate-limits frequent checks,
 * and a refused or failed check keeps the last numbers rather than hiding them.
 */
async function refreshUsage(id: string): Promise<void> {
  const dir = accountDir(id)
  const file = join(dir, 'dsh-usage.json')
  const cache = readJson<UsageCache>(file, {})
  const now = Date.now()
  const creds = credentials(dir)
  // An idle login's access token lapses until Claude Code next uses it: still signed in, just not checkable.
  if (creds.accessToken === undefined || (creds.expiresAt ?? 0) <= now || now < (cache.next ?? 0)) return
  let wait = 60_000
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { authorization: `Bearer ${creds.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(10_000),
    })
    if (res.ok) {
      Object.assign(cache, { usage: await res.json() as UsageCache['usage'], loggedOut: false, at: now })
      wait = 180_000
    } else if (res.status === 401) {
      cache.loggedOut = true
      wait = 300_000
    } else if (res.status === 429) {
      wait = Math.max(300, Number(res.headers.get('retry-after') ?? 0)) * 1000
    }
  } catch { /* offline: try again in a minute */ }
  cache.next = now + wait
  writeJson(file, cache)
}

/** Every account, from what is on disk; usage refreshes in the background. */
export function listAccounts(): ClaudeAccount[] {
  const active = activeAccount()
  return ids().map((id) => {
    const dir = accountDir(id)
    const creds = credentials(dir)
    const usage = readJson<UsageCache>(join(dir, 'dsh-usage.json'), {})
    void refreshUsage(id)
    const { email, plan } = profile(dir)
    const refreshGone = creds.refreshTokenExpiresAt !== undefined && creds.refreshTokenExpiresAt <= Date.now()
    const account: ClaudeAccount = {
      id, email, plan: plan || creds.subscriptionType || '', active: id === active,
      loggedOut: creds.accessToken === undefined || refreshGone || usage.loggedOut === true,
      limited: limitedNow(usage, Date.now()),
    }
    const five = usage.usage?.['five_hour']
    const week = usage.usage?.['seven_day']
    if (five != null) account.fiveHour = five
    if (week != null) account.weekly = week
    if (usage.at !== undefined) account.checkedAt = usage.at
    return account
  })
}

/* ---------------- sign-in ---------------- */

/** What happened when a sign-in finished. */
export type LoginOutcome = 'added' | 'exists' | 'relogged' | 'swapped' | 'cancelled'

/**
 * Decide what a finished sign-in means.
 * @param email - Who just signed in.
 * @param accounts - The accounts already there (id and email).
 * @param replaces - The account a "log in again" was for, if any.
 */
export function decideLogin(email: string, accounts: readonly Pick<ClaudeAccount, 'id' | 'email'>[], replaces?: string): { outcome: LoginOutcome; target?: string } {
  if (email === '') return { outcome: 'cancelled' }
  const same = accounts.find(a => a.email.toLowerCase() === email.toLowerCase())
  if (replaces === undefined) return same === undefined ? { outcome: 'added' } : { outcome: 'exists', target: same.id }
  if (same?.id === replaces) return { outcome: 'relogged', target: replaces }
  if (same !== undefined) return { outcome: 'exists', target: same.id }
  return { outcome: 'swapped', target: replaces }
}

let pending: { child: ChildProcess; dir: string; replaces?: string; url: string; cancelled: boolean } | undefined
let notice = ''
export function setNotice(text: string): void { notice = text }

function authStatus(dir: string): Promise<{ email: string; plan: string }> {
  return new Promise((resolve) => {
    execFile(claudeExe(), ['auth', 'status', '--json'], { env: accountEnv(dir), windowsHide: true, timeout: 30_000 }, (_error, out) => {
      try {
        const s = JSON.parse(out) as { loggedIn?: boolean; email?: string; subscriptionType?: string }
        resolve(s.loggedIn === true ? { email: s.email ?? '', plan: s.subscriptionType ?? '' } : { email: '', plan: '' })
      } catch { resolve({ email: '', plan: '' }) }
    })
  })
}

async function finishLogin(dir: string, replaces?: string): Promise<void> {
  const who = await authStatus(dir)
  const accounts = ids().map(id => ({ id, email: profile(accountDir(id)).email }))
  const old = replaces === undefined ? '' : profile(accountDir(replaces)).email
  const { outcome } = decideLogin(who.email, accounts, replaces)
  writeJson(join(dir, 'dsh-account.json'), who)
  const wasActive = replaces !== undefined && activeAccount() === replaces
  if (outcome === 'cancelled' || outcome === 'exists') {
    rmSync(dir, { recursive: true, force: true })
    notice = outcome === 'cancelled' ? 'Sign-in was cancelled.' : `${who.email} is already added, so nothing changed.`
    return
  }
  let id = String(Date.now())
  if (replaces !== undefined) {
    rmSync(accountDir(replaces), { recursive: true, force: true })
    if (outcome === 'relogged') id = replaces
  }
  renameSync(dir, accountDir(id))
  if (wasActive || activeAccount() === id) setActive(id)
  notice = outcome === 'added' ? `Added ${who.email}.`
    : outcome === 'relogged' ? `Logged in again as ${who.email}.`
      : `That's a different account (${who.email}), so ${old || 'the old one'} was removed and ${who.email} added.`
}

/** The sign-in link in `claude auth login` output, once it has printed it. */
export function signInUrl(output: string): string {
  return /https:\/\/\S+\/oauth\/authorize\S*/.exec(output)?.[0] ?? ''
}

/**
 * Sign in a new account, or log an existing one in again. `claude auth login` runs hidden in a fresh
 * folder and opens the browser; its link and code prompt are passed through to Settings.
 */
export function startLogin(replaces?: string): void {
  if (replaces !== undefined) accountDir(replaces)
  if (pending !== undefined) throw new Error('A Claude sign-in is already in progress.')
  const dir = join(ACCOUNTS_ROOT, `.pending-${String(Date.now())}`)
  mkdirSync(dir, { recursive: true })
  notice = ''
  const child = spawn(claudeExe(), ['auth', 'login', '--claudeai'], { env: accountEnv(dir), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const me = { child, dir, url: '', cancelled: false, ...replaces === undefined ? {} : { replaces } }
  pending = me
  let output = ''
  const read = (c: Buffer): void => { output = (output + c.toString()).slice(-8000); me.url ||= signInUrl(output) }
  child.stdout.on('data', read)
  child.stderr.on('data', read)
  const done = (): void => {
    if (pending !== me) return
    pending = undefined
    if (me.cancelled) { rmSync(dir, { recursive: true, force: true }); notice = 'Sign-in cancelled.'; return }
    finishLogin(dir, replaces).catch((e: unknown) => { notice = `Sign-in failed: ${e instanceof Error ? e.message : String(e)}` })
  }
  child.on('exit', done)
  child.on('error', (e) => { notice = `Could not start Claude Code: ${e.message}`; done() })
}

/** Send the code the sign-in page shows, for when the browser could not hand it back by itself. */
export function submitCode(code: string): void {
  const trimmed = code.trim()
  if (pending === undefined || trimmed === '' || /[\r\n]/.test(trimmed)) throw new Error('No sign-in is waiting for a code.')
  pending.child.stdin?.write(`${trimmed}\n`)
}

/** Stop a sign-in that was started by mistake; nothing is added or changed. */
export function cancelLogin(): void {
  if (pending === undefined) return
  pending.cancelled = true
  pending.child.kill()
}

/** Sign-ins cut off by a quit leave a .pending folder behind; nothing can finish them, so they go at startup. */
export function clearStalePending(): void {
  try {
    for (const name of readdirSync(ACCOUNTS_ROOT)) if (name.startsWith('.pending-')) rmSync(join(ACCOUNTS_ROOT, name), { recursive: true, force: true })
  } catch { /* no accounts folder yet */ }
}

export const profileEmail = (id: string): string => profile(accountDir(id)).email

export function removeAccount(id: string): void { rmSync(accountDir(id), { recursive: true, force: true }) }

export const loginState = (): { signingIn: boolean; signInUrl: string; notice: string } => ({ signingIn: pending !== undefined, signInUrl: pending?.url ?? '', notice })
export function clearNotice(): void { notice = '' }

/* ---------------- models ---------------- */

const FAMILIES = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'] as const

/** The family a Claude model belongs to, for grouping: Fable, Opus, Sonnet, Haiku, or Other. */
export function family(id: string): string {
  const f = FAMILIES.find(name => id.toLowerCase().includes(name))
  return f === undefined ? 'Other' : f.charAt(0).toUpperCase() + f.slice(1)
}

// shortcut: used until an account has listed its models once; it names only models current in 2026-12.
const FALLBACK: ClaudeModel[] = [
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', family: 'Fable', context: 200_000, output: 64_000 },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', family: 'Opus', context: 200_000, output: 64_000 },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', family: 'Sonnet', context: 200_000, output: 64_000 },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', family: 'Haiku', context: 200_000, output: 64_000 },
]

/** Sort by family, newest first inside a family (the API lists newest first). */
export function orderModels(models: readonly ClaudeModel[]): ClaudeModel[] {
  const rank = (f: string): number => { const i = ['Fable', 'Mythos', 'Opus', 'Sonnet', 'Haiku'].indexOf(f); return i === -1 ? 9 : i }
  return models.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m.family) - rank(b.m.family) || a.i - b.i).map(x => x.m)
}

let listing: Promise<void> | undefined

/**
 * Ask Anthropic which models there are, at most hourly. Any account with a live login can ask: a login's access
 * token lapses while Claude Code is idle and is renewed when it runs, so the gateway also calls this after each reply.
 */
export function refreshModels(): void {
  const cache = readJson<{ at?: number }>(MODELS, {})
  if (listing !== undefined || Date.now() - (cache.at ?? 0) < 3_600_000) return
  const live = (id: string): boolean => {
    const c = credentials(accountDir(id))
    return c.accessToken !== undefined && (c.expiresAt ?? 0) > Date.now()
  }
  const id = [activeAccount(), ...ids()].find(a => a !== undefined && live(a))
  if (id === undefined) return
  const creds = credentials(accountDir(id))
  listing = (async () => {
    const res = await fetch('https://api.anthropic.com/v1/models?limit=1000', {
      headers: { authorization: `Bearer ${creds.accessToken ?? ''}`, 'anthropic-beta': 'oauth-2025-04-20', 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return
    type Listed = { id: string; display_name?: string; max_input_tokens?: number; max_tokens?: number }
    const data = (await res.json() as { data?: Listed[] }).data ?? []
    const models = data.filter(m => m.id.startsWith('claude-')).map(m => ({
      id: m.id, name: m.display_name ?? m.id, family: family(m.id), context: m.max_input_tokens ?? 200_000, output: m.max_tokens ?? 64_000,
    }))
    if (models.length > 0) writeJson(MODELS, { at: Date.now(), models })
  })().catch(() => { /* keep the last list */ }).finally(() => { listing = undefined })
}

/** Every model the active account can run, grouped by family. */
export function listClaudeModels(): ClaudeModel[] {
  refreshModels()
  const cached = readJson<{ models?: ClaudeModel[] }>(MODELS, {}).models
  return orderModels(cached !== undefined && cached.length > 0 ? cached : FALLBACK)
}
