/** Claude Code in the desktop app: the account IPC for Settings and the gateway the "Claude" provider uses. */

import { ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { autoSwitchOn, cancelLogin, clearNotice, clearStalePending, listAccounts, listClaudeModels, loginState, removeAccount, setActive, setAutoSwitch, startLogin, submitCode, type ClaudeAccount, type ClaudeModel } from './claude-accounts.ts'
import { apiState, newApiKey, setApiAccounts, startApi, stopApi, type ApiState } from './claude-api.ts'
import { CLAUDE_GATEWAY_PORT, startClaudeGateway } from './claude-gateway.ts'
import { DESKTOP_IPC, assertDesktopSender } from './ipc.ts'

/** What the Claude Code card in Settings shows. */
export interface ClaudeCodeState {
  accounts: ClaudeAccount[]
  models: ClaudeModel[]
  signingIn: boolean
  signInUrl: string
  autoSwitch: boolean
  notice: string
  gateway: string
  gatewayError: string
  api: ApiState
}

let gatewayError = ''

const state = (): ClaudeCodeState => ({
  accounts: listAccounts(), models: listClaudeModels(), ...loginState(), autoSwitch: autoSwitchOn(),
  gateway: `http://127.0.0.1:${String(CLAUDE_GATEWAY_PORT)}/v1`, gatewayError, api: apiState(),
})

/**
 * Install the Claude Code IPC handlers and gateway for the application's lifetime.
 * @param onQuit - Registers cleanup for application quit.
 */
export function installClaudeCode(onQuit: (cleanup: () => void) => void): void {
  clearStalePending()
  const gateway = startClaudeGateway((message) => { gatewayError = message })
  onQuit(() => { stopApi(); gateway.stop() })
  const handle = (channel: string, fn: (...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      assertDesktopSender(event, ['app'])
      return fn(...args)
    })
  }
  handle(DESKTOP_IPC.claudeState, () => state())
  handle(DESKTOP_IPC.claudeLogin, (replaces) => { startLogin(typeof replaces === 'string' ? replaces : undefined); return state() })
  handle(DESKTOP_IPC.claudeRemove, (id) => { removeAccount(String(id)); return state() })
  handle(DESKTOP_IPC.claudeActivate, (id) => { setActive(String(id)); return state() })
  handle(DESKTOP_IPC.claudeDismiss, () => { clearNotice(); return state() })
  handle(DESKTOP_IPC.claudeCode, (code) => { submitCode(String(code)); return state() })
  handle(DESKTOP_IPC.claudeCancel, () => { cancelLogin(); return state() })
  handle(DESKTOP_IPC.claudeAutoSwitch, (on) => { setAutoSwitch(on === true); return state() })
  // Starting waits for the tunnel's link (a few seconds; longer the first time, while cloudflared downloads).
  handle(DESKTOP_IPC.claudeApiStart, async () => { await startApi(); return state() })
  handle(DESKTOP_IPC.claudeApiStop, () => { stopApi(); return state() })
  handle(DESKTOP_IPC.claudeApiAccounts, (ids) => { setApiAccounts(ids); return state() })
  handle(DESKTOP_IPC.claudeApiKey, () => { newApiKey(); return state() })
  // Only Claude Code's own sign-in page is opened, in the user's browser.
  handle(DESKTOP_IPC.claudeOpen, async () => {
    const url = loginState().signInUrl
    if (/^https:\/\/(claude\.ai|console\.anthropic\.com|platform\.claude\.com)\//.test(url)) await shell.openExternal(url)
    return state()
  })
}
