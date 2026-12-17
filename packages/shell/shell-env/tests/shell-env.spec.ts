/**
 * Registry tests for `@deepseek-ai/dsh-shell-env`: built-in facts, contributor
 * ownership and validation, collection ordering, effect-scoped disposal, and
 * the explicit disposer contract.
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, assert, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { ShellEnvRegistry } from '@deepseek-ai/dsh-shell-env'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import { brandString } from '@deepseek-ai/dsh-brand'

const redacted: unknown = expect.not.stringContaining('private')
const testToolSignal = new AbortController().signal

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

function execution(sessionId?: string): ToolExecution {
  return {
    signal: testToolSignal,
    token: Symbol('bash-env-test') as ToolExecution['token'],
    callId: brandString<ToolCallId>('bash-env-call'),
    rootCallId: brandString<ToolCallId>('bash-env-call'),
    name: 'bash',
    arguments: { command: 'true' },
    ...(sessionId === undefined
      ? {}
      : {
        agent: {
          session: {
            header: { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 0, isSeeded: false },
          },
        } as unknown as Agent,
      }),
  }
}

describe('ShellEnvRegistry', () => {
  it('isolates host policy snapshots by agent and target without publishing ordinary keys', () => {
    const registry = new ShellEnvRegistry(new Context())
    const managed = execution('managed').agent
    const delta = { PATH: '/tools', GH_TOKEN: undefined, GIT_ASKPASS: '' }
    const dispose = registry.registerExecutionEnv({
      name: 'deployment',
      resolve: (agent, target) => agent === managed && target === 'local' ? delta : undefined,
    })
    const first = registry.executionEnv(managed, 'local')
    delta.PATH = '/next'
    expect(first).toStrictEqual({ PATH: '/tools', GH_TOKEN: undefined, GIT_ASKPASS: '' })
    expect(Object.isFrozen(first)).toBe(true)
    expect(registry.executionEnv(managed, 'local')?.PATH).toBe('/next')
    expect(registry.executionEnv(managed, 'subagent')).toBeUndefined()
    expect(registry.executionEnv(execution('ordinary').agent, 'local')).toBeUndefined()
    expect(registry.list()).toEqual([])
    dispose()
    expect(registry.executionEnv(managed, 'local')).toBeUndefined()
  })

  it.each(['dSh_FAKE', 'GH_TOKEN', 'apiKey', 'bad=name', 'bad\0name', ''])('rejects unsafe assignments to %s', (key) => {
    const registry = new ShellEnvRegistry(new Context())
    registry.registerExecutionEnv({ name: 'unsafe', resolve: () => ({ [key]: 'private' }) })
    expect(() => registry.executionEnv(undefined, 'local')).toThrow(expect.objectContaining({
      name: 'ShellEnvError', code: 'SHELL_ENV_CONTRIBUTION_INVALID', message: redacted,
    }))
  })

  it('rejects conflicting overrides and removals in either order', () => {
    const registry = new ShellEnvRegistry(new Context())
    const set = { name: 'set', resolve: () => ({ PATH: '/bin' }) }
    const remove = { name: 'remove', resolve: () => ({ PATH: undefined }) }
    for (const pair of [[set, remove], [remove, set]]) {
      const disposers = pair.map(policy => registry.registerExecutionEnv(policy))
      expect(() => registry.executionEnv(undefined, 'local')).toThrow(/conflict/i)
      for (const dispose of disposers) dispose()
    }
  })

  it('checks names and Windows key aliases even when a policy requests removal', () => {
    const registry = new ShellEnvRegistry(new Context())
    const policy = { name: 'a', resolve: () => ({ Path: undefined }) }
    registry.registerExecutionEnv(policy)
    expect(() => registry.registerExecutionEnv(policy)).toThrow(/unique/)
    expect(() => registry.registerExecutionEnv({ ...policy, name: '' })).toThrow(/non-empty/)
    registry.registerExecutionEnv({ name: 'b', resolve: () => ({ PATH: '/tools' }) })
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    expect(() => registry.executionEnv(undefined, 'local')).toThrow(/conflict/i)
  })

  it('denies remote forwarding and redacts resolver failures', () => {
    const registry = new ShellEnvRegistry(new Context())
    registry.registerExecutionEnv({
      name: 'deployment',
      resolve: (_agent, target) => {
        if (target === 'remote') return { PATH: '/private' }
        throw new Error('private')
      },
    })
    for (const target of ['remote', 'local'] as const) {
      expect(() => registry.executionEnv(undefined, target)).toThrow(expect.objectContaining({
        name: 'ShellEnvError', code: 'SHELL_ENV_POLICY_UNAVAILABLE', message: redacted,
      }))
    }
  })

  it('cancels and drains first-registration lookups before disposing the registry', async () => {
    const ctx = new Context()
    const agent = execution('existing').agent
    assert.isDefined(agent)
    Object.assign(agent.session.header, { origin: 'subagent', parentSession: 'middle' })
    const release = Promise.withResolvers<undefined>()
    const stat = vi.fn(async (id: string, _options: { signal?: AbortSignal }) => {
      await release.promise
      return { header: { id, parentSession: 'root' } }
    })
    ctx.reflect.provide('agents', { get: () => undefined, list: () => [agent] })
    ctx.reflect.provide('sessionPersistence', { stat })
    const fiber = await ctx.plugin(BashEnvPlugin)
    ctx.shellEnv.requireExecutionEnv('deployment', brandString<SessionId>('root'))
    const signal = stat.mock.calls[0]?.[1].signal
    let disposed = false
    const stopping = fiber.dispose().then(() => { disposed = true })
    try {
      await vi.waitFor(() => { expect(signal?.aborted).toBe(true) })
      expect(disposed).toBe(false)
    } finally {
      release.resolve(undefined)
      await stopping
    }
    expect(stat).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })

  it('tracks existing Sessions when the first policy becomes mandatory and fails closed without storage', async () => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx)
    const agent = execution('restored').agent
    assert.isDefined(agent)
    Object.assign(agent.session.header, { origin: 'subagent', parentSession: 'unloaded' })
    await ctx.serial('agent/created', { agent, source: 'resume' })
    expect(registry.executionEnv(agent, 'local')).toBeUndefined()
    const id = brandString<SessionId>('managed')
    registry.requireExecutionEnv('first', id)
    registry.requireExecutionEnv('second', id)
    await ctx.serial('agent/created', { agent, source: 'resume', signal: testToolSignal })
    expect(() => registry.executionEnv(agent, 'local')).toThrow(/pending/i)
    await ctx.fiber.dispose()
  })

  it('blocks a cold nested recovery during disposal until the persisted chain is verified', async () => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx)
    const root = execution('root').agent
    const child = execution('child').agent
    const nested = execution('nested').agent
    assert.isDefined(root)
    assert.isDefined(child)
    assert.isDefined(nested)
    Object.assign(child.session.header, { parentSession: 'root', origin: 'subagent' })
    Object.assign(nested.session.header, { parentSession: 'child', origin: 'subagent' })
    registry.requireExecutionEnv('deployment', root.session.header.id)
    const gate = Promise.withResolvers<undefined>()
    ctx.reflect.provide('sessionPersistence', { stat: async (id: string) => {
      await gate.promise
      return { header: id === 'root' ? root.session.header : child.session.header }
    } })
    const creating = ctx.serial('agent/created', { agent: nested, source: 'resume', signal: testToolSignal })
    try {
      expect(() => registry.executionEnv(nested, 'local')).toThrow(/pending/i)
    } finally { gate.resolve(undefined); await creating }
    expect(() => registry.executionEnv(nested, 'subagent')).toThrow(/required/i)
    await ctx.fiber.dispose()
  })

  it.each(['failed', 'mismatch', 'cycle'])('allows an ordinary retry after a %s lookup', async (reason) => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx)
    const first = execution('restored').agent
    const retry = execution('restored').agent
    const parent = execution('personal').agent
    assert.isDefined(first)
    assert.isDefined(retry)
    assert.isDefined(parent)
    registry.requireExecutionEnv('deployment', brandString<SessionId>('unrelated'))
    let readable = false
    ctx.reflect.provide('sessionPersistence', { stat: async () => {
      if (readable) return { header: parent.session.header }
      if (reason === 'failed') throw new Error('private')
      if (reason === 'cycle') return { header: { ...parent.session.header, parentSession: 'restored' } }
      return undefined
    } })
    for (const agent of [first, retry]) {
      Object.assign(agent.session.header, { origin: 'subagent', parentSession: 'personal' })
      await ctx.serial('agent/created', { agent, source: 'resume' })
      if (!readable) expect(() => registry.executionEnv(agent, 'local')).toThrow(/pending/i)
      else expect(registry.executionEnv(agent, 'local')).toBeUndefined()
      readable = true
    }
    await ctx.fiber.dispose()
  })

  it('keeps required policies fail-closed across disposal, recovery and plugin replacement', async () => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx)
    const managed = execution('managed').agent
    const child = execution('child').agent
    assert.isDefined(managed)
    assert.isDefined(child)
    const parentSession = managed.session.header.id
    Object.assign(child.session.header, { parentSession, origin: 'subagent' })
    ctx.reflect.provide('agents', { get: () => managed, list: () => [managed, child] })
    registry.requireExecutionEnv('deployment', parentSession)
    expect(() => registry.executionEnv(child, 'local')).toThrow(/required/i)
    await ctx.serial('agent/created', { agent: child, source: 'resume' })
    const fiber = await ctx.plugin({
      inject: ['shellEnv'],
      apply(inner: Context) {
        inner.shellEnv.registerExecutionEnv({ name: 'deployment', resolve: () => ({ PATH: '/first' }) })
      },
    })
    expect(registry.executionEnv(child, 'local')).toEqual({ PATH: '/first' })
    await fiber.dispose()
    for (const agent of [managed, execution('managed').agent, child]) {
      expect(() => registry.executionEnv(agent, 'subagent')).toThrow(expect.objectContaining({ code: 'SHELL_ENV_POLICY_UNAVAILABLE' }))
    }
    const side = execution('side').agent
    assert.isDefined(side)
    Object.assign(side.session.header, { parentSession, origin: 'side' })
    expect(registry.executionEnv(side, 'local')).toBeUndefined()
    Object.assign(side.session.header, { parentSession, origin: undefined })
    await ctx.serial('agent/created', { agent: side, source: 'resume' })
    expect(() => registry.executionEnv(side, 'local')).toThrow(/required/i)
    const empty = registry.registerExecutionEnv({ name: 'deployment', resolve: () => ({}) })
    expect(() => registry.executionEnv(managed, 'local')).toThrow(/required/i)
    empty()
    const skipped = registry.registerExecutionEnv({ name: 'deployment', resolve: () => undefined })
    expect(() => registry.executionEnv(managed, 'local')).toThrow(/required/i)
    skipped()
    registry.registerExecutionEnv({ name: 'deployment', resolve: () => ({ PATH: '/second' }) })
    expect(registry.executionEnv(managed, 'local')).toEqual({ PATH: '/second' })
  })

  it('collects unconditional shell facts and the current agent session id', () => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx, { dshHome: './test-dsh-home' })

    expect(registry.collect(execution())).toEqual({
      DSH_HOME: resolve('./test-dsh-home'),
      DSH_NODE_EXECUTABLE: process.execPath,
      DSH_SHELL: '1',
    })
    expect(registry.collect(execution('session-a'))).toEqual({
      DSH_HOME: resolve('./test-dsh-home'),
      DSH_NODE_EXECUTABLE: process.execPath,
      DSH_SESSION_ID: 'session-a',
      DSH_SHELL: '1',
    })
  })

  it('omits the Node executable inside a single-executable application', () => {
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue({ isSea: () => true })
    expect(new ShellEnvRegistry(new Context()).collect(execution())).not.toHaveProperty('DSH_NODE_EXECUTABLE')
  })

  it('keeps the Node executable where the runtime answers no single-executable module', () => {
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined)
    expect(new ShellEnvRegistry(new Context()).collect(execution()).DSH_NODE_EXECUTABLE).toBe(process.execPath)
  })

  it('collects the launcher-provided profile name, directory, and installation directory when a profile context exists', () => {
    const ctx = new Context()
    ctx.provide('profileContext', {
      name: 'web', dir: '/profiles/web', patchPath: '/profiles/web/cordis.patch.yml', installAnchor: '/dsh/package.json',
      cwd: '/work', home: '/home', startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
    })
    const registry = new ShellEnvRegistry(ctx, { dshHome: './test-dsh-home' })
    expect(registry.collect(execution())).toMatchObject({
      DSH_INSTALL_DIR: '/dsh', DSH_PROFILE: 'web', DSH_PROFILE_DIR: '/profiles/web',
    })
    for (const key of ['DSH_PROFILE', 'DSH_INSTALL_DIR', 'DSH_NODE_EXECUTABLE']) {
      expect(() => registry.register({
        name: `${key}-claimer`,
        variables: { [key]: { description: 'Reserved key.' } },
        resolve: () => ({}),
      })).toThrow(new RegExp(`reserved key "${key}"`))
    }
  })

  it('resolves DSH_HOME from the ambient override or the user-home default', () => {
    vi.stubEnv('DSH_HOME', './ambient-dsh-home')
    const fromEnvironment = new ShellEnvRegistry(new Context())
    expect(fromEnvironment.collect(execution()).DSH_HOME).toBe(resolve('./ambient-dsh-home'))

    vi.stubEnv('DSH_HOME', undefined)
    const fromDefault = new ShellEnvRegistry(new Context())
    expect(fromDefault.collect(execution()).DSH_HOME).toBe(join(homedir(), '.dsh'))
  })

  it('collects declared contributor variables and omits unavailable values', () => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx, { dshHome: './test-dsh-home' })
    registry.register({
      name: 'optional-session-fact',
      variables: {
        DSH_SESSION_OPTIONAL: { description: 'Optional session-scoped test fact.' },
      },
      resolve: exec => exec.agent === undefined ? {} : { DSH_SESSION_OPTIONAL: exec.agent.session.header.id },
    })
    registry.register({
      name: 'always-available-fact',
      variables: {
        DSH_ALWAYS_AVAILABLE: { description: 'Always-available test fact.' },
      },
      resolve: () => ({ DSH_ALWAYS_AVAILABLE: 'yes' }),
    })

    expect(registry.collect(execution())).not.toHaveProperty('DSH_SESSION_OPTIONAL')
    expect(registry.collect(execution()).DSH_ALWAYS_AVAILABLE).toBe('yes')
    expect(registry.collect(execution('session-b')).DSH_SESSION_OPTIONAL).toBe('session-b')
    expect(registry.list()).toEqual([
      {
        contributor: 'always-available-fact',
        description: 'Always-available test fact.',
        key: 'DSH_ALWAYS_AVAILABLE',
      },
      {
        contributor: 'optional-session-fact',
        description: 'Optional session-scoped test fact.',
        key: 'DSH_SESSION_OPTIONAL',
      },
    ])
  })

  it('rejects duplicate variable ownership at registration time', () => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx, { dshHome: './test-dsh-home' })
    registry.register({
      name: 'first',
      variables: { DSH_SHARED: { description: 'First owner.' } },
      resolve: () => ({ DSH_SHARED: 'first' }),
    })

    expect(() => registry.register({
      name: 'second',
      variables: { DSH_SHARED: { description: 'Second owner.' } },
      resolve: () => ({ DSH_SHARED: 'second' }),
    })).toThrow(/DSH_SHARED.*first.*second|DSH_SHARED.*second.*first/)
  })

  it('rejects duplicate contributor names and malformed declarations', () => {
    const registry = new ShellEnvRegistry(new Context(), { dshHome: './test-dsh-home' })
    registry.register({
      name: 'declared',
      variables: { DSH_DECLARED: { description: 'Declared fact.' } },
      resolve: () => ({}),
    })

    expect(() => registry.register({
      name: 'declared',
      variables: { DSH_ANOTHER: { description: 'Another fact.' } },
      resolve: () => ({}),
    })).toThrow(/already registered/)
    expect(() => registry.register({
      name: ' ',
      variables: { DSH_BLANK_NAME: { description: 'Blank owner.' } },
      resolve: () => ({}),
    })).toThrow(/name must be non-empty/)
    expect(() => registry.register({
      name: 'invalid-key',
      variables: { dsh_invalid: { description: 'Invalid key.' } } as unknown as Record<'DSH_INVALID', { description: string }>,
      resolve: () => ({}),
    })).toThrow(/invalid key/)
    expect(() => registry.register({
      name: 'reserved-key',
      variables: { DSH_HOME: { description: 'Reserved key.' } },
      resolve: () => ({}),
    })).toThrow(/reserved key/)
    expect(() => registry.register({
      name: 'blank-description',
      variables: { DSH_BLANK_DESCRIPTION: { description: ' ' } },
      resolve: () => ({}),
    })).toThrow(/must describe/)
  })

  it('rejects undeclared variables returned by a contributor', () => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx, { dshHome: './test-dsh-home' })
    registry.register({
      name: 'drifted-provider',
      variables: { DSH_DECLARED: { description: 'Declared fact.' } },
      resolve: () => ({ DSH_UNDECLARED: 'bad' }),
    })

    expect(() => registry.collect(execution())).toThrow(/drifted-provider.*DSH_UNDECLARED/)
    expect(() => registry.collect(execution())).toThrow(expect.objectContaining({ name: 'ShellEnvError', code: 'SHELL_ENV_CONTRIBUTION_INVALID' }))
  })

  it('rejects non-string values returned by a contributor', () => {
    const registry = new ShellEnvRegistry(new Context(), { dshHome: './test-dsh-home' })
    registry.register({
      name: 'wrong-value-type',
      variables: { DSH_STRING: { description: 'String fact.' } },
      resolve: () => ({ DSH_STRING: 42 }) as unknown as Record<'DSH_STRING', string>,
    })

    expect(() => registry.collect(execution())).toThrow(/wrong-value-type.*non-string.*DSH_STRING/)
    expect(() => registry.collect(execution())).toThrow(expect.objectContaining({ name: 'ShellEnvError', code: 'SHELL_ENV_CONTRIBUTION_INVALID' }))
  })

  it('removes an effect-scoped contributor when its plugin is disposed', async () => {
    const ctx = new Context()
    const registry = new ShellEnvRegistry(ctx, { dshHome: './test-dsh-home' })
    const fiber = await ctx.plugin({
      inject: ['shellEnv'],
      apply(inner: Context) {
        inner.shellEnv.register({
          name: 'temporary',
          variables: { DSH_TEMPORARY: { description: 'Temporary fact.' } },
          resolve: () => ({ DSH_TEMPORARY: 'present' }),
        })
      },
    })

    expect(registry.collect(execution()).DSH_TEMPORARY).toBe('present')
    await fiber.dispose()
    expect(registry.collect(execution())).not.toHaveProperty('DSH_TEMPORARY')
  })

  it('returns an explicit contributor disposer', () => {
    const registry = new ShellEnvRegistry(new Context(), { dshHome: './test-dsh-home' })
    const dispose = registry.register({
      name: 'explicit-disposal',
      variables: { DSH_EXPLICIT_DISPOSAL: { description: 'Explicitly disposed fact.' } },
      resolve: () => ({ DSH_EXPLICIT_DISPOSAL: 'present' }),
    })

    expect(registry.collect(execution()).DSH_EXPLICIT_DISPOSAL).toBe('present')
    dispose()
    expect(registry.collect(execution())).not.toHaveProperty('DSH_EXPLICIT_DISPOSAL')
  })

  it('the plugin registers the service with no contributors on load', async () => {
    const ctx = new Context()
    await ctx.plugin(BashEnvPlugin)
    expect(ctx.shellEnv).toBeInstanceOf(ShellEnvRegistry)
    expect(ctx.shellEnv.list()).toEqual([])
  })
})
