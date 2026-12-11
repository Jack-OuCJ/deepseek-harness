/** Host Remote authorization with the real flow service and a test credential store. */

import { ReadableStream, type ReadableStreamDefaultController } from 'node:stream/web'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService, { type AuthorizationFlow, type AuthorizationSession } from '@deepseek-ai/dsh-authorization'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import type { PeerId, Principal, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import SettingsController from '../src/index.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    authorizationTestGuest: { readonly kind: 'authorization-test-guest' }
  }
}

const KEY = credentialKey('fixture', 'provider')
const GRANT = { kind: 'grant', payload: { refreshToken: 'fixture-token' } } as const

async function boot(mountService = true, mountProvider = true): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  if (mountProvider) await ctx.plugin(MemoryCredentials)
  if (mountService) await ctx.plugin(AuthorizationService)
  await ctx.plugin(SettingsController)
  return ctx
}

function register(ctx: Context, run: AuthorizationFlow['run'], method = 'oauth', key = KEY) {
  return ctx.authorization.registerFlow({ key, label: 'Fixture', methods: [{ id: method, label: 'Sign in' }], run })
}

function invocation(ctx: Context, principal: Principal = { kind: 'owner' }, cleanup: 'close' | 'throw' | 'none' = 'close') {
  const abort = new AbortController()
  const opened = Promise.withResolvers<ReadableStreamDefaultController<unknown>>()
  const reader = new ReadableStream<unknown>({ start: (output) => { opened.resolve(output) } }).getReader()
  let inputFailure = false
  const iterator: AsyncIterator<unknown> = {
    async next() {
      const result = await reader.read()
      return result.done ? { value: undefined, done: true } : { value: result.value, done: false }
    },
  }
  if (cleanup !== 'none') {
    iterator.return = async () => {
      if (inputFailure) await reader.cancel().catch(() => undefined)
      else await reader.cancel()
      if (cleanup === 'throw') throw new Error('sensitive cleanup failure')
      return { value: undefined, done: true }
    }
  }
  const call: RemoteInvocation = {
    request: { namespace: 'authorization', method: 'signIn', args: { key: KEY } },
    service: 'authorizationController',
    peer: {
      id: 'fixture-peer' as PeerId, ctx, principal, signal: abort.signal, interactions: 'none',
      async dispose() { abort.abort() },
    },
    signal: abort.signal,
    uplink<In>() {
      const source: AsyncIterable<unknown> = { [Symbol.asyncIterator]: () => iterator }
      return source as AsyncIterable<In>
    },
  }
  const controller = ctx.extend({ invocation: call }).authorizationController
  return {
    controller, abort,
    open: (key: string = KEY) => controller.signIn(key, abort.signal)[Symbol.asyncIterator](),
    send: async (item: unknown) => { (await opened.promise).enqueue(item) },
    end: async () => { (await opened.promise).close() },
    async failInput(disconnect = false) {
      inputFailure = true
      const output = await opened.promise
      output.error(new Error('sensitive uplink failure'))
      if (disconnect) abort.abort()
    },
  }
}

function answer(sequence: number, value: string) {
  return { kind: 'answer', sequence, value }
}

function ask(session: AuthorizationSession) {
  return session.prompt({ kind: 'text', message: 'Paste the redirect URL' })
}

describe('authorization Remote', () => {
  it('mounts its own namespace and rejects non-owners even if the Gateway allowed dispatch', async () => {
    const ctx = await boot()
    const guest = invocation(ctx, { kind: 'authorization-test-guest' })
    const run = vi.fn()
    register(ctx, run)
    await ctx.credentials.modifyRecord(KEY, async () => GRANT)
    const describeRecord = vi.spyOn(ctx.credentials, 'describeRecord')
    const deleteRecord = vi.spyOn(ctx.credentials, 'deleteRecord')
    expect(ctx.authorizationController.typertRemote.namespace).toBe('authorization')
    expect(remoteMethods(ctx.authorizationController)).toEqual([
      { method: 'describe', invocation: { kind: 'direct' } },
      { method: 'signIn', invocation: { kind: 'direct' }, mode: 'stream' },
      { method: 'signOut', invocation: { kind: 'direct' } },
    ])
    await expect(guest.controller.describe(KEY)).rejects.toMatchObject({ code: 'authorization/owner-required' })
    await expect(guest.open().next()).rejects.toMatchObject({ code: 'authorization/owner-required' })
    await expect(guest.controller.signOut(KEY)).rejects.toMatchObject({ code: 'authorization/owner-required', details: {} })
    await expect(ctx.authorizationController.describe(KEY)).rejects.toMatchObject({ code: 'authorization/owner-required' })
    await expect(ctx.authorizationController.signOut(KEY)).rejects.toMatchObject({ code: 'authorization/owner-required' })
    expect(describeRecord).not.toHaveBeenCalled()
    expect(deleteRecord).not.toHaveBeenCalled()
    expect(await ctx.credentials.readRecord(KEY)).toEqual(GRANT)
    expect(run).not.toHaveBeenCalled()
  })

  it('relays prompts and only reports success after a grant is stored', async () => {
    const ctx = await boot()
    const call = invocation(ctx)
    const received = vi.fn()
    register(ctx, async (session) => {
      expect(session.method).toBe('oauth')
      const notice = { message: 'Open this page', url: 'https://example.test/authorize', code: 'TEST', private: 'not a frame field' }
      session.notify(notice)
      const secret = await session.prompt({ kind: 'secret', message: 'Paste a code', placeholder: 'Code' })
      const account = await session.prompt({ kind: 'select', message: 'Choose an account', options: [
        { id: 'account', label: 'Account', description: 'not a frame field' },
      ] })
      received(secret, account)
      await session.commit(GRANT)
    })
    await ctx.credentials.modifyRecord(KEY, async () => ({ kind: 'api-key', key: 'not-an-oauth-grant' }))
    expect(await call.controller.describe(KEY)).toEqual({ configured: false, inFlight: false })

    const stream = call.open()
    expect((await stream.next()).value).toEqual({ kind: 'notice', message: 'Open this page', url: 'https://example.test/authorize', code: 'TEST' })
    expect((await stream.next()).value).toEqual({ kind: 'prompt', sequence: 1, prompt: 'secret', message: 'Paste a code', placeholder: 'Code' })
    expect(await call.controller.describe(KEY)).toEqual({ configured: false, inFlight: true })
    const exactByteLimit = '界'.repeat(2730) + 'ab'
    await call.send(answer(1, exactByteLimit))
    expect((await stream.next()).value).toEqual({ kind: 'prompt', sequence: 2, prompt: 'select', message: 'Choose an account', options: [
      { id: 'account', label: 'Account' },
    ] })
    await call.send(answer(2, 'account'))
    await call.end()
    expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'authorized' })
    expect((await stream.next()).done).toBe(true)
    expect(received).toHaveBeenCalledWith(exactByteLimit, 'account')
    expect(await ctx.credentials.readRecord(KEY)).toEqual(GRANT)
    expect(await call.controller.describe(KEY)).toEqual({ configured: true, inFlight: false })
  })

  it('withdraws a prompt without cancelling its flow or reusing its sequence', async () => {
    const ctx = await boot()
    const call = invocation(ctx)
    const withdrawal = new AbortController()
    register(ctx, async (session) => {
      await expect(session.prompt({ kind: 'text', signal: withdrawal.signal, message: 'Optional paste' })).rejects.toMatchObject({ name: 'AbortError' })
      await ask(session)
      await session.commit(GRANT)
    })
    const stream = call.open()
    expect((await stream.next()).value).toMatchObject({ kind: 'prompt', sequence: 1 })
    withdrawal.abort()
    expect((await stream.next()).value).toEqual({ kind: 'withdrawn', sequence: 1 })
    expect((await stream.next()).value).toMatchObject({ kind: 'prompt', sequence: 2 })
    await call.send(answer(2, 'redirect'))
    expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'authorized' })
    expect((await stream.next()).done).toBe(true)
  })

  it.each(['cancel item', 'disconnect', 'uplink end', 'iterator return'] as const)(
    'releases only the stream’s attempt on %s', async (kind) => {
      const ctx = await boot()
      const call = invocation(ctx)
      const finished = Promise.withResolvers<undefined>()
      register(ctx, async (session) => {
        try {
          await ask(session)
          await session.commit(GRANT)
        } finally {
          finished.resolve(undefined)
        }
      })
      const stream = call.open()
      expect((await stream.next()).value).toMatchObject({ kind: 'prompt', sequence: 1 })

      const other = invocation(ctx)
      const competing = other.open()
      await expect(competing.next()).rejects.toMatchObject({ code: 'authorization/in-flight' })
      other.abort.abort()
      expect(await call.controller.describe(KEY)).toEqual({ configured: false, inFlight: true })

      if (kind === 'iterator return') {
        await stream.return?.()
      } else {
        if (kind === 'cancel item') await call.send({ kind: 'cancel' })
        else if (kind === 'disconnect') call.abort.abort()
        else await call.end()
        expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'cancelled' })
        expect((await stream.next()).done).toBe(true)
      }
      await finished.promise
      expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
      expect(await call.controller.describe(KEY)).toEqual({ configured: false, inFlight: false })
    },
  )

  it.each([
    { value: answer(2, 'wrong-sequence'), select: false },
    { value: answer(1, ''), select: false },
    { value: answer(1, '界'.repeat(2731)), select: false },
    { value: answer(1, 'unoffered'), select: true },
    { value: { kind: 'answer', sequence: NaN, value: 'invalid-sequence' }, select: false },
  ])('rejects invalid answers without sending their values back', async ({ value, select }) => {
    const ctx = await boot()
    const call = invocation(ctx)
    const accepted = vi.fn()
    register(ctx, async (session) => {
      const result = select
        ? await session.prompt({ kind: 'select', message: 'Choose', options: [{ id: 'allowed', label: 'Allowed' }] })
        : await ask(session)
      accepted(result)
      await session.commit(GRANT)
    })
    const stream = call.open()
    expect((await stream.next()).value).toMatchObject({ kind: 'prompt', sequence: 1 })
    await call.send(value)
    await expect(stream.next()).rejects.toMatchObject({
      code: 'authorization/invalid-answer', message: 'Answer does not match an outstanding sign-in prompt', details: {},
    })
    expect(accepted).not.toHaveBeenCalled()
    expect(await call.controller.describe(KEY)).toEqual({ configured: false, inFlight: false })
  })

  it('reports missing services, flow, and OAuth method as unavailable', async () => {
    for (const ctx of [await boot(false), await boot(false, false), await boot()]) {
      const call = invocation(ctx)
      expect(await call.controller.describe(KEY)).toBeUndefined()
      await expect(call.open().next()).rejects.toMatchObject({ code: 'authorization/unavailable' })
      await expect(call.controller.signOut(KEY)).rejects.toMatchObject({ code: 'authorization/unavailable' })
    }
    const ctx = await boot()
    const run = vi.fn()
    register(ctx, run, 'api-key')
    const call = invocation(ctx)
    expect(await call.controller.describe(KEY)).toBeUndefined()
    await expect(call.open().next()).rejects.toMatchObject({ code: 'authorization/unavailable' })
    await expect(call.controller.signOut(KEY)).rejects.toMatchObject({ code: 'authorization/unavailable' })
    await expect(call.controller.describe('invalid key')).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(call.open('invalid key').next()).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(call.controller.signOut('invalid key')).rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(run).not.toHaveBeenCalled()
  })

  it('returns stable errors for credential storage and flow failures', async () => {
    const ctx = await boot()
    const call = invocation(ctx)
    const dispose = register(ctx, async () => { throw new Error('provider error contains a sensitive redirect and token') })
    const provider = vi.spyOn(ctx.credentials, 'describeRecord')
    provider.mockRejectedValueOnce(new Error('storage failure contains a record payload'))
    await expect(call.controller.describe(KEY)).rejects.toMatchObject({
      code: 'authorization/failed', message: 'Could not read sign-in status', details: {},
    })
    await expect(call.open().next()).rejects.toMatchObject({
      code: 'authorization/failed', message: 'Sign-in did not complete', details: {},
    })
    dispose()
    register(ctx, async () => undefined)
    await expect(invocation(ctx).open().next()).rejects.toMatchObject({
      code: 'authorization/failed', message: 'Sign-in did not complete', details: {},
    })
  })

  it('returns no status when a flow is disposed while reading grant presence', async () => {
    const ctx = await boot()
    const dispose = register(ctx, vi.fn())
    vi.spyOn(ctx.credentials, 'describeRecord').mockImplementationOnce(async () => {
      dispose()
      return { configured: true, kind: 'grant', writable: true }
    })
    expect(await invocation(ctx).controller.describe(KEY)).toBeUndefined()
  })

  it('does not show a prompt whose signal was already withdrawn', async () => {
    const ctx = await boot()
    const call = invocation(ctx)
    register(ctx, async (session) => {
      session.notify({ message: 'Browser callback received' })
      await expect(session.prompt({
        kind: 'text', message: 'Paste the redirect URL', signal: AbortSignal.abort(),
      })).rejects.toMatchObject({ name: 'AbortError' })
      await session.commit(GRANT)
    })
    const stream = call.open()
    expect((await stream.next()).value).toEqual({ kind: 'notice', message: 'Browser callback received' })
    expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'authorized' })
    expect((await stream.next()).done).toBe(true)
  })

  it('rejects a prompt from a flow that continues after settlement', async () => {
    const ctx = await boot()
    const call = invocation(ctx)
    const resume = Promise.withResolvers<undefined>()
    const prompted = Promise.withResolvers<unknown>()
    onTestFinished(() => { resume.resolve(undefined) })
    register(ctx, async (session) => {
      session.notify({ message: 'Waiting for the browser' })
      await resume.promise
      prompted.resolve(await ask(session).catch((error: unknown) => error))
    })
    const stream = call.open()
    expect((await stream.next()).value).toEqual({ kind: 'notice', message: 'Waiting for the browser' })
    await call.send({ kind: 'cancel' })
    expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'cancelled' })
    resume.resolve(undefined)
    expect(await prompted.promise).toMatchObject({ name: 'AbortError' })
    expect((await stream.next()).done).toBe(true)
  })

  it('withdraws any unresolved prompt when authorization settles', async () => {
    const ctx = await boot()
    const call = invocation(ctx)
    const abandoned = Promise.withResolvers<unknown>()
    register(ctx, async (session) => {
      void ask(session).catch(abandoned.resolve)
      await session.commit(GRANT)
    })
    const stream = call.open()
    expect((await stream.next()).value).toMatchObject({ kind: 'prompt', sequence: 1 })
    expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'authorized' })
    expect(await abandoned.promise).toMatchObject({ name: 'AbortError' })
    expect((await stream.next()).done).toBe(true)
  })

  it('cancels a later prompt after the owner half-closes the uplink', async () => {
    const ctx = await boot()
    const call = invocation(ctx, { kind: 'owner' }, 'none')
    const askLater = Promise.withResolvers<undefined>()
    onTestFinished(() => { askLater.resolve(undefined) })
    register(ctx, async (session) => {
      session.notify({ message: 'Opening authorization page' })
      await askLater.promise
      await ask(session)
    })
    await call.end()
    const stream = call.open()
    expect((await stream.next()).value).toEqual({ kind: 'notice', message: 'Opening authorization page' })
    askLater.resolve(undefined)
    expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'cancelled' })
    expect((await stream.next()).done).toBe(true)
  })

  it('bounds buffered frames and unanswered prompts', async () => {
    const ctx = await boot()
    const dispose = register(ctx, async (session) => {
      session.notify({ message: '界'.repeat(65536) })
    })
    const largeOutput = invocation(ctx)
    await expect(largeOutput.open().next()).rejects.toMatchObject({ code: 'authorization/failed', message: 'Sign-in interaction exceeded its limits' })
    dispose()
    register(ctx, async (session) => {
      await Promise.allSettled(Array.from({ length: 17 }, () => ask(session)))
    })
    const manyPrompts = invocation(ctx)
    async function drain() {
      for await (const frame of manyPrompts.controller.signIn(KEY, manyPrompts.abort.signal)) {
        expect(frame).toMatchObject({ kind: 'prompt' })
      }
    }
    await expect(drain()).rejects.toMatchObject({ code: 'authorization/failed', message: 'Sign-in interaction exceeded its limits' })
  })

  it('reports unexpected uplink and cleanup failures without their error text', async () => {
    const ctx = await boot()
    register(ctx, async (session) => {
      await ask(session)
      await session.commit(GRANT)
    })
    const unreadable = invocation(ctx)
    const brokenStream = unreadable.open()
    expect((await brokenStream.next()).value).toMatchObject({ kind: 'prompt' })
    await unreadable.failInput()
    await expect(brokenStream.next()).rejects.toMatchObject({ code: 'authorization/failed', message: 'Could not receive the sign-in answer', details: {} })

    const disconnected = invocation(ctx)
    const disconnectedStream = disconnected.open()
    expect((await disconnectedStream.next()).value).toMatchObject({ kind: 'prompt' })
    await disconnected.failInput(true)
    expect((await disconnectedStream.next()).value).toEqual({ kind: 'settled', status: 'cancelled' })
    expect((await disconnectedStream.next()).done).toBe(true)

    const badCleanup = invocation(ctx, { kind: 'owner' }, 'throw')
    const cancelledStream = badCleanup.open()
    expect((await cancelledStream.next()).value).toMatchObject({ kind: 'prompt' })
    await badCleanup.send({ kind: 'cancel' })
    await expect(cancelledStream.next()).rejects.toMatchObject({ code: 'authorization/failed', message: 'Sign-in interaction did not complete', details: {} })
  })

  it('waits for an admitted commit even if the transport aborts', async () => {
    const ctx = await boot()
    const call = invocation(ctx)
    const writing = Promise.withResolvers<undefined>()
    const written = Promise.withResolvers<undefined>()
    const provider = ctx.credentials
    const modify = provider.modifyRecord.bind(provider)
    vi.spyOn(provider, 'modifyRecord').mockImplementationOnce(async (key, update) => {
      writing.resolve(undefined)
      await written.promise
      return modify(key, update)
    })
    register(ctx, async (session) => {
      await ask(session)
      await session.commit(GRANT)
    })
    const stream = call.open()
    expect((await stream.next()).value).toMatchObject({ kind: 'prompt', sequence: 1 })
    await call.send(answer(1, 'redirect'))
    await writing.promise
    try {
      call.abort.abort()
      expect(await call.controller.describe(KEY)).toEqual({ configured: false, inFlight: true })
      await expect(invocation(ctx).controller.signOut(KEY)).rejects.toMatchObject({
        code: 'authorization/in-flight', message: 'Another sign-in is already in progress', details: {},
      })
    } finally {
      written.resolve(undefined)
    }
    expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'authorized' })
    expect((await stream.next()).done).toBe(true)
  })
})

describe('authorization sign-out Remote', () => {
  it('idempotently removes only the stored grant without reading its secret or running the flow', async () => {
    const ctx = await boot()
    const { controller } = invocation(ctx)
    const otherGrant = credentialKey('fixture', 'other-provider')
    const apiKey = credentialKey('fixture', 'api-key-provider')
    const ref = credentialRef('FIXTURE_KEY')
    const API_KEY = { kind: 'api-key', key: 'fixture-api-key' } as const
    const run = vi.fn()
    register(ctx, run)
    await ctx.credentials.modifyRecord(KEY, async () => GRANT)
    await ctx.credentials.modifyRecord(otherGrant, async () => GRANT)
    await ctx.credentials.modifyRecord(apiKey, async () => API_KEY)
    await ctx.credentials.set(ref, 'fixture-reference')
    const read = vi.spyOn(ctx.credentials, 'readRecord')
    const onUpdated = vi.fn()
    ctx.on('credentials/record-updated', onUpdated)

    expect(await controller.describe(KEY)).toEqual({ configured: true, inFlight: false })
    await expect(controller.signOut(KEY)).resolves.toBeUndefined()
    await expect(controller.signOut(KEY)).resolves.toBeUndefined()
    expect(await controller.describe(KEY)).toEqual({ configured: false, inFlight: false })
    expect(read).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    expect(onUpdated.mock.calls).toEqual([[KEY]])
    expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
    expect(await ctx.credentials.readRecord(otherGrant)).toEqual(GRANT)
    expect(await ctx.credentials.readRecord(apiKey)).toEqual(API_KEY)
    expect(await ctx.credentials.resolve(ref)).toEqual({ value: 'fixture-reference', source: 'memory' })
  })

  it('refuses a non-grant record and a flow that offers multiple methods', async () => {
    const ctx = await boot()
    const { controller } = invocation(ctx)
    const dispose = register(ctx, vi.fn())
    const apiKey = { kind: 'api-key', key: 'fixture-api-key' } as const
    await ctx.credentials.modifyRecord(KEY, async () => apiKey)
    const remove = vi.spyOn(ctx.credentials, 'deleteRecord')
    await expect(controller.signOut(KEY)).rejects.toMatchObject({ code: 'authorization/unavailable', details: {} })
    expect(await ctx.credentials.readRecord(KEY)).toEqual(apiKey)

    dispose()
    ctx.authorization.registerFlow({
      key: KEY, label: 'Fixture', methods: [{ id: 'oauth', label: 'OAuth' }, { id: 'api-key', label: 'API key' }], run: vi.fn(),
    })
    await ctx.credentials.modifyRecord(KEY, async () => GRANT)
    await expect(controller.signOut(KEY)).rejects.toMatchObject({ code: 'authorization/unavailable', details: {} })
    expect(await ctx.credentials.readRecord(KEY)).toEqual(GRANT)
    expect(remove).not.toHaveBeenCalled()
  })

  it('redacts provider refusals and releases the key after storage fails', async () => {
    const ctx = await boot()
    const { controller } = invocation(ctx)
    register(ctx, vi.fn())
    await ctx.credentials.modifyRecord(KEY, async () => GRANT)
    vi.spyOn(ctx.credentials, 'describeRecord').mockImplementationOnce(() => { throw new Error(GRANT.payload.refreshToken) })
    vi.spyOn(ctx.credentials, 'deleteRecord').mockRejectedValueOnce(new Error(GRANT.payload.refreshToken))
    const failure = {
      code: 'authorization/failed', message: 'Could not confirm sign-out. Check sign-in status before retrying.', details: {},
    }
    await expect(controller.signOut(KEY)).rejects.toMatchObject(failure)
    await expect(controller.signOut(KEY)).rejects.toMatchObject(failure)
    expect(await ctx.credentials.readRecord(KEY)).toEqual(GRANT)
    await controller.signOut(KEY)
    expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  })

  it('does not delete when the flow is withdrawn while checking the stored record', async () => {
    const ctx = await boot()
    const { controller } = invocation(ctx)
    const dispose = register(ctx, vi.fn())
    await ctx.credentials.modifyRecord(KEY, async () => GRANT)
    vi.spyOn(ctx.credentials, 'describeRecord').mockImplementationOnce(async () => {
      dispose()
      return { configured: true, kind: 'grant', writable: true }
    })
    await expect(controller.signOut(KEY)).rejects.toMatchObject({ code: 'authorization/unavailable' })
    expect(await ctx.credentials.readRecord(KEY)).toEqual(GRANT)
  })

  it.each(['describeRecord', 'deleteRecord'] as const)('blocks same-key sign-in and sign-out during %s', async (method) => {
    const ctx = await boot()
    const first = invocation(ctx)
    const other = invocation(ctx)
    const checkingOrDeleting = Promise.withResolvers<undefined>()
    const resume = Promise.withResolvers<undefined>()
    const run = vi.fn((session: AuthorizationSession) => session.commit(GRANT))
    const secondKey = credentialKey('fixture', 'second-provider')
    register(ctx, run)
    register(ctx, vi.fn(), 'oauth', secondKey)
    await ctx.credentials.modifyRecord(KEY, async () => GRANT)
    await ctx.credentials.modifyRecord(secondKey, async () => GRANT)
    const provider = ctx.credentials
    async function pause<T>(operation: () => Promise<T>): Promise<T> {
      checkingOrDeleting.resolve(undefined)
      await resume.promise
      return operation()
    }
    if (method === 'describeRecord') {
      const describeRecord = provider.describeRecord.bind(provider)
      vi.spyOn(provider, method).mockImplementationOnce(key => pause(() => describeRecord(key)))
    } else {
      const deleteRecord = provider.deleteRecord.bind(provider)
      vi.spyOn(provider, method).mockImplementationOnce(key => pause(() => deleteRecord(key)))
    }

    const signingOut = first.controller.signOut(KEY)
    try {
      await checkingOrDeleting.promise
      const busy = { code: 'authorization/in-flight', message: 'Another sign-out is already in progress', details: {} }
      await expect(other.open().next()).rejects.toMatchObject(busy)
      await expect(other.controller.signOut(KEY)).rejects.toMatchObject(busy)
      await other.controller.signOut(secondKey)
      expect(run).not.toHaveBeenCalled()
      expect(await provider.readRecord(KEY)).toEqual(GRANT)
      expect(await provider.readRecord(secondKey)).toBeUndefined()
    } finally {
      resume.resolve(undefined)
      await signingOut
    }
    expect(await provider.readRecord(KEY)).toBeUndefined()
    const stream = invocation(ctx).open()
    expect((await stream.next()).value).toEqual({ kind: 'settled', status: 'authorized' })
    expect((await stream.next()).done).toBe(true)
    expect(await provider.readRecord(KEY)).toEqual(GRANT)
  })
})
