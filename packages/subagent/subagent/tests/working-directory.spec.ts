import { startTestActivation } from './local-activation.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Fork from '@deepseek-ai/dsh-subagent-fork-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-child-directory-'))
  const origin = join(root, 'origin')
  const first = join(origin, 'first')
  const second = join(origin, 'second')
  await mkdir(first, { recursive: true })
  await mkdir(second)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Fork, { providerName: 'fork' })
  const adapter = new MockAdapter([textResponse('parent'), textResponse('child'), textResponse('continued')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const { agent: parent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('directory-parent'),
    meta: { cwd: origin },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  return { ctx, parent, origin, first, second, adapter }
}

describe('subagent working directories', () => {
  it.each(['spawn', 'fork'])('%s inherits current directory independently of origin and inherited history', async (provider) => {
    const { ctx, parent, origin, first, second } = await fixture()
    await ctx.workingDirectory.set(parent, first)
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'record first directory' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    const selected = await ctx.workingDirectory.set(parent, second)
    const run = await startTestActivation(ctx, provider, {
      parent, prompt: [{ type: 'text', text: 'child' }], signal: new AbortController().signal,
    })
    await run.result
    const child = run.localAgent
    expect(child.session.header.cwd).toBe(origin)
    expect(ctx.workingDirectory.get(child.session)).toBe(selected)
    await ctx.workingDirectory.set(parent, first)
    expect(ctx.workingDirectory.get(child.session)).toBe(selected)
    await run.dispose()
  })

  it.each(['relative', 'absolute'])('retains an explicit %s directory when a continuable child cold-resumes', async (form) => {
    const { ctx, parent, origin, first, second } = await fixture()
    const selected = await realpath(second)
    const started = await ctx.subagents.startActivation({
      delivery: 'caller',
      provider: 'spawn', label: 'directory child',
      parent, cwd: form === 'absolute' ? second : 'second', prompt: [{ type: 'text', text: 'child' }],
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    await ctx.workingDirectory.set(parent, first)
    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], {
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    using observed = await ctx.sessionQuery.observeSession(started.childId)
    expect(observed.header.cwd).toBe(origin)
    const last = observed.events.findLast(event => event.type === 'workspace-root/change')
    expect(last?.data).toMatchObject({ cwd: selected })
  })

  it.each(['workspace-write', 'read-only', 'danger-full-access'] as const)(
    'binds the child directory and retains the %s mode before publication and after cold resume',
    async (mode) => {
      const { ctx, parent, origin, first, second, adapter } = await fixture()
      await ctx.plugin(SandboxPolicy, { mode })
      const base = await ctx.workingDirectory.set(parent, first)
      const project = join(first, 'project')
      await mkdir(project)
      const path = mode === 'danger-full-access' ? second : 'project'
      const selected = await realpath(mode === 'danger-full-access' ? second : project)
      const observeChild = vi.fn()
      ctx.on('agent/created', ({ agent }) => {
        if (agent.session.header.parentSession !== parent.id) return
        const { session } = agent
        observeChild(session.header.cwd, ctx.workingDirectory.get(session), ctx.sandboxPolicy.resolve({ session }))
      })
      const signal = new AbortController().signal
      const started = await ctx.subagents.startActivation({
        delivery: 'caller', provider: 'spawn', label: 'directory child',
        parent, modelCwd: path, prompt: [{ type: 'text', text: 'child' }], signal,
      })
      await started.result
      expect(observeChild).toHaveBeenCalledExactlyOnceWith(selected, selected, {
        mode, workspaceRoot: selected, pinnedWorkspaceRoot: selected, sessionId: started.childId,
      })
      expect(parent.session.header.cwd).toBe(origin)
      expect(ctx.workingDirectory.get(parent.session)).toBe(base)
      expect(JSON.stringify(adapter.requests[0]?.messages)).toContain(JSON.stringify(selected).slice(1, -1))
      await ctx.workingDirectory.set(parent, second)
      await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], { signal })
      await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
      expect(observeChild).toHaveBeenCalledTimes(2)
      expect(observeChild).toHaveBeenLastCalledWith(selected, selected, {
        mode, workspaceRoot: selected, pinnedWorkspaceRoot: selected, sessionId: started.childId,
      })
    },
  )

  it('restores a read-only role and its bound directory together after a fresh start', async () => {
    const { ctx, parent, first, adapter } = await fixture()
    await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
    const selected = await realpath(first)
    const observed = vi.fn()
    ctx.on('agent/created', ({ agent }) => {
      if (agent.session.header.parentSession !== parent.id) return
      const { session } = agent
      const policy = ctx.sandboxPolicy.resolve({ session })
      observed(policy.mode, policy.pinnedWorkspaceRoot, ctx.workingDirectory.get(session))
    })
    const signal = new AbortController().signal
    const role = { instructions: 'Inspect the directory without editing.', permission: 'read-only' } as const
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'inspect', parent, modelCwd: first,
      role, prompt: [{ type: 'text', text: 'work' }], signal,
    })
    expect((await started.result).stopReason).toBe('completed')
    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], { signal })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    expect(observed.mock.calls).toEqual([['read-only', selected, selected], ['read-only', selected, selected]])
    const calls = adapter.requests.filter(request => request.sessionId === started.childId)
    expect(calls).toHaveLength(2)
    for (const request of calls) expect(JSON.stringify(request.messages)).toContain(role.instructions)
  })

  it('rejects directories outside a restricted active workspace and does not start a child', async () => {
    const { ctx, parent, first, second, adapter } = await fixture()
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    await ctx.workingDirectory.set(parent, first)
    await symlink(second, join(first, 'alias'), 'junction')
    await writeFile(join(first, 'plain'), 'not a directory')
    const signal = new AbortController().signal
    const spec = { delivery: 'caller', provider: 'spawn', label: 'child', parent, signal } as const
    const invalid = ['', '\0', 'missing', 'plain']
    for (const modelCwd of invalid) {
      await expect(ctx.subagents.startActivation({ ...spec, prompt: [], modelCwd })).rejects.toMatchObject({
        name: 'SubagentError', code: 'INVALID_CWD',
      })
    }
    for (const modelCwd of [second, '../second', 'alias', ...process.platform === 'win32' ? [] : ['alias/..']]) {
      await expect(ctx.subagents.startActivation({ ...spec, prompt: [], modelCwd })).rejects.toMatchObject({
        name: 'SubagentError', code: 'CWD_OUTSIDE_WORKSPACE',
      })
    }
    await expect(ctx.subagents.startActivation({ ...spec, prompt: [], modelCwd: '.', provider: 'fork' })).rejects.toMatchObject({
      name: 'SubagentError', code: 'UNSUPPORTED_CAPABILITY',
    })
    await expect(ctx.subagents.startActivation({ ...spec, prompt: [], modelCwd: '.', cwd: first })).rejects.toMatchObject({
      name: 'SubagentError', code: 'INVALID_CWD',
    })
    setSandboxMode(parent.session, 'danger-full-access')
    ctx.provide('permissionPresets', { current: () => 'auto' } as never)
    await expect(ctx.subagents.startActivation({ ...spec, prompt: [], modelCwd: second })).rejects.toMatchObject({
      name: 'SubagentError', code: 'CWD_OUTSIDE_WORKSPACE',
    })
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
    expect(parent.session.snapshotEvents().filter(event => event.type === 'subagent/catalog')).toEqual([])
    expect(adapter.requests).toEqual([])
  })

  it('does not validate a model-selected host directory against a same-named local path', async () => {
    const { ctx, parent, first, adapter } = await fixture()
    const cwd = await ctx.workingDirectory.set(parent, first)
    parent.session.append('workspace-root/change', { cwd, host: { id: 'build', cwd } })
    const spec = { delivery: 'caller', provider: 'spawn', label: 'child', parent, signal: new AbortController().signal } as const
    await expect(ctx.subagents.startActivation({ ...spec, prompt: [], modelCwd: '.' }))
      .rejects.toMatchObject({ name: 'SubagentError', code: 'INVALID_CWD' })
    expect(adapter.requests).toEqual([])
    const ordinary = await ctx.subagents.startActivation({ ...spec, prompt: [{ type: 'text', text: 'work' }] })
    expect((await ordinary.result).stopReason).toBe('completed')
    expect(ctx.workingDirectory.host(parent.session)).toEqual({ id: 'build', cwd })
  })

  it('does not resume a bound child on another execution host', async () => {
    const { ctx, parent, first, adapter } = await fixture()
    const signal = new AbortController().signal
    ctx.on('agent/turn-stopping', ({ agent }) => {
      if (agent.session.header.parentSession !== parent.id) return
      const cwd = ctx.workingDirectory.get(agent.session)
      agent.session.append('workspace-root/change', { cwd, host: { id: 'build', cwd } })
    })
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'child', parent, modelCwd: first,
      prompt: [{ type: 'text', text: 'work' }], signal,
    })
    expect((await started.result).stopReason).toBe('completed')
    await expect(ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], { signal }))
      .rejects.toMatchObject({ name: 'SubagentError', code: 'INVALID_CWD' })
    expect(ctx.agents.get(started.childId)).toBeUndefined()
    expect(adapter.requests).toHaveLength(1)
  })

  it('refuses to cold-resume a child after its bound directory is replaced by a symlink', async () => {
    const { ctx, parent, first, second, adapter } = await fixture()
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    await ctx.workingDirectory.set(parent, first)
    const project = join(first, 'project')
    await mkdir(project)
    const signal = new AbortController().signal
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'directory child',
      parent, modelCwd: project, prompt: [{ type: 'text', text: 'child' }], signal,
    })
    expect((await started.result).stopReason).toBe('completed')
    await rm(project, { recursive: true })
    await symlink(second, project, 'junction')

    await expect(ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], { signal }))
      .rejects.toMatchObject({ name: 'SubagentError', code: 'INVALID_CWD' })
    expect(ctx.agents.get(started.childId)).toBeUndefined()
    expect(adapter.requests).toHaveLength(1)
  })

  it.each(['spawn', 'fork'])('inherits a bound write root in a nested %s without cwd', async (provider) => {
    const { ctx, parent, first, second } = await fixture()
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    const root = await realpath(first)
    const moved = await realpath(second)
    const signal = new AbortController().signal
    const options = { provider: 'spawn', delivery: 'caller', label: 'directory child', signal } as const
    const observed = vi.fn()
    const childStep = Promise.withResolvers<undefined>()
    onTestFinished(() => { childStep.resolve(undefined) })
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      if (agent.session.header.parentSession === parent.id) await childStep.promise
      return next()
    })
    ctx.on('agent/created', async ({ agent }) => {
      if (agent.session.header.parentSession !== parent.id) return
      await ctx.workingDirectory.set(agent, moved)
    })
    const childRun = await ctx.subagents.startActivation({
      ...options, parent, modelCwd: first, prompt: [{ type: 'text', text: 'child' }],
    })
    const child = ctx.agents.get(childRun.childId)
    if (child === undefined) throw new Error('child is not resident')
    ctx.on('agent/created', ({ agent }) => {
      if (agent.session.header.parentSession !== child.id) return
      observed(ctx.workingDirectory.get(agent.session), ctx.sandboxPolicy.resolve({ session: agent.session }))
    })
    const nested = await ctx.subagents.startActivation({
      ...options, parent: child, provider, prompt: [{ type: 'text', text: 'nested' }],
    })
    expect((await nested.result).stopReason).toBe('completed')
    childStep.resolve(undefined)
    expect((await childRun.result).stopReason).toBe('completed')
    expect(observed).toHaveBeenCalledExactlyOnceWith(moved, {
      mode: 'workspace-write', workspaceRoot: root, pinnedWorkspaceRoot: root, sessionId: nested.childId,
    })
  })

  it('rejects a nested cwd after the parent’s pinned root becomes a symlink', async () => {
    const { ctx, parent, first, second } = await fixture()
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    const signal = new AbortController().signal
    const opts = { delivery: 'caller', provider: 'spawn', label: 'directory child', signal } as const
    const step = Promise.withResolvers<undefined>()
    onTestFinished(() => { step.resolve(undefined) })
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      if (agent.session.header.parentSession === parent.id) await step.promise
      return next()
    })
    const running = await ctx.subagents.startActivation({
      ...opts, parent, modelCwd: first, prompt: [{ type: 'text', text: 'child' }],
    })
    const child = ctx.agents.get(running.childId)
    if (child === undefined) throw new Error('child is not resident')
    await rm(first, { recursive: true })
    await symlink(second, first, 'junction')
    try {
      await expect(ctx.subagents.startActivation({ ...opts, parent: child, modelCwd: '.', prompt: [] }))
        .rejects.toMatchObject({ name: 'SubagentError', code: 'INVALID_CWD' })
    } finally {
      step.resolve(undefined)
      await running.dispose()
    }
  })

  it('does not transfer a workspace-write grant added by the directory access chain', async () => {
    const { ctx, parent, first, second, adapter } = await fixture()
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
    ctx.on('working-directory/access', async ({ agent }, next) => {
      const directory = await next()
      if (agent.session.header.parentSession === parent.id) {
        agent.ctx.effect(() => ctx.sandboxPolicy.registerWritableRoot(agent.session, second))
      }
      return directory
    }, { prepend: true })
    const signal = new AbortController().signal

    const childPolicies = vi.fn()
    ctx.on('agent/created', ({ agent }) => {
      if (agent.session.header.parentSession === parent.id) childPolicies(ctx.sandboxPolicy.resolve({ session: agent.session }))
    })
    const started = await ctx.subagents.startActivation({
      delivery: 'caller', provider: 'spawn', label: 'directory child',
      parent, modelCwd: first, prompt: [{ type: 'text', text: 'child' }], signal,
    })
    expect((await started.result).stopReason).toBe('completed')
    expect(childPolicies).toHaveBeenCalledExactlyOnceWith(expect.not.objectContaining({ additionalWritableRoots: [second] }))
    expect(adapter.requests).toHaveLength(1)
  })

  it('rolls back a local child whose setup realm has no directory service', async () => {
    const { ctx, parent, second, adapter } = await fixture()
    const beforeSessions = ctx.sessions.list().length
    const childId = brandString<SessionId>('missing-directory-service')
    const create = ctx.agents.create.bind(ctx.agents)
    const creation = vi.spyOn(ctx.agents, 'create').mockImplementation(options => create({
      ...options,
      setup: (childCtx, child) => options?.setup?.(childCtx.isolate('workingDirectory'), child),
    }))
    try {
      await expect(ctx.subagents.startActivation({
        delivery: 'caller',
        provider: 'spawn', label: 'unavailable directory service', childId,
        parent, cwd: second, prompt: [{ type: 'text', text: 'child' }],
        signal: new AbortController().signal,
      })).rejects.toMatchObject({
        name: 'SubagentError',
        code: 'WORKING_DIRECTORY_UNAVAILABLE',
        message: expect.stringMatching(/subagents require the working-directory service/) as string,
      })

      expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
      expect(parent.session.snapshotEvents().filter(event => event.type === 'subagent/catalog')).toEqual([])
      expect(ctx.sessions.list()).toHaveLength(beforeSessions)
      expect(adapter.requests).toEqual([])
    } finally {
      creation.mockRestore()
    }
  })
})
