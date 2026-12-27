/* oxlint-disable typescript/no-unsafe-assignment -- Vitest asymmetric matchers are typed as any. */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { RemoteError, remoteMethods, type PeerId, type Principal, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import WorkspaceRegistry, {
  EnvironmentResourcesInvalidError, EnvironmentUnknownError, type Environment,
} from '@deepseek-ai/dsh-workspace'
import type { DirectoryResource, EnvironmentId, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import RemoteAccessService, { type RemoteAccessCondition, type RemoteAccessRole } from '@deepseek-ai/dsh-api-remote-access'
import WorkspaceController from '../src/index.ts'
import { DEFAULT_WORKSPACE_DIRECTORY } from '../src/default-workspace.ts'
import { WorkspaceFeed } from '../src/feed.ts'
import type { EnvironmentView, WorkspaceFollowFrame } from '../src/types.ts'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createLiveSession, MemorySessionDataService, mountAgentLoopTestDependencies, mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

/** Directory resources of the given paths, in order. */
const dirs = (...paths: string[]): DirectoryResource[] => paths.map(path => ({ kind: 'dir', path }))

// The controller relays whatever families the providers report; this suite merges its own.
declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    probe: true
    'probe-items': true
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'fixture/failure': {}
  }
}

const roots: Context[] = []

/** Workspace roots created per test, removed after their context settles. */
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-controller-')))
  tempDirs.push(root)
  const ctx = new Context()
  roots.push(ctx)
  return { ctx, root }
}

async function harness(options: { systemDocuments?: boolean } = {}) {
  const { ctx, root } = fixture()
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  return mountController(ctx, root, options)
}

async function mountController(ctx: Context, root: string, options: { systemDocuments?: boolean } = {}) {
  const backend = new MemoryStorageBackend()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', backend)
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  ctx.provide('sessionPersistence', { list: () => Promise.resolve([]) } as never)
  await ctx.plugin(WorkspaceRegistry)
  const dispose = (): void => {}
  ctx.provide('typert', {
    lookups: { configure: () => dispose },
    contexts: { configureHost: () => dispose },
    resources: { register: vi.fn(() => dispose) },
  } as never)
  new RemoteAccessService(ctx)
  const controller = new WorkspaceController(ctx, options.systemDocuments === true ? {} : { documentsDirectory: root })
  return { controller, ctx, root, storageDomain, pool: backend.pool }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Test-only non-owner caller shared by the access specs. */
    'test-guest': { readonly kind: 'test-guest'; readonly guest: string }
  }
}

/** Opens the Workspace follow stream; each Workspace and Session in it still needs its own role. */
const FOLLOWER: RemoteAccessRole<'global'> = { name: 'test:workspace-follower', resource: 'global', actions: ['workspace/follow'] }
/** Shows one Workspace in the follow stream. */
const WORKSPACE_VIEWER: RemoteAccessRole<'workspace'> = { name: 'test:workspace-viewer', resource: 'workspace', actions: ['workspace/follow'] }
/** Shows one Session id in the follow stream. */
const SESSION_VIEWER: RemoteAccessRole<'session'> = { name: 'test:session-viewer', resource: 'session', actions: ['workspace/follow'] }

/** The Context a Gateway dispatch binds for `principal`. */
function invocationContext(ctx: Context, principal: Principal, method = 'follow'): Context {
  const invocation: RemoteInvocation = {
    request: { namespace: 'workspace', method, args: {} },
    service: 'workspaceController',
    peer: { id: 'workspace-access-peer' as PeerId, ctx, principal, interactions: 'answer', signal: new AbortController().signal, dispose: async () => {} },
    signal: new AbortController().signal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
  return ctx.extend({ invocation })
}

function stageDir(root: string, name: string): string {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return path
}

async function nextFrame(
  iterator: AsyncIterator<WorkspaceFollowFrame>,
): Promise<WorkspaceFollowFrame> {
  const next = await iterator.next()
  if (next.done === true) throw new Error('Workspace stream ended before the expected frame')
  return next.value
}

/** The Remote value the stream and the commands deliver for one registry environment. */
function viewOf(environment: Environment): EnvironmentView {
  return {
    environmentId: environment.id,
    resources: environment.resources.map(resource => ({ kind: 'dir', path: resource.path })),
    createdAt: environment.createdAt,
    updatedAt: environment.updatedAt,
  }
}

describe('WorkspaceController commands', () => {
  it('serializes concurrent path adoption and preserves an existing title', async () => {
    const { controller, root } = await harness()
    const path = stageDir(root, 'alpha')
    const results = await Promise.all([
      controller.create({ path }),
      controller.create({ path }),
    ])
    const created = results.find(result => result.created)
    const resolved = results.find(result => !result.created)
    expect(created).toMatchObject({ workspace: { path, title: 'alpha' } })
    expect(resolved?.workspace.workspaceId).toBe(created?.workspace.workspaceId)

    const workspaceId = created?.workspace.workspaceId
    if (workspaceId === undefined) throw new Error('fixture did not create a Workspace')
    await controller.rename({ workspaceId, title: 'renamed' })
    await expect(controller.create({ path })).resolves.toMatchObject({
      created: false,
      workspace: { workspaceId, title: 'renamed' },
    })
  })

  it('assigns a nonblank initial title only when registering a new directory', async () => {
    const { controller, root } = await harness()
    const path = stageDir(root, 'alpha')
    await expect(controller.create({ path, title: '  ' })).rejects.toMatchObject({ code: 'gateway/bad-request' })
    const { workspace, created } = await controller.create({ path, title: ' [Agent] Group A ' })
    expect(created).toBe(true)
    expect(workspace.title).toBe('[Agent] Group A')
    await expect(controller.create({ path, title: 'Group B' })).resolves.toEqual({ workspace, created: false })
  })

  it('maps invalid paths, blank names, and unknown ids to stable failures, and accepts a title that another workspace holds', async () => {
    const { controller, root } = await harness()
    const first = await controller.create({ path: stageDir(root, 'first') })
    const second = await controller.create({ path: stageDir(root, 'second') })

    await expect(controller.create({ path: join(root, 'missing') })).rejects.toMatchObject({
      code: 'workspace/invalid-path',
      details: { path: join(root, 'missing') },
    })
    expect(existsSync(join(root, 'missing'))).toBe(false)
    await expect(controller.rename({ workspaceId: first.workspace.workspaceId, title: '  ' }))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    await controller.rename({ workspaceId: first.workspace.workspaceId, title: 'occupied' })
    // Titles are not identities: a second Workspace takes a title that another one holds.
    await expect(controller.rename({ workspaceId: second.workspace.workspaceId, title: ' occupied ' }))
      .resolves.toMatchObject({ workspace: { workspaceId: second.workspace.workspaceId, title: 'occupied' } })
    await expect(controller.delete({ workspaceId: 'missing' as WorkspaceId }))
      .rejects.toMatchObject({ code: 'workspace/not-found' })
  })

  it('preserves Remote failures and propagates unexpected registry failures', async () => {
    const { controller, ctx, root } = await harness()
    const remoteFailure = new RemoteError('fixture/failure', 'already mapped', {})
    const resolveByPath = vi.spyOn(ctx.workspaceRegistry, 'resolveByPath')
      .mockRejectedValueOnce(remoteFailure)
      .mockRejectedValueOnce('plain failure')
    await expect(controller.create({ path: stageDir(root, 'remote-failure') }))
      .rejects.toBe(remoteFailure)
    const plainFailure = controller.create({ path: stageDir(root, 'plain-failure') })
    await expect(plainFailure).rejects.toMatchObject({ code: 'workspace/invalid-path' })
    await expect(plainFailure).rejects.toThrow('plain failure')
    resolveByPath.mockRestore()

    const created = await controller.create({ path: stageDir(root, 'created') })
    const workspace = ctx.workspaceRegistry.get(created.workspace.workspaceId)
    if (workspace === undefined) throw new Error('fixture Workspace disappeared')

    const orderFailure = new Error('order storage failed')
    vi.spyOn(ctx.workspaceRegistry, 'insertBefore').mockRejectedValueOnce(orderFailure)
    await expect(controller.insertBefore({ workspaceId: created.workspace.workspaceId }))
      .rejects.toBe(orderFailure)

    const moveFailure = new Error('membership storage failed')
    vi.spyOn(workspace, 'insertSessionBefore').mockRejectedValueOnce(moveFailure)
    await expect(controller.insertSessionBefore({
      workspaceId: created.workspace.workspaceId,
      sessionId: brandString<SessionId>('session'),
    })).rejects.toBe(moveFailure)

    const archiveFailure = new Error('archive storage failed')
    vi.spyOn(ctx.workspaceRegistry, 'archiveSession').mockRejectedValueOnce(archiveFailure)
    await expect(controller.archiveSession({ sessionId: brandString<SessionId>('session') }))
      .rejects.toBe(archiveFailure)

    const unarchiveFailure = new Error('unarchive storage failed')
    vi.spyOn(ctx.workspaceRegistry, 'unarchiveSession').mockRejectedValueOnce(unarchiveFailure)
    await expect(controller.unarchiveSession({ sessionId: brandString<SessionId>('session') }))
      .rejects.toBe(unarchiveFailure)

    const pinFailure = new Error('pin storage failed')
    vi.spyOn(ctx.workspaceRegistry, 'pinSession').mockRejectedValueOnce(pinFailure)
    await expect(controller.pinSession({ sessionId: brandString<SessionId>('session') }))
      .rejects.toBe(pinFailure)

    const unpinFailure = new Error('unpin storage failed')
    vi.spyOn(ctx.workspaceRegistry, 'unpinSession').mockRejectedValueOnce(unpinFailure)
    await expect(controller.unpinSession({ sessionId: brandString<SessionId>('session') }))
      .rejects.toBe(unpinFailure)
  })

  it('resolves queued Workspace identities when their operation starts', async () => {
    const { controller, ctx, root } = await harness()
    const target = await controller.create({ path: stageDir(root, 'target') })
    const blockerPath = stageDir(root, 'blocker')
    const gate = deferred<undefined>()
    const originalResolveByPath = ctx.workspaceRegistry.resolveByPath.bind(ctx.workspaceRegistry)
    const resolveByPath = vi.spyOn(ctx.workspaceRegistry, 'resolveByPath')
    resolveByPath.mockImplementationOnce(async (path) => {
      await gate.promise
      return originalResolveByPath(path)
    })

    const blocker = controller.create({ path: blockerPath })
    const deletion = controller.delete({ workspaceId: target.workspace.workspaceId })
    const staleRename = controller.rename({
      workspaceId: target.workspace.workspaceId,
      title: 'must-not-land',
    })
    gate.resolve(undefined)
    await blocker
    await expect(deletion).resolves.toEqual({ deleted: true })
    await expect(staleRename).rejects.toMatchObject({ code: 'workspace/not-found' })
  })

  it('reorders Workspaces and Sessions and archives only known Sessions', async () => {
    const { controller, ctx, root } = await harness()
    const first = await controller.create({ path: stageDir(root, 'first') })
    const second = await controller.create({ path: stageDir(root, 'second') })
    await expect(controller.insertBefore({
      workspaceId: first.workspace.workspaceId,
      beforeWorkspaceId: second.workspace.workspaceId,
    })).resolves.toEqual({
      workspaceIds: [first.workspace.workspaceId, second.workspace.workspaceId],
    })
    await expect(controller.insertBefore({ workspaceId: 'missing' as WorkspaceId }))
      .rejects.toMatchObject({ code: 'workspace/not-found' })

    const session = await createLiveSession(ctx, {
      id: brandString<SessionId>('session-one'),
      meta: { cwd: first.workspace.path },
    })
    const workspace = ctx.workspaceRegistry.get(first.workspace.workspaceId)
    if (workspace === undefined) throw new Error('fixture Workspace disappeared')
    await workspace.attachSession(session.id)
    await expect(controller.insertSessionBefore({
      workspaceId: first.workspace.workspaceId,
      sessionId: session.id,
    })).resolves.toMatchObject({ workspace: { sessionIds: [session.id] } })
    await expect(controller.insertSessionBefore({
      workspaceId: first.workspace.workspaceId,
      sessionId: brandString<SessionId>('missing-session'),
    })).rejects.toMatchObject({ code: 'workspace/move-invalid' })
    await expect(controller.insertSessionBefore({
      workspaceId: first.workspace.workspaceId,
      sessionId: session.id,
      beforeSessionId: brandString<SessionId>('missing-anchor'),
    })).rejects.toMatchObject({
      code: 'workspace/move-invalid',
      details: { beforeSessionId: 'missing-anchor' },
    })
    await expect(controller.insertSessionBefore({
      workspaceId: 'missing' as WorkspaceId,
      sessionId: session.id,
    })).rejects.toMatchObject({ code: 'workspace/not-found' })

    // A session reported active by the registry's activity waterfall is a
    // stable business failure carrying what still runs, and nothing is written.
    const activity = [{ kind: 'probe' as const }, { kind: 'probe-items' as const, items: [{ id: 'item-1', label: 'build' }] }]
    const stopReporting = ctx.on('workspace/session-activity', async ({ sessionId }, next) =>
      sessionId === session.id ? [...activity, ...(await next())] : next())
    await expect(controller.archiveSession({ sessionId: session.id })).rejects.toMatchObject({
      code: 'workspace/session-active',
      details: { sessionId: session.id, activity },
    })
    expect([...ctx.workspaceRegistry.archivedSessionIds]).toEqual([])
    // Asking to stop the work archives the still-active Session and reaches
    // the stop providers first.
    const stops: string[] = []
    const stopListening = ctx.on('workspace/session-stop', ({ sessionIds }) => { stops.push(...sessionIds.map(String)) })
    await expect(controller.archiveSession({ sessionId: session.id, stopActivity: true }))
      .resolves.toEqual({ archivedSessionIds: [session.id] })
    expect(stops).toEqual([String(session.id)])
    stopListening()
    await expect(controller.unarchiveSession({ sessionId: session.id }))
      .resolves.toEqual({ archivedSessionIds: [] })
    stopReporting()

    await expect(controller.archiveSession({ sessionId: session.id }))
      .resolves.toEqual({ archivedSessionIds: [session.id] })
    await expect(controller.archiveSession({ sessionId: brandString<SessionId>('unknown') }))
      .rejects.toMatchObject({ code: 'session/not-found' })
    await expect(controller.unarchiveSession({ sessionId: session.id }))
      .resolves.toEqual({ archivedSessionIds: [] })
    // Unarchive is idempotent: an id that is not archived is not an error.
    await expect(controller.unarchiveSession({ sessionId: session.id }))
      .resolves.toEqual({ archivedSessionIds: [] })
  })

  it('archives every unarchived Session of one Workspace and refuses while any of them runs', async () => {
    const { controller, ctx, root } = await harness()
    const created = await controller.create({ path: stageDir(root, 'archive-all') })
    const workspace = ctx.workspaceRegistry.get(created.workspace.workspaceId)!
    for (const id of ['busy', 'idle']) {
      await createLiveSession(ctx, { id: brandString<SessionId>(id), meta: { cwd: created.workspace.path } })
      await workspace.attachSession(brandString<SessionId>(id))
    }
    const stopReporting = ctx.on('workspace/session-activity', async ({ sessionId }, next) =>
      sessionId === 'busy' ? [{ kind: 'probe' as const }, ...(await next())] : next())
    await expect(controller.archiveAllSessions({ workspaceId: created.workspace.workspaceId })).rejects.toMatchObject({
      code: 'workspace/sessions-active',
      details: { workspaceId: created.workspace.workspaceId, sessions: [{ sessionId: 'busy', activity: [{ kind: 'probe' }] }] },
    })
    expect([...ctx.workspaceRegistry.archivedSessionIds]).toEqual([])
    stopReporting()

    const archived = await controller.archiveAllSessions({ workspaceId: created.workspace.workspaceId })
    expect(new Set(archived.newlyArchivedSessionIds)).toEqual(new Set(['busy', 'idle']))
    expect(archived.archivedSessionIds).toEqual(archived.newlyArchivedSessionIds)
    await expect(controller.archiveAllSessions({ workspaceId: created.workspace.workspaceId }))
      .resolves.toEqual({ archivedSessionIds: archived.archivedSessionIds, newlyArchivedSessionIds: [] })
    await expect(controller.archiveAllSessions({ workspaceId: 'missing' as WorkspaceId }))
      .rejects.toMatchObject({ code: 'workspace/not-found' })
    const failure = new Error('registry down')
    vi.spyOn(ctx.workspaceRegistry, 'archiveAllSessions').mockRejectedValueOnce(failure)
    await expect(controller.archiveAllSessions({ workspaceId: created.workspace.workspaceId })).rejects.toBe(failure)
  })

  it('restricts batch archival to the owner and returns the committed archive and pin sets', async () => {
    const { controller, ctx, root } = await harness()
    const { workspace } = await controller.create({ path: stageDir(root, 'mixed') })
    const { workspaceId, title, path } = workspace
    const busy = brandString<SessionId>('busy')
    const idle = brandString<SessionId>('idle')
    for (const id of [busy, idle]) {
      await createLiveSession(ctx, { id, meta: { cwd: path } })
      await ctx.workspaceRegistry.get(workspaceId)!.attachSession(id)
      await controller.pinSession({ sessionId: id })
    }
    ctx.on('workspace/session-activity', async ({ sessionId }, next) =>
      sessionId === busy ? [{ kind: 'probe' as const }, ...(await next())] : next())
    const missing = brandString<WorkspaceId>('missing')
    const request = { workspaces: [
      { workspaceId, title, mainDirectory: path, sessionIds: [busy, idle] },
      { workspaceId: missing, title: 'missing', sessionIds: [] },
    ] }
    const method = 'archiveIdleSessions'
    const readers = remoteMethods(controller).find(marker => marker.method === method)?.resources
    expect(readers?.workspace?.(request)).toEqual([workspaceId, missing])
    expect(readers?.session?.(request)).toEqual([busy, idle])
    const guest = invocationContext(ctx, { kind: 'test-guest', guest: 'viewer' }, method)
    await expect(guest.workspaceController.archiveIdleSessions(request)).rejects.toMatchObject({ code: 'remote-access/denied' })
    expect(ctx.workspaceRegistry.archivedSessionIds).toEqual([])
    const owner = invocationContext(ctx, { kind: 'owner' }, method)
    await expect(owner.workspaceController.archiveIdleSessions(request)).resolves.toEqual({
      result: { newlyArchivedSessionIds: [idle], activeSessionIds: [busy], changedWorkspaceIds: [missing] },
      archivedSessionIds: [idle], pinnedSessionIds: [busy],
    })
  })

  it('identifies a failed activity check without exposing provider details or writing the batch', async () => {
    const { ctx, root, controller } = await harness()
    const { workspace: { workspaceId, title } } = await controller.create({ path: root })
    const sessionId = brandString<SessionId>('unchecked')
    await createLiveSession(ctx, { id: sessionId, meta: { cwd: root } })
    await ctx.workspaceRegistry.get(workspaceId)!.attachSession(sessionId)
    const cause = new Error('private provider detail')
    ctx.on('workspace/session-activity', async (_request, next) => {
      await next()
      throw cause
    })
    const owner = invocationContext(ctx, { kind: 'owner' }, 'archiveIdleSessions')
    const pending = owner.workspaceController.archiveIdleSessions({ workspaces: [{ workspaceId, title, sessionIds: [sessionId] }] })
    await expect(pending).rejects.toMatchObject({ name: 'RemoteError', code: 'workspace/archive-check-failed', details: {}, cause })
    await expect(pending).rejects.not.toThrow(cause.message)
    expect(ctx.workspaceRegistry.archivedSessionIds).toEqual([])
    await expect(controller.archiveAllSessions({ workspaceId })).rejects.toBe(cause)
  })

  it('automatically wakes a follow-up accepted during a failed batch write', async () => {
    const { ctx, root } = fixture()
    await mountAgentLoopTestDependencies(ctx)
    const loop = await mountAgentLoopTestHarness(ctx)
    const adapter = new MockAdapter([textResponse('done')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await loop.create(brandString<SessionId>('idle'), { provider: 'mock', model: 'mock' }, { cwd: root })
    const parked = await loop.create(brandString<SessionId>('parked'), {}, { cwd: root })
    const { controller, pool } = await mountController(ctx, root)
    const { workspace: { workspaceId, title } } = await controller.create({ path: root })
    const workspace = ctx.workspaceRegistry.get(workspaceId)!
    for (const id of [agent.id, parked.id]) await workspace.attachSession(id)
    await controller.pinSession({ sessionId: agent.id })
    const owner = invocationContext(ctx, { kind: 'owner' }, 'archiveIdleSessions')
    const stop = vi.fn()
    const cleanup = vi.fn()
    ctx.on('workspace/session-stop', stop)
    ctx.on('workspace/session-archived', cleanup)
    const message: UserMessage = {
      role: 'user', id: brandString<UserMessage['id']>('during-write'),
      source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }],
    }
    const cause = new Error('injected write failure')
    vi.spyOn(pool, 'consumeInjectedFailure').mockImplementationOnce(() => {
      agent.followup(message)
      parked.inject(message)
      expect(agent.status).toBe('idle')
      expect(agent.inbox.nextTurn).toEqual([message])
      throw cause
    })
    const request = { workspaces: [{ workspaceId, title, sessionIds: [agent.id, parked.id] }] }
    const pending = owner.workspaceController.archiveIdleSessions(request)
    await expect(pending).rejects.toMatchObject({ name: 'RemoteError', code: 'workspace/archive-write-failed', details: {}, cause })
    await expect(pending).rejects.not.toThrow(cause.message)
    await Promise.all([agent.whenIdle(), parked.whenIdle()])
    expect(adapter.requests).toHaveLength(1)
    expect(agent.inbox.nextTurn).toEqual([])
    expect(parked.inbox.nextStep).toEqual([message])
    expect(parked.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
    expect(ctx.workspaceRegistry.archivedSessionIds).toEqual([])
    expect(ctx.workspaceRegistry.pinnedSessionIds).toEqual([agent.id])
    expect(stop).not.toHaveBeenCalled()
    expect(cleanup).not.toHaveBeenCalled()
  })

  it('leaves maintenance alone and parks a wake only for the committed Session', async () => {
    const { ctx, root } = fixture()
    await mountAgentLoopTestDependencies(ctx)
    const loop = await mountAgentLoopTestHarness(ctx)
    const busy = await loop.create(brandString<SessionId>('busy'), {}, { cwd: root })
    const idle = await loop.create(brandString<SessionId>('idle'), {}, { cwd: root })
    const { controller, pool } = await mountController(ctx, root)
    const { workspace: { workspaceId, title } } = await controller.create({ path: root })
    const workspace = ctx.workspaceRegistry.get(workspaceId)!
    for (const id of [busy.id, idle.id]) await workspace.attachSession(id)
    const message: UserMessage = {
      role: 'user', id: brandString<UserMessage['id']>('queued'),
      source: { kind: 'user' }, content: [{ type: 'text', text: 'later' }],
    }
    vi.spyOn(pool, 'consumeInjectedFailure').mockImplementationOnce(() => { idle.steer(message) })
    const request = { workspaces: [{ workspaceId, title, sessionIds: [busy.id, idle.id] }] }
    const owner = invocationContext(ctx, { kind: 'owner' }, 'archiveIdleSessions')
    await busy.runMaintenance(async (signal) => {
      await expect(owner.workspaceController.archiveIdleSessions(request)).resolves.toMatchObject({
        result: { newlyArchivedSessionIds: [idle.id], activeSessionIds: [busy.id] },
      })
      expect(signal.aborted).toBe(false)
    })
    await idle.whenIdle()
    expect(idle.inbox.nextStep).toEqual([message])
    expect(idle.session.snapshotEvents().some(event => event.type === 'turn/start')).toBe(false)
  })

  it('pins only known unarchived Sessions and unpins idempotently', async () => {
    const { controller, ctx, root } = await harness()
    const created = await controller.create({ path: stageDir(root, 'pins') })
    const session = await createLiveSession(ctx, {
      id: brandString<SessionId>('pin-me'),
      meta: { cwd: created.workspace.path },
    })

    await expect(controller.pinSession({ sessionId: session.id }))
      .resolves.toEqual({ pinnedSessionIds: [session.id] })
    await expect(controller.pinSession({ sessionId: brandString<SessionId>('unknown') }))
      .rejects.toMatchObject({ code: 'session/not-found' })

    // Pinning an archived Session is a caller error, not a missing session.
    const archived = await createLiveSession(ctx, {
      id: brandString<SessionId>('stored'),
      meta: { cwd: created.workspace.path },
    })
    await controller.archiveSession({ sessionId: archived.id })
    await expect(controller.pinSession({ sessionId: archived.id }))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })

    await expect(controller.unpinSession({ sessionId: session.id }))
      .resolves.toEqual({ pinnedSessionIds: [] })
    // Unpin is idempotent: an id that is not pinned is not an error.
    await expect(controller.unpinSession({ sessionId: session.id }))
      .resolves.toEqual({ pinnedSessionIds: [] })
  })

  it('replaces the resources of the environment a Workspace owns', async () => {
    const { controller, ctx, root } = await harness()
    const environments = ctx.workspaceRegistry.environments
    const shop = stageDir(root, 'shop')
    const docs = stageDir(root, 'docs')
    const { workspace } = await controller.create({ path: shop })
    const environmentId = workspace.defaultEnvironmentId
    const { createdAt } = environments.require(environmentId)

    const { environment: changed } = await controller.updateEnvironment({ environmentId, resources: dirs(docs, shop) })
    expect(changed).toEqual({ environmentId, resources: [{ kind: 'dir', path: docs }, { kind: 'dir', path: shop }], createdAt, updatedAt: expect.any(String) })
    expect(changed).toEqual(viewOf(environments.require(environmentId)))
    // The Workspace keeps the environment, and its row reports the new main directory.
    await expect(controller.create({ path: docs })).resolves.toMatchObject({
      created: false, workspace: { workspaceId: workspace.workspaceId, defaultEnvironmentId: environmentId, path: docs },
    })

    await expect(controller.updateEnvironment({ environmentId, resources: dirs(shop) })).resolves.toMatchObject({
      environment: { environmentId, resources: [{ kind: 'dir', path: shop }] },
    })
    // Dropping a directory from the record touches no directory.
    expect(existsSync(docs)).toBe(true)
  })

  it('reports which resources are unavailable now, also for a list no environment stores', async () => {
    const { controller, root } = await harness()
    const shop = stageDir(root, 'shop')
    const docs = stageDir(root, 'docs')
    const { workspace } = await controller.create({ path: shop })
    await controller.updateEnvironment({ environmentId: workspace.defaultEnvironmentId, resources: dirs(shop, docs) })
    await expect(controller.checkResources({ resources: dirs(shop, docs) })).resolves.toEqual({ unavailable: [] })
    // A stored directory that disappears is reported, and so is one that was never stored.
    rmSync(docs, { recursive: true })
    const never = join(root, 'never-there')
    await expect(controller.checkResources({ resources: dirs(never, shop, docs) })).resolves.toEqual({ unavailable: dirs(never, docs) })
  })

  it('maps a refused directory list and an unknown environment to stable failures', async () => {
    const { controller, ctx, root } = await harness()
    const environments = ctx.workspaceRegistry.environments
    const directory = stageDir(root, 'kept')
    const missing = join(root, 'missing')
    const environmentId = (await controller.create({ path: directory })).workspace.defaultEnvironmentId
    const kept = environments.require(environmentId)

    await expect(controller.updateEnvironment({ environmentId, resources: dirs(directory, missing) })).rejects.toMatchObject({
      code: 'workspace/environment-resources-invalid',
      details: { resources: dirs(directory, missing) },
      cause: expect.any(EnvironmentResourcesInvalidError),
    })
    await expect(controller.updateEnvironment({ environmentId, resources: dirs(directory, directory) })).rejects.toMatchObject({
      code: 'workspace/environment-resources-invalid', details: { resources: dirs(directory, directory) },
    })
    await expect(controller.updateEnvironment({ environmentId, resources: dirs() })).rejects.toMatchObject({
      code: 'workspace/environment-resources-invalid', details: { resources: dirs() },
    })
    await expect(controller.updateEnvironment({ environmentId: 'missing' as EnvironmentId, resources: dirs(directory) })).rejects.toMatchObject({
      code: 'workspace/environment-not-found',
      message: 'environment "missing" not found',
      details: { environmentId: 'missing' },
      cause: expect.any(EnvironmentUnknownError),
    })
    expect(environments.require(environmentId)).toEqual(kept)
  })

  it('propagates an unexpected failure of an environment write as it is', async () => {
    const { controller, ctx, root } = await harness()
    const { workspace: created } = await controller.create({ path: stageDir(root, 'project') })
    const failure = new Error('environment storage failed')

    vi.spyOn(ctx.workspaceRegistry.environments, 'setResources').mockRejectedValueOnce(failure)
    await expect(controller.updateEnvironment({ environmentId: created.defaultEnvironmentId, resources: dirs(created.path) }))
      .rejects.toBe(failure)
  })
})

describe('WorkspaceController follow', () => {
  it('seeds a new feed from existing rows and rejects an inconsistent registry commit', async () => {
    const { ctx, root } = await harness()
    const existing = await ctx.workspaceRegistry.create(stageDir(root, 'existing'))
    const feed = new WorkspaceFeed(ctx)
    expect(feed.baseline()).toMatchObject({
      items: [{ workspaceId: existing.id }],
    })

    expect(() => {
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: '',
        key: '',
        operation: 'put',
        value: {
          initialized: true,
          workspaceIds: ['missing'],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      })
    }).toThrow(expect.objectContaining({
      errors: expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('references missing Workspace "missing"') })]),
    }))
  })

  it('rejects a committed Workspace record that names a missing environment', async () => {
    const { ctx, root } = await harness()
    const existing = await ctx.workspaceRegistry.create(stageDir(root, 'existing'))

    // The registry refuses to store such a record, so the commit is announced directly.
    expect(() => {
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        key: existing.id,
        operation: 'put',
        value: {
          title: existing.title,
          defaultEnvironmentId: 'missing-environment',
          sessionIds: [],
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        },
      })
    }).toThrow(expect.objectContaining({
      errors: [expect.objectContaining({ code: 'ENVIRONMENT_UNKNOWN', environmentId: 'missing-environment' })],
    }))
  })

  it('publishes the new main directory of the Workspace whose environment changed and nothing for another', async () => {
    const { controller, ctx, root } = await harness()
    const firstPath = stageDir(root, 'first')
    const first = await ctx.workspaceRegistry.create(firstPath)
    const otherPath = stageDir(root, 'other')
    const other = await ctx.workspaceRegistry.create(otherPath)
    const abort = new AbortController()
    const iterator = controller.follow(abort.signal)[Symbol.asyncIterator]()
    await nextFrame(iterator)

    const moved = stageDir(root, 'moved')
    // The environment changes at a later instant than the Workspace record did.
    await new Promise(resolve => setTimeout(resolve, 5))
    const changed = await ctx.workspaceRegistry.environments.setResources(
      first.defaultEnvironmentId, [{ kind: 'dir', path: moved }, { kind: 'dir', path: firstPath }],
    )
    // The view carries the environment's later instant, so a client keeps it over a view from before the change.
    expect(Date.parse(changed.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt))
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'environment',
      environment: {
        environmentId: first.defaultEnvironmentId,
        resources: [{ kind: 'dir', path: moved }, { kind: 'dir', path: firstPath }],
        createdAt: changed.createdAt,
        updatedAt: changed.updatedAt,
      },
    })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'upsert',
      workspace: { workspaceId: first.id, defaultEnvironmentId: first.defaultEnvironmentId, path: moved, updatedAt: changed.updatedAt },
    })
    // The next frame is this later change, so the environment change published nothing for the other Workspace.
    await controller.rename({ workspaceId: other.id, title: 'still elsewhere' })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'upsert', workspace: { workspaceId: other.id, title: 'still elsewhere', path: otherPath },
    })

    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('starts a fresh feed with existing pins and follows their removal', async () => {
    const { controller, ctx, root } = await harness()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('already-pinned'), meta: { cwd: root } })
    await controller.pinSession({ sessionId: session.id })
    const feed = new WorkspaceFeed(ctx)
    const abort = new AbortController()
    const iterator = feed.follow(abort.signal)[Symbol.asyncIterator]()
    try {
      await expect(nextFrame(iterator)).resolves.toMatchObject({
        type: 'baseline', value: { pinnedSessionIds: [session.id] },
      })
      await controller.unpinSession({ sessionId: session.id })
      await expect(nextFrame(iterator)).resolves.toEqual({ type: 'pinned', pinnedSessionIds: [] })
    } finally {
      abort.abort()
      await iterator.return?.()
    }
  })

  it('starts with a complete baseline and emits committed increments in domain order', async () => {
    const { controller, ctx, root } = await harness()
    const abort = new AbortController()
    const iterator = controller.follow(abort.signal)[Symbol.asyncIterator]()
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'baseline',
      value: { items: [], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
    })

    // The environment of a new Workspace precedes the Workspace that names it.
    const first = await controller.create({ path: stageDir(root, 'first') })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'environment', environment: viewOf(ctx.workspaceRegistry.environments.require(first.workspace.defaultEnvironmentId)),
    })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'upsert', workspace: { workspaceId: first.workspace.workspaceId, defaultEnvironmentId: first.workspace.defaultEnvironmentId },
    })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'order', workspaceIds: [first.workspace.workspaceId],
    })
    await controller.rename({ workspaceId: first.workspace.workspaceId, title: 'renamed' })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'upsert', workspace: { title: 'renamed' },
    })

    const second = await controller.create({ path: stageDir(root, 'second') })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'environment', environment: { environmentId: second.workspace.defaultEnvironmentId },
    })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'upsert', workspace: { workspaceId: second.workspace.workspaceId },
    })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'order', workspaceIds: [second.workspace.workspaceId, first.workspace.workspaceId],
    })
    await controller.insertBefore({
      workspaceId: first.workspace.workspaceId,
      beforeWorkspaceId: second.workspace.workspaceId,
    })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'order',
      workspaceIds: [first.workspace.workspaceId, second.workspace.workspaceId],
    })

    const session = await createLiveSession(ctx, {
      id: brandString<SessionId>('archived'),
      meta: { cwd: first.workspace.path },
    })
    await controller.archiveSession({ sessionId: session.id })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'archived', archivedSessionIds: [session.id],
    })
    // Unarchive rides the same complete-set increment: no new frame type.
    await controller.unarchiveSession({ sessionId: session.id })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'archived', archivedSessionIds: [],
    })
    await controller.pinSession({ sessionId: session.id })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'pinned', pinnedSessionIds: [session.id],
    })
    // Unpin rides the same complete-set increment: no new frame type.
    await controller.unpinSession({ sessionId: session.id })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'pinned', pinnedSessionIds: [],
    })
    // The registry deletes a Workspace's environment after the Workspace.
    await controller.delete({ workspaceId: second.workspace.workspaceId })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'order', workspaceIds: [first.workspace.workspaceId],
    })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'remove', workspaceId: second.workspace.workspaceId,
    })
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'environmentRemoved', environmentId: second.workspace.defaultEnvironmentId,
    })

    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('follows only the Workspaces and Sessions a non-owner may follow', async () => {
    const { controller, ctx, root } = await harness()
    // oxlint-disable-next-line typescript/unbound-method -- the assertion inspects the spy and never calls it.
    expect(ctx.typert.resources.register).toHaveBeenCalledWith('workspace', { field: 'workspaceId' })
    const shown = await controller.create({ path: stageDir(root, 'shown') })
    const hiddenWorkspace = await controller.create({ path: stageDir(root, 'hidden') })
    const shownId = shown.workspace.workspaceId
    const hiddenId = hiddenWorkspace.workspace.workspaceId
    const shared = await createLiveSession(ctx, { id: brandString<SessionId>('shared'), meta: { cwd: shown.workspace.path } })
    const secret = await createLiveSession(ctx, { id: brandString<SessionId>('secret'), meta: { cwd: shown.workspace.path } })
    const workspace = ctx.workspaceRegistry.get(shownId)
    if (workspace === undefined) throw new Error('fixture Workspace disappeared')
    await workspace.attachSession(shared.id)
    await workspace.attachSession(secret.id)
    await controller.pinSession({ sessionId: shared.id })
    await controller.pinSession({ sessionId: secret.id })
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [
        { role: FOLLOWER, resource: { kind: 'global' } },
        { role: WORKSPACE_VIEWER, resource: { kind: 'workspace', id: shownId } },
        { role: SESSION_VIEWER, resource: { kind: 'session', id: shared.id } },
      ],
    })
    const guest: Principal = { kind: 'test-guest', guest: 'workspace-controller' }
    const abort = new AbortController()
    const iterator = invocationContext(ctx, guest).workspaceController.follow(abort.signal)[Symbol.asyncIterator]()
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'baseline',
      value: {
        items: [expect.objectContaining({ workspaceId: shownId, sessionIds: [shared.id] })],
        environments: [expect.objectContaining({ environmentId: shown.workspace.defaultEnvironmentId })],
        archivedSessionIds: [],
        pinnedSessionIds: [shared.id],
      },
    })

    await controller.rename({ workspaceId: hiddenId, title: 'still hidden' })
    await controller.rename({ workspaceId: shownId, title: 'renamed' })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'upsert', workspace: { workspaceId: shownId, title: 'renamed', sessionIds: [shared.id] },
    })
    await controller.unpinSession({ sessionId: secret.id })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'pinned', pinnedSessionIds: [shared.id] })
    await controller.unpinSession({ sessionId: shared.id })
    await controller.archiveSession({ sessionId: secret.id })
    await controller.archiveSession({ sessionId: shared.id })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'pinned', pinnedSessionIds: [] })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'archived', archivedSessionIds: [] })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'archived', archivedSessionIds: [shared.id] })
    // The deletion of a Workspace the guest never received sends no `remove`; the id of its environment reaches every caller.
    await controller.delete({ workspaceId: hiddenId })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'order', workspaceIds: [shownId] })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environmentRemoved', environmentId: hiddenWorkspace.workspace.defaultEnvironmentId })
    await controller.delete({ workspaceId: shownId })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'order', workspaceIds: [] })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'remove', workspaceId: shownId })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environmentRemoved', environmentId: shown.workspace.defaultEnvironmentId })

    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('sends a non-owner a replace increment when a delivered Workspace loses visibility, so it can reappear', async () => {
    const { controller, ctx, root } = await harness()
    const firstWorkspace = (await controller.create({ path: stageDir(root, 'first') })).workspace
    const first = firstWorkspace.workspaceId
    const second = (await controller.create({ path: stageDir(root, 'second') })).workspace.workspaceId
    // One Remote call reads its bindings once, so visibility changes during the stream come from the condition.
    const allowedWorkspaces = new Set<string>([first, second])
    const stillShared: RemoteAccessCondition<'workspace'> = ({ resource }) =>
      allowedWorkspaces.has(resource.id) ? { kind: 'allow' } : { kind: 'deny', reason: 'test:unshared' }
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [
        { role: FOLLOWER, resource: { kind: 'global' } },
        ...[first, second].map(id => ({ role: WORKSPACE_VIEWER, resource: { kind: 'workspace', id } as const, condition: stillShared })),
      ],
    })
    const abort = new AbortController()
    const iterator = invocationContext(ctx, { kind: 'test-guest', guest: 'withdrawn' }).workspaceController.follow(abort.signal)[Symbol.asyncIterator]()
    const ids = (frame: WorkspaceFollowFrame): string[] =>
      frame.type === 'baseline' || frame.type === 'replace' ? frame.value.items.map(item => item.workspaceId).sort() : []
    const opening = await nextFrame(iterator)
    expect(opening.type).toBe('baseline')
    expect(ids(opening)).toEqual([first, second].sort())

    // Revoked: the next change replaces the state instead of sending a `remove` the Client would never undo.
    allowedWorkspaces.delete(first)
    await controller.rename({ workspaceId: first, title: 'revoked' })
    const withoutFirst = await nextFrame(iterator)
    expect(withoutFirst.type).toBe('replace')
    expect(ids(withoutFirst)).toEqual([second])
    allowedWorkspaces.delete(second)
    const thirdWorkspace = (await controller.create({ path: stageDir(root, 'third') })).workspace
    const third = thirdWorkspace.workspaceId
    const empty = await nextFrame(iterator)
    expect(empty.type).toBe('replace')
    expect(ids(empty)).toEqual([])
    expect(empty).toMatchObject({ value: { environments: [] } })
    // A Workspace deletion reaches only a Client that received the Workspace.
    await controller.delete({ workspaceId: third })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'order', workspaceIds: [] })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environmentRemoved', environmentId: thirdWorkspace.defaultEnvironmentId })

    // Restored: the Workspace reappears through an ordinary upsert, after the default environment the last replace withheld.
    allowedWorkspaces.add(first)
    await controller.rename({ workspaceId: first, title: 'restored' })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'environment', environment: { environmentId: firstWorkspace.defaultEnvironmentId, resources: [{ kind: 'dir', path: firstWorkspace.path }] },
    })
    await expect(nextFrame(iterator)).resolves.toMatchObject({ type: 'upsert', workspace: { workspaceId: first, title: 'restored' } })

    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('withholds the changed environment of a Workspace a non-owner lost, and replaces the state', async () => {
    const { controller, ctx, root } = await harness()
    const environments = ctx.workspaceRegistry.environments
    const keptPath = stageDir(root, 'kept')
    const kept = (await controller.create({ path: keptPath })).workspace
    const lostPath = stageDir(root, 'lost')
    const lost = (await controller.create({ path: lostPath })).workspace
    // One Remote call reads its bindings once, so visibility changes during the stream come from the condition.
    const allowedWorkspaces = new Set<string>([kept.workspaceId, lost.workspaceId])
    const stillShared: RemoteAccessCondition<'workspace'> = ({ resource }) =>
      allowedWorkspaces.has(resource.id) ? { kind: 'allow' } : { kind: 'deny', reason: 'test:unshared' }
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [
        { role: FOLLOWER, resource: { kind: 'global' } },
        ...[kept.workspaceId, lost.workspaceId].map(id => (
          { role: WORKSPACE_VIEWER, resource: { kind: 'workspace', id } as const, condition: stillShared }
        )),
      ],
    })
    const abort = new AbortController()
    const iterator = invocationContext(ctx, { kind: 'test-guest', guest: 'environment-after-loss' })
      .workspaceController.follow(abort.signal)[Symbol.asyncIterator]()
    await expect(nextFrame(iterator)).resolves.toMatchObject({ type: 'baseline', value: { items: [{}, {}] } })

    // The folder list written after the loss never reaches the guest: the state is replaced without the Workspace.
    allowedWorkspaces.delete(lost.workspaceId)
    await environments.setResources(lost.defaultEnvironmentId, dirs(stageDir(root, 'after-loss'), lostPath))
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'replace',
      value: {
        items: [expect.objectContaining({ workspaceId: kept.workspaceId })],
        environments: [viewOf(environments.require(kept.defaultEnvironmentId))],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    // The lost Workspace's own change that follows sends nothing; the next frames are the kept Workspace's.
    const changed = await environments.setResources(kept.defaultEnvironmentId, dirs(keptPath, stageDir(root, 'kept-beside')))
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environment', environment: viewOf(changed) })
    await expect(nextFrame(iterator)).resolves.toMatchObject({ type: 'upsert', workspace: { workspaceId: kept.workspaceId } })

    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('gives the owner the default environment of every Workspace, in Workspace order', async () => {
    const { controller, ctx, root } = await harness()
    const environments = ctx.workspaceRegistry.environments
    const older = await ctx.workspaceRegistry.create(stageDir(root, 'older'))
    const newer = await ctx.workspaceRegistry.create(stageDir(root, 'newer'))
    await environments.setResources(older.defaultEnvironmentId, dirs(stageDir(root, 'beside'), stageDir(root, 'older')))
    const abort = new AbortController()
    const iterator = controller.follow(abort.signal)[Symbol.asyncIterator]()

    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'baseline',
      value: {
        items: [
          expect.objectContaining({ workspaceId: newer.id, defaultEnvironmentId: newer.defaultEnvironmentId }),
          expect.objectContaining({ workspaceId: older.id, defaultEnvironmentId: older.defaultEnvironmentId }),
        ],
        environments: [newer, older].map(workspace => viewOf(environments.require(workspace.defaultEnvironmentId))),
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })

    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('gives a non-owner only the default environments of the Workspaces delivered to it', async () => {
    const { controller, ctx, root } = await harness()
    const environments = ctx.workspaceRegistry.environments
    const shownPath = stageDir(root, 'shown')
    const shown = (await controller.create({ path: shownPath })).workspace
    const hiddenPath = stageDir(root, 'hidden')
    const hidden = (await controller.create({ path: hiddenPath })).workspace
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [
        { role: FOLLOWER, resource: { kind: 'global' } },
        { role: WORKSPACE_VIEWER, resource: { kind: 'workspace', id: shown.workspaceId } },
      ],
    })
    const abort = new AbortController()
    const iterator = invocationContext(ctx, { kind: 'test-guest', guest: 'environments' })
      .workspaceController.follow(abort.signal)[Symbol.asyncIterator]()
    await expect(nextFrame(iterator)).resolves.toEqual({
      type: 'baseline',
      value: {
        items: [expect.objectContaining({ workspaceId: shown.workspaceId })],
        environments: [viewOf(environments.require(shown.defaultEnvironmentId))],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })

    // A change of an environment whose Workspace the guest did not receive publishes nothing to the guest.
    await environments.setResources(hidden.defaultEnvironmentId, dirs(stageDir(root, 'hidden-beside'), hiddenPath))
    // A change of the delivered Workspace's environment reaches the guest, followed by the Workspace.
    const moved = stageDir(root, 'moved')
    const changed = await environments.setResources(shown.defaultEnvironmentId, dirs(moved, shownPath))
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environment', environment: viewOf(changed) })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'upsert', workspace: { workspaceId: shown.workspaceId, defaultEnvironmentId: shown.defaultEnvironmentId, path: moved },
    })

    // A Workspace created out of the guest's sight brings neither its environment nor its row.
    const later = (await controller.create({ path: stageDir(root, 'later') })).workspace
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'order', workspaceIds: [shown.workspaceId] })
    await environments.setResources(later.defaultEnvironmentId, dirs(stageDir(root, 'later-beside')))

    // Once the Workspace is deleted, its environment is reported deleted after it.
    await controller.delete({ workspaceId: shown.workspaceId })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'order', workspaceIds: [] })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'remove', workspaceId: shown.workspaceId })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environmentRemoved', environmentId: shown.defaultEnvironmentId })

    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('gives a late reader the environment a new Workspace had when it was committed, also after both were deleted', async () => {
    const { ctx, root } = await harness()
    const environments = ctx.workspaceRegistry.environments
    /** Workspaces the guest may follow; the policy lists its bindings again at every check. */
    const shared: WorkspaceId[] = []
    ctx.remoteAccess.registerPolicy('test-guest', {
      bindings: () => [
        { role: FOLLOWER, resource: { kind: 'global' } },
        ...shared.map(id => ({ role: WORKSPACE_VIEWER, resource: { kind: 'workspace', id } as const })),
      ],
    })
    const abort = new AbortController()
    const iterator = invocationContext(ctx, { kind: 'test-guest', guest: 'late-reader' })
      .workspaceController.follow(abort.signal)[Symbol.asyncIterator]()
    await expect(nextFrame(iterator)).resolves.toMatchObject({ type: 'baseline', value: { items: [], environments: [] } })

    // A follower that reads slowly takes none of these changes before the last one is committed.
    const createdPath = stageDir(root, 'created')
    const workspace = await ctx.workspaceRegistry.create(createdPath)
    const workspaceId = workspace.id
    shared.push(workspaceId)
    const created = environments.require(workspace.defaultEnvironmentId)
    const moved = stageDir(root, 'moved')
    const changed = await environments.setResources(created.id, dirs(moved, createdPath))
    await expect(ctx.workspaceRegistry.delete(workspaceId)).resolves.toBe(true)
    expect(environments.get(created.id)).toBeUndefined()

    // Every upsert follows the environment it names, in the state that upsert was committed with.
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environment', environment: viewOf(created) })
    await expect(nextFrame(iterator)).resolves.toMatchObject({
      type: 'upsert', workspace: { workspaceId, defaultEnvironmentId: created.id, path: createdPath },
    })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'order', workspaceIds: [workspaceId] })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environment', environment: viewOf(changed) })
    await expect(nextFrame(iterator)).resolves.toMatchObject({ type: 'upsert', workspace: { workspaceId, path: moved } })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'order', workspaceIds: [] })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'remove', workspaceId })
    await expect(nextFrame(iterator)).resolves.toEqual({ type: 'environmentRemoved', environmentId: created.id })

    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it('ignores unrelated domain writes and closes active followers on disposal', async () => {
    const { controller, ctx, root } = await harness()
    const abort = new AbortController()
    const iterator = controller.follow(abort.signal)[Symbol.asyncIterator]()
    await nextFrame(iterator)
    ctx.emit('domain/changed', {
      domain: 'other', table: 'records', key: 'x', operation: 'put', value: {},
    })
    ctx.emit('domain/changed', {
      domain: 'workspace', table: '', key: '', operation: 'deleted',
    })
    ctx.emit('domain/changed', {
      domain: 'workspace', table: 'other', key: 'x', operation: 'put', value: {},
    })
    ctx.emit('domain/changed', {
      domain: 'workspace', table: 'workspaces', key: 'unknown', operation: 'deleted',
    })
    const pending = iterator.next()
    const created = await controller.create({ path: stageDir(root, 'visible') })
    await expect(pending).resolves.toMatchObject({ value: { type: 'environment' } })
    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'upsert' } })
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { type: 'order', workspaceIds: [created.workspace.workspaceId] },
    })

    const closing = iterator.next()
    await ctx.fiber.dispose()
    roots.splice(roots.indexOf(ctx), 1)
    await expect(closing).resolves.toEqual({ done: true, value: undefined })
  })
})

describe('first-use Remote', () => {
  it('reuses an initialized Workspace without looking up system Documents', async () => {
    const { controller, ctx, root } = await harness({ systemDocuments: true })
    const workspace = await ctx.workspaceRegistry.initializeDefault(async () => root)
    const signal = AbortSignal.abort()
    await expect(controller.initializeDefault(signal))
      .resolves.toMatchObject({ workspace: { workspaceId: workspace!.id, path: root, title: basename(root) } })
  })

  it('returns a durable Workspace named after its fixed directory without allocating a Session', async () => {
    const { controller, ctx, root } = await harness()
    const signal = new AbortController().signal
    const result = await controller.initializeDefault(signal)
    expect(result!.workspace.path).toBe(join(root, 'deepseek-harness', DEFAULT_WORKSPACE_DIRECTORY))
    expect(result!.workspace.title).toBe(DEFAULT_WORKSPACE_DIRECTORY)
    expect(existsSync(result!.workspace.path)).toBe(true)
    expect(ctx.sessions.list()).toEqual([])
    expect(await controller.initializeDefault(signal)).toEqual(result)
  })

  it('skips ineligible first use and propagates preparation failures', async () => {
    const { controller, ctx, root } = await harness()
    await ctx.workspaceRegistry.create(root)
    await expect(controller.initializeDefault(new AbortController().signal))
      .resolves.toBeUndefined()
    vi.spyOn(ctx.workspaceRegistry, 'initializeDefault').mockRejectedValueOnce(new Error('permission denied'))
    await expect(controller.initializeDefault(new AbortController().signal))
      .rejects.toThrow('permission denied')
  })
})
