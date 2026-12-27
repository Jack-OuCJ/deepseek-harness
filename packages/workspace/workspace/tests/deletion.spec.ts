/** Permanent Session deletion through the workspace registry. @module */
import { brandString } from '@deepseek-ai/dsh-brand'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import type { StorageBackend } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId, type SessionOrigin } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionDeletionReservation,
  SessionPersistenceRevision,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import WorkspaceRegistry, {
  WorkspaceSessionDeleteFailedError,
  WorkspaceSessionDeleteOriginError,
  WorkspaceSessionDeleteUnsupportedError,
  WorkspaceSessionReleaseTimeoutError,
  WorkspaceUnknownSessionError,
  type WorkspaceDomainState,
  type WorkspaceRecord,
} from '../src/index.ts'
import { collectDeletionSet } from '../src/deletion.ts'

const id = (value: string): SessionId => brandString<SessionId>(value)

interface Lineage {
  readonly parent?: string
  readonly origin?: SessionOrigin
}

const header = (value: string, cwd: string | undefined, lineage: Lineage = {}): SessionHeader => ({
  version: SESSION_FORMAT_VERSION,
  id: id(value),
  createdAt: 1,
  isSeeded: false,
  ...(cwd === undefined ? {} : { cwd }),
  ...(lineage.parent === undefined ? {} : { parentSession: id(lineage.parent) }),
  ...(lineage.origin === undefined ? {} : { origin: lineage.origin }),
})

/** In-memory session persistence with the deletion members and injectable faults. */
class FakePersistence {
  readonly stored = new Map<SessionId, SessionHeader>()
  readonly heldElsewhere = new Set<SessionId>()
  readonly reserved = new Set<SessionId>()
  deleteSupported = true
  reserveFailure: SessionId | undefined
  deleteFailure: SessionId | undefined
  releaseFailure = false
  statFailure: Error | undefined

  constructor(headers: readonly SessionHeader[]) {
    for (const entry of headers) this.stored.set(entry.id, entry)
  }

  list(): Promise<SessionPersistenceSnapshot[]> {
    return Promise.resolve([...this.stored.values()].map(entry => this.snapshot(entry)))
  }

  stat(sessionId: SessionId): Promise<SessionPersistenceSnapshot | undefined> {
    if (this.statFailure !== undefined) return Promise.reject(this.statFailure)
    const entry = this.stored.get(sessionId)
    return Promise.resolve(entry === undefined ? undefined : this.snapshot(entry))
  }

  capabilities(): { readonly delete: boolean } {
    return { delete: this.deleteSupported }
  }

  reserveDeletion(sessionId: SessionId): Promise<SessionDeletionReservation> {
    if (this.heldElsewhere.has(sessionId)) return Promise.reject(new SessionAlreadyOwnedError(sessionId))
    if (sessionId === this.reserveFailure) return Promise.reject(new Error(`session "${sessionId}" is owned`))
    this.reserved.add(sessionId)
    let ended = false
    const release = (): Promise<void> => {
      if (ended) return Promise.resolve()
      ended = true
      this.reserved.delete(sessionId)
      return this.releaseFailure ? Promise.reject(new Error('lock release exploded')) : Promise.resolve()
    }
    return Promise.resolve({
      delete: async (): Promise<void> => {
        if (sessionId === this.deleteFailure) throw new Error(`removing "${sessionId}" failed`)
        ended = true
        this.reserved.delete(sessionId)
        this.stored.delete(sessionId)
      },
      release,
      [Symbol.asyncDispose]: release,
    })
  }

  private snapshot(entry: SessionHeader): SessionPersistenceSnapshot {
    return { header: entry, revision: brandString<SessionPersistenceRevision>(`rev-${entry.id}`) }
  }
}

/** Domain backend whose global writes fail while `faults.global` is set. */
function faultyBackend(pool: MemoryMediaPool, faults: { global: boolean }): StorageBackend {
  const inner = new MemoryStorageBackend(pool)
  return {
    kv: {
      open: async (descriptor) => {
        const unit = await inner.kv.open(descriptor)
        return {
          loadAll: () => unit.loadAll(),
          putRecord: (table, key, value) => unit.putRecord(table, key, value),
          deleteRecord: (table, key) => unit.deleteRecord(table, key),
          deleteRecords: (table, keys) => unit.deleteRecords(table, keys),
          setGlobal: async (value) => {
            if (faults.global) throw new Error('global write exploded')
            await unit.setGlobal(value)
          },
          close: () => unit.close(),
        }
      },
    },
    close: () => inner.close(),
  }
}

interface HarnessOptions {
  readonly pool?: MemoryMediaPool
  readonly persistence: FakePersistence
  readonly live?: SessionHeader[]
  readonly faults?: { global: boolean }
  readonly deleteReleaseTimeoutMs?: number
  /** Leave out the live Session store, as compositions without one do. */
  readonly withoutSessions?: boolean
}

async function harness(options: HarnessOptions) {
  const pool = options.pool ?? new MemoryMediaPool()
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', faultyBackend(pool, options.faults ?? { global: false }))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  ctx.provide('sessionPersistence', options.persistence as never)
  const live = new Map((options.live ?? []).map(entry => [entry.id, { header: entry }]))
  if (options.withoutSessions !== true) {
    ctx.provide('sessions', {
      get: (sessionId: SessionId) => live.get(sessionId),
      list: () => [...live.values()],
    } as never)
  }
  const events: string[] = []
  ctx.on('workspace/session-stop', ({ sessionIds }) => { events.push(`stop:${sessionIds.join(',')}`) })
  ctx.on('workspace/session-deleted', ({ sessionIds }) => { events.push(`deleted:${sessionIds.join(',')}`) })
  ctx.on('workspace/session-archived', ({ sessionId }) => { events.push(`archived:${sessionId}`) })
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    events.push(`activity:${sessionId}`)
    return next()
  })
  const fiber = await ctx.plugin(WorkspaceRegistry, {
    ...(options.deleteReleaseTimeoutMs === undefined ? {} : { deleteReleaseTimeoutMs: options.deleteReleaseTimeoutMs }),
  })
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  return { ctx, fiber, pool, registry: ctx.workspaceRegistry, events, live, warn }
}

function storedState(pool: MemoryMediaPool): WorkspaceDomainState {
  return pool.media.get('workspace')!.global as WorkspaceDomainState
}

function storedRecords(pool: MemoryMediaPool): WorkspaceRecord[] {
  return [...pool.media.get('workspace')!.tables.get('workspaces')!.values()] as WorkspaceRecord[]
}

let base: string | undefined

async function makeDir(name: string): Promise<string> {
  base ??= await realpath(await mkdtemp(join(tmpdir(), 'dsh-workspace-delete-')))
  const dir = join(base, name)
  await mkdir(dir, { recursive: true })
  return dir
}

afterEach(async () => {
  if (base !== undefined) await rm(base, { recursive: true, force: true })
  base = undefined
})

/** A root with a subagent, a nested subagent, a side conversation, and an ordinary fork. */
async function family(dir: string): Promise<SessionHeader[]> {
  return [
    header('root', dir),
    header('agent', dir, { parent: 'root', origin: 'subagent' }),
    header('nested', dir, { parent: 'agent', origin: 'subagent' }),
    header('side', dir, { parent: 'root', origin: 'side' }),
    header('fork', dir, { parent: 'root' }),
    header('other', dir),
  ]
}

describe('deletion set', () => {
  it('follows only subagent and side children from the root, breadth first', () => {
    const headers = [
      header('root', undefined),
      header('nested', undefined, { parent: 'agent', origin: 'subagent' }),
      header('agent', undefined, { parent: 'root', origin: 'subagent' }),
      header('agent', undefined, { parent: 'root', origin: 'subagent' }),
      header('side', undefined, { parent: 'root', origin: 'side' }),
      header('historical-fork', undefined, { parent: 'root' }),
      header('rewind', undefined, { parent: 'root', origin: 'rewind' }),
      header('cycle', undefined, { parent: 'nested', origin: 'side' }),
      header('root', undefined, { parent: 'cycle', origin: 'side' }),
    ]
    expect(collectDeletionSet(id('root'), headers)).toEqual(['root', 'agent', 'side', 'nested', 'cycle'])
    expect(collectDeletionSet(id('lonely'), headers)).toEqual(['lonely'])
  })
})

describe('WorkspaceRegistry.deleteArchivedSession', () => {
  it('clears a guarded ghost only after unbinding and never deletes a missing log', async () => {
    const root = header('gone', undefined)
    const persistence = new FakePersistence([root])
    const { ctx, registry, events } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    await registry.archiveSession(root.id)
    persistence.stored.clear()
    persistence.deleteFailure = root.id
    events.length = 0
    const remove = registry.registerSessionDeletionGuard(() => true)
    await expect(registry.deleteArchivedSession(root.id)).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_DELETE_GUARDED' })
    expect(registry.archivedSessionIds).toEqual([root.id])
    await remove()
    await expect(registry.deleteArchivedSession(root.id)).resolves.toEqual([])
    expect(registry.archivedSessionIds).toEqual([])
    expect(persistence.reserved.size).toBe(0)
    expect(events.filter(event => !event.startsWith('activity:'))).toEqual([])
    await expect(registry.deleteArchivedSession(root.id)).rejects.toMatchObject({ code: 'WORKSPACE_ARCHIVED_SESSION_DELETE_REFUSED' })
  })

  it('keeps history and archive state when the reserved log cannot be verified', async () => {
    const root = header('unreadable', undefined)
    const persistence = new FakePersistence([root])
    const { ctx, registry } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    await registry.archiveSession(root.id)
    persistence.statFailure = new Error('stat unavailable')
    await expect(registry.deleteArchivedSession(root.id)).rejects.toThrow('stat unavailable')
    expect(persistence.stored.has(root.id)).toBe(true)
    expect(registry.archivedSessionIds).toEqual([root.id])
    expect(persistence.reserved.size).toBe(0)
  })

  it('requires deletion support and a complete release before reserving any log', async () => {
    const root = header('held', undefined)
    const persistence = new FakePersistence([root])
    const { ctx, registry, live } = await harness({ persistence, live: [root] })
    onTestFinished(() => ctx.fiber.dispose())
    await registry.archiveSession(root.id)
    const reserve = vi.spyOn(persistence, 'reserveDeletion')
    const release = vi.fn(() => Promise.resolve())
    persistence.deleteSupported = false
    await expect(registry.deleteArchivedSession(root.id, release)).rejects.toBeInstanceOf(WorkspaceSessionDeleteUnsupportedError)
    expect(release).not.toHaveBeenCalled()
    persistence.deleteSupported = true
    await expect(registry.deleteArchivedSession(root.id)).rejects.toMatchObject({ code: 'WORKSPACE_ARCHIVED_SESSION_DELETE_REFUSED' })
    await expect(registry.deleteArchivedSession(root.id, release)).rejects.toMatchObject({
      code: 'WORKSPACE_ARCHIVED_SESSION_DELETE_REFUSED',
    })
    expect(reserve).not.toHaveBeenCalled()
    expect(live.has(root.id)).toBe(true)
    expect(registry.archivedSessionIds).toEqual([root.id])
    expect(registry.isSessionDeleting(root.id)).toBe(false)
  })

  it('refuses unarchived, active and parent Sessions before any release, stop or reservation', async () => {
    const dir = await makeDir('single-only')
    const persistence = new FakePersistence(await family(dir))
    const { ctx, registry, live, events } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    for (const value of ['root', 'other', 'side', 'nested']) await registry.archiveSession(id(value))
    live.set(id('live-child'), { header: header('live-child', dir, { parent: 'side', origin: 'side' }) })
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      return sessionId === id('other') ? [{ kind: 'probe' }, ...rest] : rest
    })
    events.length = 0
    const reserve = vi.spyOn(persistence, 'reserveDeletion')
    const release = vi.fn(() => Promise.resolve())
    for (const value of ['fork', 'root', 'side', 'other']) {
      await expect(registry.deleteArchivedSession(id(value), release)).rejects.toMatchObject({
        code: 'WORKSPACE_ARCHIVED_SESSION_DELETE_REFUSED', sessionId: value,
      })
    }
    await expect(registry.deleteArchivedSession(id('nested'), release)).rejects.toBeInstanceOf(WorkspaceSessionDeleteOriginError)
    expect(release).not.toHaveBeenCalled()
    expect(reserve).not.toHaveBeenCalled()
    expect(events.filter(event => !event.startsWith('activity:'))).toEqual([])
    expect(registry.archivedSessionIds).toEqual(['root', 'other', 'side', 'nested'])
    expect(persistence.stored.size).toBe(6)
  })

  it('checks deletion guards before releasing an archived handle and never stops work', async () => {
    const root = header('archived', undefined)
    const persistence = new FakePersistence([root, header('other', undefined)])
    const { ctx, registry, live, events } = await harness({ persistence, live: [root] })
    onTestFinished(() => ctx.fiber.dispose())
    await registry.archiveSession(root.id)
    events.length = 0
    const reserve = vi.spyOn(persistence, 'reserveDeletion')
    const release = vi.fn(async () => { live.delete(root.id) })
    const removeGuard = registry.registerSessionDeletionGuard(member => member === root.id)
    await expect(registry.deleteArchivedSession(root.id, release)).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_DELETE_GUARDED' })
    expect(release).not.toHaveBeenCalled()
    expect(reserve).not.toHaveBeenCalled()
    expect(registry.archivedSessionIds).toEqual([root.id])
    await removeGuard()

    await expect(registry.deleteArchivedSession(root.id, release)).resolves.toEqual([root.id])
    expect(release).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledBefore(reserve)
    expect(events.filter(event => !event.startsWith('activity:'))).toEqual(['deleted:archived'])
    expect(registry.archivedSessionIds).toEqual([])
    expect([...persistence.stored.keys()]).toEqual(['other'])
  })

  it.each(['restore', 'work'])('lets a racing %s win before admission without releasing the handle', async (race) => {
    const root = header('archived', undefined)
    const persistence = new FakePersistence([root])
    const { ctx, registry } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    await registry.archiveSession(root.id)
    const release = vi.fn(() => Promise.resolve())
    ctx.on('workspace/session-activity', async (_request, next) => {
      const rest = await next()
      if (race === 'restore') await registry.unarchiveSession(root.id)
      else expect(ctx.bail('workspace/session-guard', root)).toBeUndefined()
      return rest
    })
    await expect(registry.deleteArchivedSession(root.id, release)).rejects.toMatchObject({
      code: 'WORKSPACE_ARCHIVED_SESSION_DELETE_REFUSED',
    })
    expect(release).not.toHaveBeenCalled()
    expect(persistence.stored.has(root.id)).toBe(true)
    expect(registry.isSessionDeleting(root.id)).toBe(false)
    expect(ctx.bail('workspace/session-guard', root)).toBeUndefined()
  })

  it('blocks only target starts and restores while a release runs outside the registry queue', async () => {
    const root = header('archived', undefined)
    const other = header('other', undefined)
    const persistence = new FakePersistence([root, other])
    const { ctx, registry } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    await registry.archiveSession(root.id)
    const cause = new Error('release failed')
    const request = registry.deleteArchivedSession(root.id, async () => {
      expect(registry.isSessionDeleting(root.id)).toBe(true)
      expect(ctx.bail('workspace/session-guard', root)).toBe(true)
      expect(ctx.bail('workspace/session-guard', other)).toBeUndefined()
      await registry.pinSession(other.id)
      await expect(registry.unarchiveSession(root.id)).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_DELETING' })
      throw cause
    })
    await expect(request).rejects.toMatchObject({ code: 'WORKSPACE_ARCHIVED_SESSION_DELETE_REFUSED', cause })
    expect(registry.pinnedSessionIds).toEqual([other.id])
    expect(registry.archivedSessionIds).toEqual([root.id])
    expect(registry.isSessionDeleting(root.id)).toBe(false)
    expect(ctx.bail('workspace/session-guard', root)).toBeUndefined()
    await registry.unarchiveSession(root.id)
    await expect(registry.deleteSession(root.id)).resolves.toEqual([root.id])
  })

  it.each(['live', 'child', 'guard', 'work'])('refuses a late %s change and releases the write lock', async (race) => {
    const root = header('archived', undefined)
    const persistence = new FakePersistence([root])
    const { ctx, registry, live, events } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    await registry.archiveSession(root.id)
    const reserve = persistence.reserveDeletion.bind(persistence)
    vi.spyOn(persistence, 'reserveDeletion').mockImplementationOnce(async (member) => {
      const reservation = await reserve(member)
      if (race === 'live') live.set(member, { header: root })
      if (race === 'child') persistence.stored.set(id('child'), header('child', undefined, { parent: member, origin: 'side' }))
      if (race === 'guard') registry.registerSessionDeletionGuard(() => true)
      if (race === 'work') ctx.on('workspace/session-activity', async (_request, next) => [{ kind: 'probe' }, ...await next()])
      return reservation
    })
    const code = race === 'guard' ? 'WORKSPACE_SESSION_DELETE_GUARDED' : 'WORKSPACE_ARCHIVED_SESSION_DELETE_REFUSED'
    await expect(registry.deleteArchivedSession(root.id)).rejects.toMatchObject({ code })
    expect(persistence.reserved.size).toBe(0)
    expect(persistence.stored.has(root.id)).toBe(true)
    expect(registry.archivedSessionIds).toEqual([root.id])
    expect(events).not.toContain('deleted:archived')
    expect(registry.isSessionDeleting(root.id)).toBe(false)
    expect(ctx.bail('workspace/session-guard', root)).toBeUndefined()
  })
})

describe('WorkspaceRegistry.deleteSession', () => {
  it('removes the root and its subagent and side descendants from persistence and the registry', async () => {
    const dir = await makeDir('family')
    const persistence = new FakePersistence(await family(dir))
    const result = await harness({ persistence })
    const workspace = await result.registry.create(dir)
    for (const member of ['other', 'fork', 'root']) await workspace.attachSession(id(member))
    await result.registry.pinSession(id('root'))
    await result.registry.pinSession(id('other'))
    await result.registry.archiveSession(id('side'))
    result.events.length = 0
    const storedAtAnnouncement: string[][] = []
    result.ctx.on('workspace/session-deleted', () => { storedAtAnnouncement.push([...persistence.stored.keys()]) })

    await expect(result.registry.deleteSession(id('root'))).resolves.toEqual(['root', 'agent', 'side', 'nested'])
    expect(result.events).toEqual([
      'stop:root,agent,side,nested',
      'deleted:root,agent,side,nested',
    ])
    // The announcement follows the removal of every member.
    expect(storedAtAnnouncement).toEqual([['fork', 'other']])
    expect(result.warn).not.toHaveBeenCalled()
    expect([...persistence.stored.keys()]).toEqual(['fork', 'other'])
    expect(persistence.reserved.size).toBe(0)
    expect(workspace.sessionIds).toEqual(['fork', 'other'])
    expect(storedRecords(result.pool)[0]?.sessionIds).toEqual(['fork', 'other'])
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(result.registry.pinnedSessionIds).toEqual(['other'])
    // The deleted root is no longer known, even through the header index.
    await expect(result.registry.deleteSession(id('root'))).rejects.toBeInstanceOf(WorkspaceUnknownSessionError)
    await expect(result.registry.pinSession(id('root'))).rejects.toBeInstanceOf(WorkspaceUnknownSessionError)
  })

  it('writes no registry state until the stored history is removed', async () => {
    const dir = await makeDir('no-state')
    const persistence = new FakePersistence([header('root', dir), header('kid', dir, { parent: 'root', origin: 'side' })])
    const result = await harness({ persistence })
    await result.registry.archiveSession(id('kid'))
    await result.registry.pinSession(id('root'))
    const before = storedState(result.pool)
    const seen: Array<{ readonly unchanged: boolean; readonly archived: readonly SessionId[] }> = []
    const look = (): void => {
      seen.push({ unchanged: storedState(result.pool) === before, archived: result.registry.archivedSessionIds })
    }
    result.ctx.on('workspace/session-stop', look)

    await result.registry.deleteSession(id('root'))
    expect(seen).toEqual([{ unchanged: true, archived: ['kid'] }])
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(result.registry.pinnedSessionIds).toEqual([])
  })

  it('refuses an unknown root, a subagent root, and an unsupported backend without writing', async () => {
    const dir = await makeDir('refusals')
    const persistence = new FakePersistence([header('root', dir), header('agent', dir, { parent: 'root', origin: 'subagent' })])
    const result = await harness({ persistence })
    const before = storedState(result.pool)

    await expect(result.registry.deleteSession(id('ghost'))).rejects.toThrow(/cannot delete session 'ghost'/)
    await expect(result.registry.deleteSession(id('agent'))).rejects.toBeInstanceOf(WorkspaceSessionDeleteOriginError)
    persistence.deleteSupported = false
    await expect(result.registry.deleteSession(id('root'))).rejects.toBeInstanceOf(WorkspaceSessionDeleteUnsupportedError)
    expect(storedState(result.pool)).toBe(before)
    expect(result.events).toEqual([])
  })

  it('refuses the entire deletion before stopping or locking when a descendant is protected', async () => {
    const persistence = new FakePersistence(await family(await makeDir('guarded')))
    const { ctx, registry, events, pool } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    const reserve = vi.spyOn(persistence, 'reserveDeletion')
    const guard = vi.fn((sessionId: SessionId) => sessionId === id('nested'))
    const plugin = await ctx.plugin((pluginCtx) => {
      pluginCtx.effect(() => registry.registerSessionDeletionGuard(guard))
    })
    await registry.archiveSession(id('nested'))
    expect(guard).not.toHaveBeenCalled()
    events.length = 0
    const before = storedState(pool)

    await expect(registry.deleteSession(id('root'))).rejects.toMatchObject({
      name: 'WorkspaceSessionDeleteGuardedError', code: 'WORKSPACE_SESSION_DELETE_GUARDED',
      sessionId: 'root', guardedSessionId: 'nested',
    })
    expect(events).toEqual([])
    expect(reserve).not.toHaveBeenCalled()
    expect(registry.isSessionDeleting(id('nested'))).toBe(false)
    expect(storedState(pool)).toBe(before)
    expect([...persistence.stored.keys()]).toEqual(['root', 'agent', 'nested', 'side', 'fork', 'other'])

    await plugin.dispose()
    await expect(registry.deleteSession(id('root'))).resolves.toEqual(['root', 'agent', 'side', 'nested'])
    expect(events).toEqual(['stop:root,agent,side,nested', 'deleted:root,agent,side,nested'])
    expect([...persistence.stored.keys()]).toEqual(['fork', 'other'])
  })

  it('protects offline bindings through restart and clears only the returning owner', async () => {
    const persistence = new FakePersistence([header('root', undefined), header('other', undefined)])
    const first = await harness({ persistence })
    await first.registry.archiveSession(id('root'))
    await first.registry.setSessionDeletionProtection('owner-a', [id('root')])
    await first.registry.setSessionDeletionProtection('owner-b', [id('other')])
    await first.ctx.fiber.dispose()
    const { registry, ctx, events } = await harness({ persistence, pool: first.pool })
    onTestFinished(() => ctx.fiber.dispose())
    await expect(registry.deleteSession(id('root'))).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_DELETE_GUARDED' })
    await expect(registry.deleteArchivedSession(id('root'))).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_DELETE_GUARDED' })
    expect(events.filter(event => event.startsWith('stop:'))).toEqual([])
    await registry.setSessionDeletionProtection('owner-a', [])
    await expect(registry.deleteSession(id('other'))).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_DELETE_GUARDED' })
    await expect(registry.deleteArchivedSession(id('root'))).resolves.toEqual([id('root')])
  })

  it('keeps an offline veto after a failed write until the owner retries', async () => {
    const persistence = new FakePersistence([header('root', undefined)])
    const faults = { global: false }
    const { registry, ctx } = await harness({ persistence, faults })
    onTestFinished(() => ctx.fiber.dispose())
    faults.global = true
    await expect(registry.setSessionDeletionProtection('owner', [id('root')])).rejects.toThrow('global write exploded')
    await expect(registry.deleteSession(id('root'))).rejects.toMatchObject({ code: 'WORKSPACE_SESSION_DELETE_GUARDED' })
    faults.global = false
    await registry.setSessionDeletionProtection('owner', [])
    await expect(registry.deleteSession(id('root'))).resolves.toEqual([id('root')])
  })

  it('checks current protection after listing and includes descendants known only to the live store', async () => {
    const persistence = new FakePersistence([header('root', undefined)])
    const { ctx, registry, events, live } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    const protectedIds = new Set<SessionId>()
    registry.registerSessionDeletionGuard(member => protectedIds.has(member))
    const list = persistence.list.bind(persistence)
    vi.spyOn(persistence, 'list').mockImplementationOnce(async () => {
      const stored = await list()
      live.set(id('side'), { header: header('side', undefined, { parent: 'root', origin: 'side' }) })
      protectedIds.add(id('side'))
      return stored
    })

    await expect(registry.deleteSession(id('root'))).rejects.toMatchObject({ guardedSessionId: 'side' })
    protectedIds.add(id('root'))
    await expect(registry.deleteSession(id('root'))).rejects.toMatchObject({ guardedSessionId: 'root' })
    expect(events).toEqual([])
    protectedIds.clear()
    ctx.on('workspace/session-stop', () => { live.clear() })
    await expect(registry.deleteSession(id('root'))).resolves.toEqual(['root', 'side'])
  })

  it('refuses deletion on a guard error and disposes duplicate registrations independently', async () => {
    const persistence = new FakePersistence([header('root', undefined), header('other', undefined)])
    const { ctx, registry, events } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    const cause = new Error('policy unavailable')
    const guard = (sessionId: SessionId): boolean => {
      if (sessionId === id('root')) throw cause
      return false
    }
    registry.registerSessionDeletionGuard(() => false)
    const first = registry.registerSessionDeletionGuard(guard)
    const second = registry.registerSessionDeletionGuard(guard)
    await first()
    await expect(registry.deleteSession(id('root'))).rejects.toMatchObject({
      name: 'WorkspaceSessionDeleteGuardedError', cause, sessionId: 'root', guardedSessionId: 'root',
    })
    expect(events).toEqual([])
    await registry.archiveSession(id('root'), { stopActivity: true })
    await expect(registry.deleteSession(id('other'))).resolves.toEqual(['other'])
    expect(events).toEqual(['stop:root', 'archived:root', 'stop:other', 'deleted:other'])
    await second()
    await expect(registry.deleteSession(id('root'))).resolves.toEqual(['root'])
  })

  it('marks only the admitted deletion set from stop through reservation release, even on failure', async () => {
    const persistence = new FakePersistence([
      header('root', undefined), header('kid', undefined, { parent: 'root', origin: 'side' }), header('other', undefined),
    ])
    const { ctx, registry } = await harness({ persistence })
    onTestFinished(() => ctx.fiber.dispose())
    const deleting = () => ['root', 'kid', 'other'].filter(member => registry.isSessionDeleting(id(member)))
    const seen: string[][] = []
    ctx.on('workspace/session-stop', () => { seen.push(deleting()) })
    const reserve = persistence.reserveDeletion.bind(persistence)
    vi.spyOn(persistence, 'reserveDeletion').mockImplementationOnce(async (member) => {
      const reservation = await reserve(member)
      return {
        ...reservation,
        async release() {
          await reservation.release()
          seen.push(deleting())
        },
      }
    })
    persistence.deleteFailure = id('kid')
    await expect(registry.deleteSession(id('root'))).rejects.toBeInstanceOf(WorkspaceSessionDeleteFailedError)
    expect(seen).toEqual([['root', 'kid'], ['root', 'kid']])
    expect(deleting()).toEqual([])
    persistence.deleteFailure = undefined
    await expect(registry.deleteSession(id('root'))).resolves.toEqual(['root', 'kid'])
    expect(deleting()).toEqual([])
  })

  it('deletes a subagent session whose creator no longer exists', async () => {
    const dir = await makeDir('orphan-subagent')
    const persistence = new FakePersistence([
      header('agent', dir, { parent: 'gone', origin: 'subagent' }),
      header('detached', dir, { origin: 'subagent' }),
    ])
    const result = await harness({ persistence })

    await expect(result.registry.deleteSession(id('agent'))).resolves.toEqual(['agent'])
    await expect(result.registry.deleteSession(id('detached'))).resolves.toEqual(['detached'])
    expect(persistence.stored.size).toBe(0)
  })

  it('finishes an in-flight deletion before closing the domain when the registry unloads', async () => {
    const dir = await makeDir('unload-deleting')
    const persistence = new FakePersistence([header('root', dir), header('next', dir)])
    const result = await harness({ persistence })
    const started = Promise.withResolvers<undefined>()
    let finishRelease: (() => void) | undefined
    result.ctx.on('workspace/session-stop', ({ sessionIds }) => {
      if (!sessionIds.includes(id('root'))) return
      started.resolve(undefined)
      return new Promise<void>((resolve) => { finishRelease = () => { resolve() } })
    })

    const first = result.registry.deleteSession(id('root'))
    const second = result.registry.deleteSession(id('next'))
    await started.promise
    const unloaded = result.fiber.dispose()
    finishRelease?.()
    await expect(Promise.all([first, second])).resolves.toEqual([['root'], ['next']])
    await unloaded
    expect(persistence.stored.size).toBe(0)
    expect(result.events).toContain('deleted:root')
    expect(result.events).toContain('deleted:next')
  })

  it('refuses a set another process write-holds without writing, unpinning, or hiding', async () => {
    const dir = await makeDir('in-use')
    const persistence = new FakePersistence([header('root', dir), header('agent', dir, { parent: 'root', origin: 'subagent' })])
    persistence.heldElsewhere.add(id('agent'))
    const result = await harness({ persistence })
    await result.registry.pinSession(id('root'))
    const before = storedState(result.pool)
    result.events.length = 0

    const refused = result.registry.deleteSession(id('root'))
    await expect(refused).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    expect(storedState(result.pool)).toBe(before)
    expect(result.registry.pinnedSessionIds).toEqual(['root'])
    expect(result.events).toEqual(['stop:root,agent'])
    expect(persistence.stored.size).toBe(2)
    expect(persistence.reserved.size).toBe(0)
  })

  it('refuses a live-only root that ends during its release', async () => {
    const dir = await makeDir('vanished')
    const persistence = new FakePersistence([])
    const result = await harness({ persistence })
    // A Session that went live after startup is known only through the live store.
    result.live.set(id('live'), { header: header('live', dir) })
    result.ctx.on('workspace/session-stop', () => { result.live.delete(id('live')) })
    const before = storedState(result.pool)

    await expect(result.registry.deleteSession(id('live'))).rejects.toBeInstanceOf(WorkspaceUnknownSessionError)
    expect(storedState(result.pool)).toBe(before)
    expect(result.events).toEqual(['stop:live'])
    expect(persistence.reserved.size).toBe(0)
  })

  it('stops the whole set without asking activity providers or dispatching archive follow-up', async () => {
    const dir = await makeDir('no-archive-events')
    const persistence = new FakePersistence([header('root', dir)])
    const result = await harness({ persistence })
    await result.registry.deleteSession(id('root'))
    expect(result.events).toContain('deleted:root')
    expect(result.events.filter(event => /^(archived|activity):/.test(event))).toEqual([])
    expect(result.events.filter(event => event.startsWith('stop:'))).toEqual(['stop:root'])
  })

  it('logs a failing stop or deletion listener and still deletes', async () => {
    const dir = await makeDir('listener-failures')
    const persistence = new FakePersistence([header('root', dir)])
    const result = await harness({ persistence })
    result.ctx.on('workspace/session-stop', () => { throw new Error('release exploded') })
    result.ctx.on('workspace/session-deleted', () => { throw new Error('cleanup exploded') })

    await expect(result.registry.deleteSession(id('root'))).resolves.toEqual(['root'])
    expect(persistence.stored.size).toBe(0)
    expect(result.events).toContain('deleted:root')
    expect(result.warn).toHaveBeenCalledWith(expect.stringContaining('release exploded'))
    await vi.waitFor(() => { expect(result.warn).toHaveBeenCalledWith(expect.stringContaining('cleanup exploded')) })
  })

  it('fails after a release timeout without writing and frees the deletion chain', async () => {
    const dir = await makeDir('timeout')
    const persistence = new FakePersistence([
      header('stuck', dir),
      header('kid', dir, { parent: 'stuck', origin: 'side' }),
      header('next', dir),
    ])
    const result = await harness({ persistence, deleteReleaseTimeoutMs: 20 })
    const workspace = await result.registry.create(dir)
    await result.registry.archiveSession(id('kid'))
    await result.registry.pinSession(id('stuck'))
    let finishRelease: (() => void) | undefined
    result.ctx.on('workspace/session-stop', ({ sessionIds }) => {
      if (!sessionIds.includes(id('stuck'))) return
      return new Promise<void>((_resolve, reject) => {
        finishRelease = () => { reject(new Error('late release exploded')) }
      })
    })

    const before = storedState(result.pool)
    const failed = result.registry.deleteSession(id('stuck'))
    await expect(failed).rejects.toBeInstanceOf(WorkspaceSessionReleaseTimeoutError)
    expect(result.registry.isSessionDeleting(id('stuck'))).toBe(false)
    expect(result.registry.isSessionDeleting(id('kid'))).toBe(false)
    await expect(failed).rejects.toMatchObject({
      message: "cannot delete session 'stuck': releasing session(s) stuck, kid did not finish within 20 ms",
      sessionId: 'stuck',
      sessionIds: ['stuck', 'kid'],
      timeoutMs: 20,
    })
    // No registry state was written: the pin, the archive set, and the deletion chain stay as they were.
    expect(storedState(result.pool)).toBe(before)
    expect(result.registry.archivedSessionIds).toEqual(['kid'])
    expect(result.registry.pinnedSessionIds).toEqual(['stuck'])
    expect(workspace.sessionIds).toEqual(['kid', 'next', 'stuck'])
    expect(persistence.stored.size).toBe(3)
    expect(persistence.reserved.size).toBe(0)
    expect(result.events.filter(event => event.startsWith('deleted:'))).toEqual([])

    // The next deletion starts while the timed-out release still runs.
    await expect(result.registry.deleteSession(id('next'))).resolves.toEqual(['next'])
    finishRelease?.()
    await vi.waitFor(() => { expect(result.warn).toHaveBeenCalledWith(expect.stringContaining('late release exploded')) })
  })

  it('releases taken locks and keeps every member when a write lock cannot be taken', async () => {
    const dir = await makeDir('reserve-failure')
    const persistence = new FakePersistence([header('root', dir), header('kid', dir, { parent: 'root', origin: 'side' })])
    persistence.reserveFailure = id('kid')
    const result = await harness({ persistence })

    await expect(result.registry.deleteSession(id('root'))).rejects.toThrow('session "kid" is owned')
    expect(persistence.reserved.size).toBe(0)
    expect(persistence.stored.size).toBe(2)
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(result.events).toEqual(['stop:root,kid'])
  })

  it('drops the removed members after a partial removal and keeps the survivors', async () => {
    const dir = await makeDir('partial')
    const persistence = new FakePersistence([header('root', dir), header('kid', dir, { parent: 'root', origin: 'side' })])
    // History is removed descendants first, so a failed root leaves the child gone.
    persistence.deleteFailure = id('root')
    persistence.releaseFailure = true
    const result = await harness({ persistence })
    const workspace = await result.registry.create(dir)
    expect(workspace.sessionIds).toEqual(['kid', 'root'])

    await expect(result.registry.deleteSession(id('root'))).rejects.toMatchObject({
      name: 'WorkspaceSessionDeleteFailedError',
      remainingSessionIds: ['root'],
    })
    expect([...persistence.stored.keys()]).toEqual(['root'])
    expect(workspace.sessionIds).toEqual(['root'])
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(result.warn).toHaveBeenCalledWith(expect.stringContaining('lock release exploded'))
    // The member that did leave is announced; the survivor is not.
    expect(result.events.filter(event => event.startsWith('deleted:'))).toEqual(['deleted:kid'])
  })

  it('settles the members a failed deletion removed, then the survivors on its retry', async () => {
    const dir = await makeDir('partial-announce')
    const persistence = new FakePersistence([header('root', dir), header('kid', dir, { parent: 'root', origin: 'side' })])
    persistence.deleteFailure = id('root')
    const result = await harness({ persistence })

    await expect(result.registry.deleteSession(id('root'))).rejects.toMatchObject({ remainingSessionIds: ['root'] })
    expect(result.events.filter(event => event.startsWith('deleted:'))).toEqual(['deleted:kid'])

    persistence.deleteFailure = undefined
    await expect(result.registry.deleteSession(id('root'))).resolves.toEqual(['root'])
    expect(result.events.filter(event => event.startsWith('deleted:'))).toEqual(['deleted:kid', 'deleted:root'])
  })

  it('reports a member that is still live after removal as remaining', async () => {
    const dir = await makeDir('still-live')
    const persistence = new FakePersistence([header('root', dir)])
    const result = await harness({ persistence, live: [header('root', dir)] })

    await expect(result.registry.deleteSession(id('root'))).rejects.toMatchObject({
      name: 'WorkspaceSessionDeleteFailedError',
      remainingSessionIds: ['root'],
      cause: new Error('session(s) root still exist after deletion'),
    })
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(result.events.filter(event => event.startsWith('deleted:'))).toEqual([])
  })

  it('lets unarchive and pin run during the deletion and drops the deleted id afterwards', async () => {
    const dir = await makeDir('deleting-archive')
    const persistence = new FakePersistence([header('root', dir)])
    const result = await harness({ persistence })
    await result.registry.archiveSession(id('root'))
    result.ctx.on('workspace/session-stop', async ({ sessionIds }) => {
      if (!sessionIds.includes(id('root'))) return
      await result.registry.unarchiveSession(id('root'))
      await result.registry.pinSession(id('root'))
    })

    await expect(result.registry.deleteSession(id('root'))).resolves.toEqual(['root'])
    expect(storedState(result.pool).archivedSessionIds).toEqual([])
    expect(storedState(result.pool).pinnedSessionIds).toEqual([])
  })

  it('keeps the registry state when updating it after removal fails', async () => {
    const dir = await makeDir('update-failure')
    const persistence = new FakePersistence([header('root', dir), header('other', dir)])
    const faults = { global: false }
    const result = await harness({ persistence, faults })
    await result.registry.pinSession(id('root'))
    const arm = result.ctx.on('workspace/session-stop', () => {
      faults.global = true
      arm()
    })

    await expect(result.registry.deleteSession(id('root'))).rejects.toMatchObject({
      name: 'WorkspaceSessionDeleteFailedError',
      remainingSessionIds: ['root'],
      cause: new Error('global write exploded'),
    })
    expect(persistence.stored.has(id('root'))).toBe(false)
    // The failed write leaves the pin of the removed Session in place, and nothing settles it as deleted.
    expect(storedState(result.pool).pinnedSessionIds).toEqual(['root'])
    expect(result.events.filter(event => event.startsWith('deleted:'))).toEqual([])

    faults.global = false
    await expect(result.registry.deleteSession(id('other'))).resolves.toEqual(['other'])
    expect(result.events.filter(event => event.startsWith('deleted:'))).toEqual(['deleted:other'])
  })

  it('reports both a removal failure and a registry update failure', async () => {
    const dir = await makeDir('double-failure')
    const persistence = new FakePersistence([header('root', dir)])
    persistence.deleteFailure = id('root')
    const result = await harness({ persistence })
    result.ctx.on('workspace/session-stop', () => { persistence.statFailure = new Error('stat exploded') })

    const failed = result.registry.deleteSession(id('root'))
    await expect(failed).rejects.toMatchObject({ remainingSessionIds: ['root'] })
    const error: unknown = await failed.catch((caught: unknown) => caught)
    if (!(error instanceof WorkspaceSessionDeleteFailedError)) throw new Error('expected a failed deletion')
    expect(error.cause).toBeInstanceOf(AggregateError)
    expect((error.cause as AggregateError).errors.map(String)).toEqual([
      'Error: removing "root" failed',
      'Error: stat exploded',
    ])
  })

  it('runs deletions one at a time without holding other registry writes', async () => {
    const dir = await makeDir('serial')
    const persistence = new FakePersistence([header('first', dir), header('second', dir), header('bystander', dir)])
    const result = await harness({ persistence })
    let unblock: (() => void) | undefined
    const blocked = new Promise<void>((resolve) => { unblock = resolve })
    result.ctx.on('workspace/session-stop', ({ sessionIds }) => sessionIds.includes(id('first')) ? blocked : undefined)

    const first = result.registry.deleteSession(id('first'))
    const second = result.registry.deleteSession(id('second'))
    await vi.waitFor(() => { expect(result.events).toEqual(['stop:first']) })
    // Archive and pin of other Sessions complete while the first release is pending.
    await result.registry.pinSession(id('bystander'))
    await result.registry.archiveSession(id('bystander'))
    expect(result.events.filter(event => event.startsWith('stop:'))).toEqual(['stop:first'])
    unblock?.()
    await expect(first).resolves.toEqual(['first'])
    await expect(second).resolves.toEqual(['second'])
    expect(result.events.filter(event => event.startsWith('stop:'))).toEqual(['stop:first', 'stop:second'])
    expect(result.registry.archivedSessionIds).toEqual(['bystander'])
  })

  it('deletes from stored headers alone when no live Session store is composed', async () => {
    const dir = await makeDir('no-live-store')
    const persistence = new FakePersistence([header('root', dir), header('kid', dir, { parent: 'root', origin: 'subagent' })])
    const result = await harness({ persistence, withoutSessions: true })
    await expect(result.registry.deleteSession(id('root'))).resolves.toEqual(['root', 'kid'])
    expect(persistence.stored.size).toBe(0)
  })

  it('defaults the release timeout to three seconds and rejects zero', () => {
    expect(WorkspaceRegistry.Config({}).deleteReleaseTimeoutMs).toBe(3_000)
    expect(() => WorkspaceRegistry.Config({ deleteReleaseTimeoutMs: 0 })).toThrow()
    expect(() => WorkspaceRegistry.Config({ deleteReleaseTimeoutMs: -1 })).toThrow()
  })
})
