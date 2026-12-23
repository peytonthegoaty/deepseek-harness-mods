import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import type { Workspace, WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { describe, expect, it, vi } from 'vitest'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
  type ApiSessionCreated,
  type ApiSessionCreateRequest,
} from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import { createServiceBackedSession, installSessionReadTestServices, testSessionPersistence } from './test-remote.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

async function expectFailure(operation: Promise<unknown>, code: string): Promise<void> {
  await expect(operation).rejects.toMatchObject({ code })
}

/** The Agent controller with a fixed Agent composition, and optionally a fixed creation outcome. */
function controllerAgents(
  ctx: Context,
  fixed: {
    readonly composeAgent?: ApiSessionAgentController['composeAgent']
    readonly createSession?: ApiSessionAgentController['createSession']
  } = {},
): ApiSessionAgentController {
  const agents = new ApiSessionAgentController(ctx)
  vi.spyOn(agents, 'composeAgent').mockImplementation(fixed.composeAgent ?? (() => Promise.resolve({ setup: () => {} })))
  if (fixed.createSession !== undefined) vi.spyOn(agents, 'createSession').mockImplementation(fixed.createSession)
  return agents
}

/** A creation outcome that publishes `sessionId` in `cwd` as a stand-in Agent. */
function publishedSession(ctx: Context, sessionId: SessionId) {
  return async (request: ApiSessionCreateRequest): Promise<ApiSessionCreated> => {
    const session = await createLiveSession(ctx, { id: sessionId, meta: { cwd: request.cwd } })
    return { agent: { id: session.id, session, status: 'idle', ctx } as Agent, agentPreset: undefined }
  }
}

async function baseContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await installSessionReadTestServices(ctx)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  return ctx
}

describe('Session creation failures', () => {
  it('creates in the default cwd without a named identity when no explicit target is supplied', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [], archivedSessionIds: [] } as never)
    const createSession = vi.fn(publishedSession(ctx, brandString<SessionId>('session-minted')))
    const controller = new SessionCommandController(ctx, controllerAgents(ctx, { createSession }), '/default-workspace')

    const created = await controller.create({})

    expect(created).toEqual({ sessionId: 'session-minted' })
    expect(createSession).toHaveBeenCalledOnce()
    const request = createSession.mock.calls[0]?.[0]
    expect(request?.cwd).toBe('/default-workspace')
    expect(Object.keys(request ?? {}).sort()).toEqual(['cwd', 'reusable'])
    await ctx.fiber.dispose()
  })

  it('maps missing Workspaces and attachment failures', async () => {
    const missing = await baseContext()
    missing.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const missingController = new SessionCommandController(
      missing,
      controllerAgents(missing),
      '/default',
    )
    await expectFailure(missingController.create({
      workspaceId: 'missing' as WorkspaceId,
    }), 'workspace/not-found')
    await missing.fiber.dispose()

    const failed = await baseContext()
    const workspace = {
      id: 'workspace-1' as WorkspaceId,
      path: '/workspace',
      attachSession: () => Promise.reject(new Error('read-only workspace')),
    } as unknown as Workspace
    failed.provide('workspaceRegistry', {
      get: () => workspace,
      list: () => [workspace],
    } as never)
    const failedController = new SessionCommandController(
      failed,
      controllerAgents(failed, { createSession: publishedSession(failed, brandString<SessionId>('workspace-session')) }),
      '/default',
    )
    await expectFailure(failedController.create({
      sessionId: brandString<SessionId>('workspace-session'),
      workspaceId: workspace.id,
    }), 'session/workspace-attach-failed')
    await failed.fiber.dispose()
  })

  it.each([
    {
      error: new RemoteError(
        'agent-preset/invalid',
        'agent-presets: preset "broken" failed to mount: invalid composition',
        { agentPreset: 'broken', reason: 'invalid composition' },
      ),
      code: 'agent-preset/invalid',
    },
    {
      error: new ApiSessionCwdConflict(brandString<SessionId>('cwd-less'), '/requested', undefined),
      code: 'session/conflict',
    },
    {
      error: new ApiSessionCwdConflict(brandString<SessionId>('wrong-cwd'), '/requested', '/stored'),
      code: 'session/conflict',
    },
    {
      error: new Error('factory unavailable'),
      code: 'gateway/internal',
    },
  ])('maps $code creation failures', async ({ error, code }) => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] } as never)
    const controller = new SessionCommandController(
      ctx,
      controllerAgents(ctx, { createSession: () => Promise.reject(error) }),
      '/default',
    )

    await expectFailure(controller.create({
      sessionId: brandString<SessionId>('failed-create'), cwd: '/requested',
    }), code)
    await ctx.fiber.dispose()
  })

  it('rejects contradictory create targets', async () => {
    const ctx = await baseContext()
    const controller = new SessionCommandController(ctx, controllerAgents(ctx), '/default')

    await expectFailure(controller.create({
      workspaceId: 'workspace-1' as WorkspaceId,
      cwd: '/workspace',
    }), 'gateway/bad-request')
    await ctx.fiber.dispose()
  })

})

async function completedSession(
  ctx: Context,
  id: string,
  cwd?: string,
  lineage: { parentSession?: SessionId; origin?: 'subagent' } = {},
): Promise<Session> {
  const session = await createServiceBackedSession(ctx, brandString<SessionId>(id), {
    ...(cwd === undefined ? {} : { cwd }), ...lineage,
  })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'work' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session
}

function resolvedHandle(ctx: Context, sessionId: SessionId): AgentHandle {
  return {
    agent: { id: sessionId, status: 'idle', ctx } as Agent,
    dispose: () => Promise.resolve(),
  }
}

describe('Session fork failures', () => {
  it('maps missing cold sources with and without persistence', async () => {
    const withoutPersistence = await baseContext()
    withoutPersistence.provide('workspaceRegistry', { list: () => [] } as never)
    const unavailableController = new SessionCommandController(
      withoutPersistence, controllerAgents(withoutPersistence), '/default',
    )
    await expectFailure(unavailableController.fork({
      sessionId: brandString<SessionId>('missing'),
    }), 'session/not-found')
    await withoutPersistence.fiber.dispose()

    const missing = await baseContext()
    missing.provide('workspaceRegistry', { list: () => [] } as never)
    missing.provide('sessionPersistence', testSessionPersistence(missing, {
      list: () => Promise.resolve([]),
      inspect: vi.fn(),
    }) as never)
    const missingController = new SessionCommandController(missing, controllerAgents(missing), '/default')
    await expectFailure(missingController.fork({
      sessionId: brandString<SessionId>('missing'),
    }), 'session/not-found')
    await missing.fiber.dispose()
  })

  it('maps an observation failure to an internal fork error', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { list: () => [] } as never)
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockRejectedValue(new Error('storage offline'))
    const controller = new SessionCommandController(ctx, controllerAgents(ctx), '/default')

    await expectFailure(controller.fork({ sessionId: brandString<SessionId>('unreadable') }), 'gateway/internal')
    await ctx.fiber.dispose()
  })

  it('rejects a Session with no completed turn', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { list: () => [] } as never)
    const source = await createLiveSession(ctx, { id: brandString<SessionId>('empty-source') })
    const controller = new SessionCommandController(ctx, controllerAgents(ctx), '/default')

    await expectFailure(controller.fork({ sessionId: source.id }), 'session/fork-unavailable')
    await expect(controller.fork({ sessionId: source.id, atSeq: 0 })).rejects.toMatchObject({
      code: 'session/fork-unavailable',
      message: 'event 0 does not exist in session "empty-source" (last seq: none)',
    })
    await ctx.fiber.dispose()
  })

  it('maps lineage lookup and Agent creation failures', async () => {
    const lineage = await baseContext()
    lineage.provide('workspaceRegistry', { list: () => [] } as never)
    vi.spyOn(lineage.sessionQuery, 'traceSession')
      .mockRejectedValue(new Error('lineage unavailable'))
    const child = await completedSession(lineage, 'subagent-source', '/workspace', {
      parentSession: brandString<SessionId>('parent'),
      origin: 'subagent',
    })
    const lineageController = new SessionCommandController(lineage, controllerAgents(lineage), '/default')
    await expectFailure(lineageController.fork({ sessionId: child.id }), 'gateway/internal')
    await lineage.fiber.dispose()

    const creation = await baseContext()
    creation.provide('workspaceRegistry', { list: () => [] } as never)
    const source = await completedSession(creation, 'creation-source', '/workspace')
    vi.spyOn(creation.agents, 'createFromData').mockRejectedValue(new Error('factory failed'))
    const creationController = new SessionCommandController(creation, controllerAgents(creation), '/default')
    await expect(creationController.fork({ sessionId: source.id })).rejects.toMatchObject({
      code: 'gateway/internal', message: 'failed to fork session "creation-source": Error: factory failed',
    })
    await creation.fiber.dispose()
  })

  it('omits absent cwd and preset metadata before reporting Workspace attachment failure', async () => {
    const ctx = await baseContext()
    const source = await completedSession(ctx, 'workspace-source')
    const workspace = {
      id: 'workspace-1' as WorkspaceId,
      sessionIds: [source.id],
      attachSession: () => Promise.reject(new Error('workspace write failed')),
    } as unknown as Workspace
    ctx.provide('workspaceRegistry', { list: () => [workspace] } as never)
    const create = vi.spyOn(ctx.agents, 'createFromData').mockImplementation(
      async (data: SessionData) => {
        await data.close()
        return resolvedHandle(ctx, data.header.id)
      },
    )
    const controller = new SessionCommandController(ctx, controllerAgents(ctx), '/default')

    await expectFailure(controller.fork({ sessionId: source.id }), 'session/workspace-attach-failed')
    const data = create.mock.calls[0]?.[0]
    if (data === undefined) throw new Error('Agent creation was not attempted')
    expect(data.header).not.toHaveProperty('cwd')
    expect(data.header).not.toHaveProperty('agentPreset')
    await ctx.fiber.dispose()
  })

  it('carries the composed Agent preset into the child metadata', async () => {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { list: () => [] } as never)
    const source = await completedSession(ctx, 'preset-source', '/workspace')
    const create = vi.spyOn(ctx.agents, 'createFromData').mockImplementation(
      async (data: SessionData) => {
        await data.close()
        return resolvedHandle(ctx, data.header.id)
      },
    )
    const controller = new SessionCommandController(ctx, controllerAgents(ctx, {
      composeAgent: () => Promise.resolve({ agentPreset: 'minimal', setup: () => {} }),
    }), '/default')

    const forked = await controller.fork({ sessionId: source.id })
    expect(forked.sessionId).toMatch(/^session-/)
    const data = create.mock.calls[0]?.[0]
    if (data === undefined) throw new Error('Agent creation was not attempted')
    expect(data.header.agentPreset).toBe('minimal')
    await ctx.fiber.dispose()
  })
})

describe('Session rewind', () => {
  /** Two Turns; the second message was queued either after the first Turn or while it ran. */
  async function rewindFixture(queuedDuringTurn: boolean) {
    const ctx = await baseContext()
    ctx.provide('workspaceRegistry', { list: () => [] } as never)
    const source = await createServiceBackedSession(ctx, brandString<SessionId>('rewind-source'), { cwd: '/workspace' })
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const queue = (message: typeof first): void => {
      source.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    }
    queue(first)
    source.append('turn/start', { turn: 1 })
    source.append('user/message', first, { surfaceOp: 'append' })
    if (queuedDuringTurn) queue(second)
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    if (!queuedDuringTurn) queue(second)
    source.append('turn/start', { turn: 2 })
    source.append('user/message', second, { surfaceOp: 'append' })
    source.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const followup = vi.fn()
    const remove = vi.fn()
    const create = vi.spyOn(ctx.agents, 'createFromData').mockImplementation(async (data: SessionData) => {
      await data.close()
      const agent = { id: data.header.id, inbox: { nextTurn: queuedDuringTurn ? [second] : [], remove }, followup }
      return { agent: agent as unknown as Agent, dispose: () => Promise.resolve() }
    })
    return { ctx, source, first, second, followup, remove, create, controller: new SessionCommandController(ctx, controllerAgents(ctx), '/default') }
  }

  it('keeps the earlier Turns and sends the same message again', async () => {
    const f = await rewindFixture(false)
    await f.controller.rewind({ sessionId: f.source.id, messageId: f.second.id })
    const data = f.create.mock.calls[0]?.[0]
    expect(data?.header).toMatchObject({ origin: 'rewind', parentSession: f.source.id })
    expect(data?.inheritedEventCount).toBe(4)
    expect(f.followup).toHaveBeenCalledOnce()
    expect(f.followup.mock.calls[0]?.[0]).toMatchObject({ content: [{ type: 'text', text: 'second' }] })
    await f.ctx.fiber.dispose()
  })

  it('sends edited text and drops the original when it was queued during the earlier Turn', async () => {
    const f = await rewindFixture(true)
    await f.controller.rewind({ sessionId: f.source.id, messageId: f.second.id, text: 'changed' })
    expect(f.create.mock.calls[0]?.[0].inheritedEventCount).toBe(5)
    expect(f.remove).toHaveBeenCalledWith(f.second.id)
    expect(f.followup.mock.calls[0]?.[0]).toMatchObject({ content: [{ type: 'text', text: 'changed' }] })
    await f.ctx.fiber.dispose()
  })

  it('refuses empty text and unknown messages without creating a child', async () => {
    const f = await rewindFixture(false)
    await expectFailure(f.controller.rewind({ sessionId: f.source.id, messageId: f.second.id, text: ' ' }), 'gateway/bad-request')
    await expectFailure(f.controller.rewind({ sessionId: f.source.id, messageId: 'nope' as typeof f.second.id }), 'session/fork-unavailable')
    expect(f.create).not.toHaveBeenCalled()
    await f.ctx.fiber.dispose()
  })
})
