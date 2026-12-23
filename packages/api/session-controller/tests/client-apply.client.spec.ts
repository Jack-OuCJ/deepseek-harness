/**
 * Session Controller Client apply inside the assembled client: Remote events
 * arriving as emit frames on the `$events` stream, the control stream over
 * the real Connection, and Agent Context identity through the Typert registry.
 */
import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, type TestClient, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-title/client'
import { ev, historyValue, plainTurn } from './event-script.client.ts'
import { FOLLOW, followScript, followSnapshot, history, pageRule, pushEvent, sessionWorld } from './remote/session.client.ts'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { isTypertOwnedValue, RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, vi, type MockInstance } from 'vitest'
import { ClientSessions } from '../src/client/sessions/service.ts'
import type { SessionAddress, SessionListValue } from '../src/types.ts'

const SELF = '@deepseek-ai/dsh-api-session-controller'
const ROSTER = webApp.closure([SELF])
const it = createClientTest({ roster: ROSTER })
const EVENTS = '$events'
const CONTROL = 'session/control'
const STATE = 'session/observeState'
const VIEW = { source: 'mainView', facets: { conversation: true } } as const
const stateAt = (cursor: number) => ({ cursor, active: true, running: false, queue: [], pendingInput: [] })
const BASELINE = { type: 'baseline', value: { projections: {} } }
/** The first client boot pays the cold module transform of the cone. */
const COLD_BOOT_TIMEOUT_MS = 60_000

const sid = (value: string): SessionId => value as SessionId

afterEach(() => {
  vi.restoreAllMocks()
})

async function bench(start: () => Promise<TestClient>) {
  const client = await start()
  return { client, sessions: client.ctx.sessions as ClientSessions }
}

async function remoteBench(start: () => Promise<TestClient>) {
  vi.stubGlobal('location', { hostname: 'remote.example' })
  try {
    return await bench(start)
  } finally {
    vi.unstubAllGlobals()
  }
}

/** Deliver one Remote event the way the Host forwards it: an emit frame on the `$events` stream, consumed by the client. */
async function emit(mock: RemoteMock, event: string, ...args: unknown[]): Promise<void> {
  mock.streams.push(EVENTS, { type: 'emit', event, args })
  await mock.streams.drained(EVENTS)
}

async function resumeBench(mock: RemoteMock, start: () => Promise<TestClient>, sessionId: SessionId) {
  mock.remote.session.list.mockResolvedValue(ok({ items: [{
    sessionId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
  }] }))
  const { client, sessions } = await remoteBench(start)
  await vi.waitFor(() => { expect(sessions.list.getSnapshot().ids).toEqual([sessionId]) })
  const generation = client.connection.generation.getSnapshot()
  if (generation === undefined) throw new Error('expected a ready generation')
  return { client, sessions, generation }
}

function baselines(accept: MockInstance): number {
  return accept.mock.calls.filter(([frame]) => (frame as { type: string }).type === 'baseline').length
}

describe('Session Controller Client apply', () => {
  it('routes Remote events from the $events stream into the object layer and runs handleConnected once per generation', async ({ mock, start }) => {
    const connected = vi.spyOn(ClientSessions.prototype, 'handleConnected')
    const error = vi.spyOn(ClientSessions.prototype, 'handleSessionError')
    const { client, sessions } = await bench(start)
    // The first generation's `connection/reset` already ran it; apply itself saw no Host yet.
    await vi.waitFor(() => { expect(connected).toHaveBeenCalledOnce() })

    await emit(mock, 'api-session/added', { agentAvailable: true, sessionId: sid('session-1'), updatedAt: 1, running: false, blank: true })
    await vi.waitFor(() => {
      expect(sessions.list.getSnapshot().byId[sid('session-1')]).toMatchObject({ running: false, updatedAt: 1 })
    })

    await emit(mock, 'api-session/status', sid('session-1'), true)
    await emit(mock, 'api-session/activity', sid('session-1'), 9)
    await emit(mock, 'api-session/error', sid('session-1'), 'agent failed')
    await vi.waitFor(() => {
      expect(sessions.list.getSnapshot().byId[sid('session-1')]).toMatchObject({ running: true, updatedAt: 9 })
    })
    expect(error).toHaveBeenCalledWith(sid('session-1'), 'agent failed')

    await emit(mock, 'api-session/removed', sid('session-1'))
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().byId[sid('session-1')]).toBeUndefined() })

    client.connection.reconnect()
    await mock.streams.opened(EVENTS, 2)
    await vi.waitFor(() => { expect(connected).toHaveBeenCalledTimes(2) })
  }, COLD_BOOT_TIMEOUT_MS)

  it('runs handleConnected at apply when the Host is already connected, as a reload of the row does', async ({ start }) => {
    const connected = vi.spyOn(ClientSessions.prototype, 'handleConnected')
    const { client } = await bench(start)
    await vi.waitFor(() => { expect(connected).toHaveBeenCalledOnce() })
    await client.reload(SELF)
    expect(connected).toHaveBeenCalledTimes(2)
  })

  it('keeps immediate control projections when the ready notification follows their baseline', async ({ mock, start }) => {
    const connected = vi.spyOn(ClientSessions.prototype, 'handleConnected')
    const sessionId = sid('immediate-baseline')
    mock.remote.session.list.mockResolvedValue(ok({ items: [{
      sessionId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
    }] }))
    let projection = { asOfSeq: 20, values: { title: 'Before restart' } }
    mock.stream(CONTROL, (_args, stream) => {
      stream.push({ type: 'baseline', value: { projections: { [sessionId]: projection } } })
    })
    const { client, sessions } = await bench(start)
    await vi.waitFor(() => {
      expect(sessions.list.getSnapshot().byId[sessionId]?.title).toBe('Before restart')
    })
    client.ctx.emit('connection/reset')
    await client.flush()
    expect(sessions.list.getSnapshot().byId[sessionId]?.title).toBe('Before restart')

    projection = { asOfSeq: 1, values: { title: 'After restart' } }
    client.connection.reconnect()
    await vi.waitFor(() => {
      expect(sessions.list.getSnapshot().byId[sessionId]?.title).toBe('After restart')
    })

    await client.unload(SELF)
    client.connection.reconnect()
    await mock.streams.opened(EVENTS, 3)
    await vi.waitFor(() => { expect(client.connection.generation.getSnapshot()?.id).toBe(3) })
    expect(connected).toHaveBeenCalledTimes(2)
  })

  it.for(['immediate', 'stalled', 'subagent'] as const)('recovers a missed final message on resume and follows the new tail (%s)', async (read, { mock, start }) => {
    const sessionId = sid('foreground')
    mock.load(sessionWorld)
    const turn = plainTurn(SessionSeq(0), 0, 'Question', 'Missing answer')
    let visible = turn.slice(0, 3)
    mock.stream(FOLLOW, followScript(() => history(visible)))
    mock.stream(STATE, (_args, stream) => {
      if (read === 'stalled' && mock.log.streams(STATE).length === 1) return
      stream.push({ ...stateAt(3), running: true })
    })
    const child = { parentSessionId: sid('parent'), childSessionId: sessionId, mode: 'continuable' } as const
    const { client, sessions, generation } = await resumeBench(mock, start, read === 'subagent' ? child.parentSessionId : sessionId)
    using reference = sessions.retain(read === 'subagent' ? child : sessionId, VIEW)
    const { eventSource } = await reference.ready
    expect(eventSource.getSnapshot().entries).toHaveLength(3)
    visible = turn.slice(0, 4)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      client.ctx.emit('connection/resume', generation)
      await vi.advanceTimersByTimeAsync(60_000)
    } finally {
      vi.useRealTimers()
    }
    expect(eventSource.getSnapshot().entries.at(-1)?.event).toMatchObject({
      type: 'assistant/message', data: { message: { content: [{ text: 'Missing answer' }] } },
    })
    const attempts = read === 'stalled' ? 2 : 1
    expect(mock.log.streams(STATE)).toHaveLength(attempts)
    for (const stream of mock.log.streams(STATE)) expect(stream).toMatchObject({ args: [{ sessionId }], state: 'cancelled' })
    expect(mock.log.streams(FOLLOW).map(stream => stream.state)).toEqual(['cancelled', 'open'])
    if (read === 'subagent') {
      for (const request of mock.log.requests(FOLLOW)) expect(request).toMatchObject({ address: { kind: 'subagent', ...child } })
    }
    await pushEvent(mock, ev.stepEnd(SessionSeq(4), 0))
    expect(eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1, 2, 3, 4])
    expect(client.connection.generation.getSnapshot()).toBe(generation)
  })

  it.for([
    ['session', 'before'], ['session', 'after'], ['subagent', 'before'], ['subagent', 'after'],
  ] as const)('checks a reconnected %s when its follow snapshot arrives %s resume', async ([kind, timing], { mock, start }) => {
    const sessionId = sid('reopened')
    const child = { parentSessionId: sid('parent'), childSessionId: sessionId, mode: 'continuable' } as const
    const address: SessionAddress = kind === 'session' ? { kind, sessionId } : { kind, ...child }
    const turn = plainTurn(SessionSeq(0), 0, 'Question', 'Missed while hidden')
    mock.load(sessionWorld)
    mock.stream(FOLLOW, followScript(history(turn.slice(0, 2))))
    mock.stream(STATE, (_args, stream) => { stream.push(stateAt(3)) })
    const { client, sessions, generation } = await resumeBench(mock, start, kind === 'session' ? sessionId : child.parentSessionId)
    using reference = sessions.retain(kind === 'session' ? sessionId : child, VIEW)
    const { eventSource } = await reference.ready
    expect(eventSource.getSnapshot().entries).toHaveLength(2)

    mock.stream(FOLLOW, () => {})
    client.connection.reconnect()
    mock.streams.fail(FOLLOW, new RemoteStreamCarrierError('generation lost'))
    await mock.streams.opened(FOLLOW, 2)
    await vi.waitFor(() => { expect(client.connection.generation.getSnapshot()?.id).toBe(2) })
    const current = client.connection.generation.getSnapshot()
    if (current === undefined) throw new Error('expected a ready replacement generation')
    expect(current).not.toBe(generation)

    // The new follow took its snapshot before the last message, whose push never arrives.
    mock.stream(FOLLOW, followScript(history(turn.slice(0, 4))))
    const stale = followSnapshot(historyValue(turn.slice(0, 3)), { address, assistantStream: true })
    if (timing === 'before') {
      expect(mock.streams.push(FOLLOW, stale)).toBe(1)
      await mock.streams.drained(FOLLOW)
      expect(eventSource.getSnapshot().entries).toHaveLength(3)
    }
    client.ctx.emit('connection/resume', current)
    if (timing === 'after') {
      await client.flush()
      expect(mock.log.streams(STATE)).toHaveLength(0)
      expect(mock.log.streams(FOLLOW)).toHaveLength(2)
      expect(mock.streams.push(FOLLOW, stale)).toBe(1)
    }
    await vi.waitFor(() => {
      expect(eventSource.getSnapshot().entries.at(-1)?.event).toMatchObject({
        type: 'assistant/message', data: { message: { content: [{ text: 'Missed while hidden' }] } },
      })
    })
    expect(mock.log.streams(STATE)).toMatchObject([{ args: [{ sessionId }], state: 'cancelled' }])
    expect(mock.log.streams(FOLLOW)).toHaveLength(3)
    for (const request of mock.log.requests(FOLLOW)) expect(request).toMatchObject({ address })
    await pushEvent(mock, ev.stepEnd(SessionSeq(4), 0))
    expect(eventSource.getSnapshot().entries.map(entry => entry.event.seq)).toEqual([0, 1, 2, 3, 4])
    expect(client.connection.generation.getSnapshot()).toBe(current)
  })

  it.for(['removed', 'missing from the list', 'released', 'reconnected', 'unloaded'] as const)(
    'cancels a pending foreground check when the Session is %s', async (reason, { mock, start }) => {
      const sessionId = sid('pending')
      mock.load(sessionWorld)
      mock.stream(STATE, () => {})
      const { client, sessions, generation } = await resumeBench(mock, start, sessionId)
      using background = sessions.retain(sessionId, { source: 'controllerOperation' })
      using cache = sessions.retain(sessionId, { ...VIEW, connection: false })
      await Promise.all([background.ready, cache.ready])
      client.ctx.emit('connection/resume', generation)
      await client.flush()
      expect(mock.log.streams(STATE)).toHaveLength(0)
      using reference = sessions.retain(sessionId, VIEW)
      using second = sessions.retain(sessionId, VIEW)
      await reference.ready
      const catalog = Promise.withResolvers<RemoteResult<SessionListValue>>()
      if (reason === 'missing from the list') mock.remote.session.list.mockReturnValueOnce(catalog.promise)
      client.ctx.emit('connection/resume', generation)
      await mock.streams.opened(STATE, 1)
      second.release()
      expect(mock.log.streams(STATE)).toMatchObject([{ state: 'open' }])
      if (reason === 'removed') {
        await emit(mock, 'api-session/removed', sessionId)
        expect(reference.binding.session.getSnapshot().removed).toBe(true)
      } else if (reason === 'missing from the list') {
        catalog.resolve(ok({ items: [] }))
        await vi.waitFor(() => { expect(reference.binding.session.getSnapshot().removed).toBe(true) })
      } else if (reason === 'released') {
        expect(mock.streams.push(STATE, stateAt(1))).toBe(1)
        reference.release()
      } else if (reason === 'reconnected') {
        client.connection.reconnect()
        await mock.streams.opened(EVENTS, 2)
      } else {
        await client.unload(SELF)
      }
      await vi.waitFor(() => { expect(mock.log.streams(STATE)[0]?.state).toBe('cancelled') })
      expect(mock.streams.push(STATE, stateAt(1))).toBe(0)
      expect(mock.log.streams(FOLLOW)).toHaveLength(1)
    },
  )

  it('supersedes a pending check without overlap and leaves a replacement follow to open', async ({ mock, start }) => {
    const sessionId = sid('superseded')
    const concurrent: number[] = []
    mock.load(sessionWorld)
    mock.stream(STATE, () => {
      concurrent.push(mock.log.streams(STATE).filter(stream => stream.state === 'open').length)
    })
    const { client, sessions, generation } = await resumeBench(mock, start, sessionId)
    using background = sessions.retain(sessionId, { source: 'controllerOperation' })
    using reference = sessions.retain(sessionId, VIEW)
    await reference.ready
    client.ctx.emit('connection/resume', generation)
    await mock.streams.opened(STATE, 1)
    client.ctx.emit('connection/resume', generation)
    await mock.streams.opened(STATE, 2)
    expect(concurrent).toEqual([1, 1])
    mock.stream(FOLLOW, () => {})
    expect(mock.streams.push(STATE, stateAt(0))).toBe(1)
    await mock.streams.opened(FOLLOW, 2)
    client.ctx.emit('connection/resume', generation)
    await client.flush()
    expect(mock.log.streams(STATE)).toHaveLength(2)
    expect(mock.log.streams(FOLLOW)).toHaveLength(2)

    reference.release()
    const snapshot = followSnapshot(historyValue([ev.turnStart(SessionSeq(0), 0)]), {
      address: { kind: 'session', sessionId }, assistantStream: true,
    })
    expect(mock.streams.push(FOLLOW, snapshot)).toBe(1)
    await mock.streams.drained(FOLLOW)
    expect(background.binding.eventSource.getSnapshot().entries).toHaveLength(1)
    expect(mock.log.streams(STATE)).toHaveLength(2)
  })

  it.for(['missing', 'ended'] as const)('keeps following after a failed check (%s) and skips repair when a push catches up', async (reason, { mock, start }) => {
    const sessionId = sid('catch-up')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mock.load(sessionWorld)
    mock.stream(STATE, () => {})
    const { client, sessions, generation } = await resumeBench(mock, start, sessionId)
    using reference = sessions.retain(sessionId, VIEW)
    const { eventSource } = await reference.ready
    client.ctx.emit('connection/resume', generation)
    await mock.streams.opened(STATE, 1)
    if (reason === 'missing') mock.streams.fail(STATE, new RemoteError('session/not-found', 'gone', { sessionId }))
    else mock.streams.end(STATE)
    const code = reason === 'missing' ? 'session/not-found' : 'gateway/internal'
    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('verify Session history'), expect.objectContaining({ code }))
    })
    expect(mock.log.streams(STATE)).toHaveLength(1)
    client.ctx.emit('connection/resume', generation)
    await mock.streams.opened(STATE, 2)
    await pushEvent(mock, ev.turnStart(SessionSeq(0), 0))
    expect(mock.streams.push(STATE, stateAt(0))).toBe(1)
    await vi.waitFor(() => { expect(mock.log.streams(STATE)[1]?.state).toBe('cancelled') })
    await pushEvent(mock, ev.user(SessionSeq(1), 'Next'))
    expect(eventSource.getSnapshot().entries.at(-1)?.event.seq).toBe(1)
    expect(mock.log.streams(FOLLOW)).toHaveLength(1)
    expect(client.connection.generation.getSnapshot()).toBe(generation)
  })

  it('reconciles missed catalog additions and removals on resume without opening cold Sessions', async ({ mock, start }) => {
    const removed = sid('removed')
    const added = sid('added')
    const { client, sessions, generation } = await resumeBench(mock, start, removed)
    using cached = sessions.retain(removed, { ...VIEW, connection: false })
    mock.remote.session.list.mockResolvedValue(ok({ items: [{
      sessionId: added, updatedAt: 2, running: false, blank: false, agentAvailable: true,
    }] }))
    client.ctx.emit('connection/resume', generation)
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().ids).toEqual([added]) })
    expect(sessions.list.getSnapshot().byId[removed]).toBeUndefined()
    expect(cached.binding.session.getSnapshot().removed).toBe(true)
    expect(sessions.binding(added)).toBeUndefined()
    expect(mock.log.streams(FOLLOW)).toHaveLength(0)
    expect(mock.log.streams(STATE)).toHaveLength(0)
    expect(client.connection.generation.getSnapshot()).toBe(generation)
  })

  it('refreshes the catalog and control baseline on same-generation resume and keeps paged history live', async ({ mock, start }) => {
    const sessionId = sid('paged')
    mock.load(sessionWorld)
    mock.remote.session.list.mockResolvedValue(ok({ items: [{
      sessionId, updatedAt: 1, running: false, blank: false, agentAvailable: true,
    }] }))
    let projection = { asOfSeq: 11, values: { title: 'Initial' } }
    const tail = historyValue(plainTurn(SessionSeq(6), 1, 'Latest', 'Answer'), true)
    mock.stream(FOLLOW, followScript(ok({ ...tail, projections: projection })))
    mock.stream(STATE, (_args, stream) => { stream.push(stateAt(11)) })
    mock.remote.session.page.mockImplementation(pageRule(history(plainTurn(SessionSeq(0), 0, 'Older', 'Answer'))))
    mock.stream(CONTROL, (_args, stream) => {
      stream.push({ type: 'baseline', value: { projections: { [sessionId]: projection } } })
    })
    const { client, sessions } = await bench(start)
    const generation = client.connection.generation.getSnapshot()
    if (generation === undefined) throw new Error('expected a ready generation')
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().byId[sessionId]?.title).toBe('Initial') })
    using reference = sessions.retain(sessionId, VIEW)
    const { session, eventSource } = await reference.ready
    await session.loadOlder()
    const paged = eventSource.getSnapshot()
    expect(eventSource.getSnapshot().entries[0]?.event.seq).toBe(0)
    client.ctx.emit('connection/resume', { ...generation, id: 0 })
    await client.flush()
    expect(mock.log.streams(CONTROL)).toHaveLength(1)
    expect(mock.log.calls('session/list')).toHaveLength(1)
    expect(mock.log.streams(STATE)).toHaveLength(0)

    projection = { asOfSeq: 12, values: { title: 'Updated' } }
    client.ctx.emit('connection/resume', generation)
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().byId[sessionId]?.title).toBe('Updated') })
    expect(mock.log.streams(CONTROL)).toHaveLength(2)
    expect(mock.log.streams(STATE)).toMatchObject([{ state: 'cancelled' }])
    expect(eventSource.getSnapshot()).toBe(paged)
    expect(mock.log.calls('session/list')).toHaveLength(2)
    expect(mock.log.streams(FOLLOW)).toHaveLength(1)
    expect(client.connection.generation.getSnapshot()).toBe(generation)
    await pushEvent(mock, ev.turnStart(SessionSeq(12), 2))
    expect(eventSource.getSnapshot().entries).toHaveLength(13)
    expect(eventSource.getSnapshot().entries[0]?.event.seq).toBe(0)
    expect(eventSource.getSnapshot().entries.at(-1)?.event.seq).toBe(12)
  })

  it('accepts the control baseline, retries a carrier loss once, and reports a second opening snapshot as a protocol failure', async ({ mock, start }) => {
    const accept = vi.spyOn(ClientSessions.prototype, 'handleControlFrame')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await start()
    await vi.waitFor(() => { expect(baselines(accept)).toBe(1) })
    expect(accept).toHaveBeenCalledWith(BASELINE)

    // One immediate retry while the Host is available reopens the stream, whose script pushes the baseline again.
    mock.streams.fail(CONTROL, new RemoteStreamCarrierError('generation lost'))
    await vi.waitFor(() => { expect(baselines(accept)).toBe(2) })
    expect(mock.log.streams(CONTROL)).toHaveLength(2)

    mock.streams.push(CONTROL, BASELINE)
    await vi.waitFor(() => {
      expect(logged).toHaveBeenCalledWith(
        '[session-controller] control stream failed:',
        expect.objectContaining({ message: 'session control stream emitted more than one opening snapshot' }),
      )
    })
  })

  it.for(['list', 'history'] as const)('retries a stalled %s independently on a ready connection', async (stall, { mock, start }) => {
    const id = sid('retained')
    const stale = Promise.withResolvers<RemoteResult<SessionListValue>>()
    mock.load(sessionWorld)
    mock.remote.session.list.mockResolvedValue(ok({ items: [{
      sessionId: id, updatedAt: 1, running: false, blank: false, agentAvailable: true,
      projections: { kind: 'cached', asOfSeq: 0, values: { title: 'Current title' } },
    }] }))
    if (stall === 'list') mock.remote.session.list.mockReturnValueOnce(stale.promise)
    const answer = followScript(history(plainTurn(SessionSeq(0), 0, 'Question', 'Latest answer')))
    mock.stream(FOLLOW, (args, stream) => {
      if (stall === 'history' && mock.log.streams(FOLLOW).length === 1) return
      return answer(args, stream)
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { client, sessions } = await remoteBench(start)
      const generation = client.connection.generation.getSnapshot()
      expect(generation).toBeDefined()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(sessions.list.getSnapshot().byId[id]?.title).toBe('Current title')
      expect(mock.log.streams(FOLLOW)).toHaveLength(0)
      using reference = sessions.retain(id, { source: 'controllerOperation' })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(reference.binding.session.getSnapshot().openState).toBe('open')
      const events = reference.binding.eventSource
      expect(events.getSnapshot().entries[3]?.event).toMatchObject({
        type: 'assistant/message', data: { message: { content: [{ text: 'Latest answer' }] } },
      })
      await pushEvent(mock, ev.turnStart(SessionSeq(6), 1))
      expect(events.getSnapshot().entries.at(-1)?.event.seq).toBe(6)
      expect(mock.log.calls('session/list')).toHaveLength(stall === 'list' ? 2 : 1)
      expect(mock.log.streams(FOLLOW)).toHaveLength(stall === 'history' ? 2 : 1)
      expect(client.connection.generation.getSnapshot()).toBe(generation)
    } finally {
      stale.resolve(ok({ items: [] }))
      vi.useRealTimers()
    }
  })

  it('materializes Host-addressed Agent scopes before the Session list arrives', async ({ mock, start }) => {
    const list = Promise.withResolvers<RemoteResult<SessionListValue>>()
    mock.remote.session.list.mockReturnValueOnce(list.promise)
    const { client, sessions } = await bench(start)
    const adapter = client.ctx.typert.contexts.getClient('agent')
    const first = adapter?.resolve(sid('agent-early'))
    const second = adapter?.resolve(sid('agent-early'))
    if (!isTypertOwnedValue(first) || !isTypertOwnedValue(second)) throw new Error('expected owned Contexts')
    using firstOwner = first
    using secondOwner = second
    expect(sessions.scopeOf(firstOwner.value)).toBe(sid('agent-early'))
    expect(secondOwner.value).toBe(firstOwner.value)
    expect(sessions.retainInfo(sid('agent-early')).getSnapshot()).toEqual({ referenceCount: 2, retainedBy: { gateway: 2 } })
    expect(mock.log.requests('session/follow')).toHaveLength(0)
    list.resolve(ok({ items: [] }))
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().phase).toBe('ready') })
    expect(sessions.scope(sid('agent-early'))).toBe(firstOwner.value)
  })

  it('projects Agent Context identity in both directions and withdraws the adapter when the row unloads', async ({ mock, start }) => {
    const { client, sessions } = await bench(start)
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().phase).toBe('ready') })

    await emit(mock, 'api-session/added', { agentAvailable: true, sessionId: sid('agent-1'), updatedAt: 1, running: false, blank: true })
    expect(sessions.scope(sid('agent-1'))).toBeUndefined()
    using reference = sessions.retainAgentScope(sid('agent-1'))
    const scoped = reference.binding.ctx
    const adapter = client.ctx.typert.contexts.getClient('agent')
    expect(adapter?.identity(client.ctx)).toBeUndefined()
    expect(adapter?.identity(scoped)).toBe(sid('agent-1'))
    const resolved = adapter?.resolve(sid('agent-1'))
    if (!isTypertOwnedValue(resolved)) throw new Error('expected invocation ownership')
    using invocation = resolved
    expect(invocation.value).toBe(scoped)

    await client.unload(SELF)
    expect(client.ctx.typert.contexts.getClient('agent')).toBeUndefined()
  })

  it('withholds a list received between socket loss and the next authenticated control baseline', async ({ mock, start }) => {
    const response = Promise.withResolvers<RemoteResult<SessionListValue>>()
    const scope = 'same-owner' as NonNullable<SessionListValue['listScope']>
    mock.remote.session.list.mockReturnValueOnce(response.promise).mockResolvedValue(ok({ items: [] }))
    let opens = 0
    mock.stream(EVENTS, (_args, stream) => {
      if (++opens === 1) stream.push({ type: 'ready', clientId: 'first', host: { home: '/home/mock' } })
    })
    mock.stream(CONTROL, (_args, stream) => {
      if (opens === 1) stream.push({ type: 'baseline', value: { projections: {}, listScope: scope } })
    })
    const { client, sessions } = await remoteBench(start)
    await mock.streams.drained(CONTROL)
    client.connection.reconnect()
    await mock.streams.opened(EVENTS, 2)
    expect(client.connection.generation.getSnapshot()).toBeUndefined()
    response.resolve(ok({ listScope: scope, items: [{ sessionId: sid('prior'), updatedAt: 1, running: false, blank: false, agentAvailable: true }] }))
    await client.flush()
    expect(sessions.list.getSnapshot()).toMatchObject({ phase: 'pending', ids: [] })
    mock.streams.push(EVENTS, { type: 'ready', clientId: 'second', host: { home: '/home/mock' } })
    await mock.streams.opened(CONTROL, 2)
    expect(sessions.list.getSnapshot().ids).toEqual([])
    mock.streams.push(CONTROL, BASELINE)
    await vi.waitFor(() => { expect(sessions.list.getSnapshot().phase).toBe('ready') })
    expect(sessions.list.getSnapshot().ids).toEqual([])
    expect(mock.log.calls('session/list')).toHaveLength(2)
  })

  it('waits for a Host generation before retrying the control stream', async ({ mock, start }) => {
    const accept = vi.spyOn(ClientSessions.prototype, 'handleControlFrame')
    const hostBack = Promise.withResolvers<undefined>()
    let opens = 0
    // The second $events generation stays unready until the test lets the Host answer.
    mock.stream(EVENTS, (_args, stream) => {
      opens += 1
      const ready = { type: 'ready', clientId: `mock-client-${String(opens)}`, host: { home: '/home/mock' } }
      if (opens === 1) stream.push(ready)
      else void hostBack.promise.then(() => { stream.push(ready) })
    })
    const client = await start()
    await vi.waitFor(() => { expect(baselines(accept)).toBe(1) })

    client.connection.reconnect()
    await mock.streams.opened(EVENTS, 2)
    expect(client.connection.generation.getSnapshot()).toBeUndefined()

    mock.streams.fail(CONTROL, new RemoteStreamCarrierError('offline'))
    await client.flush()
    expect(baselines(accept)).toBe(1)
    expect(mock.log.streams(CONTROL)).toHaveLength(1)

    hostBack.resolve(undefined)
    await vi.waitFor(() => { expect(baselines(accept)).toBe(2) })
    expect(client.connection.generation.getSnapshot()).toMatchObject({ id: 2 })
  })
})
