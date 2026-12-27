/** Independent spawn presets and compatibility of persisted child compositions. */
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { HarnessError } from '@deepseek-ai/dsh-error'
import LlmRuntime, { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { executeToolBatch, NativeToolRegistry, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { managerState, subagentManager } from './manager-internals.ts'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime, { SUBAGENT_DESCRIPTOR_VERSION } from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { loadStoredSession } from './persistence-helpers.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/activation-presets')
const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  try {
    for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  } finally {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

/** Real preset mounts, Agent lifecycle, and persistence with a scripted model. */
async function setup(
  script: ConstructorParameters<typeof MockAdapter>[0] = [textResponse('done'), textResponse('continued'), textResponse('done again')],
  systemPrompt: { personaPrefix?: string; personaSuffix?: string } = {},
  mode: 'native' | 'ptc' | 'no-root' = 'native',
) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-continuation-presets-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(fixtures).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  if (mode === 'ptc') {
    ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'function-body' } as never)
  }
  if (mode === 'no-root') {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, systemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
  } else {
    await mountAgentLoopTestDependencies(ctx, { systemPrompt, tools: { mode } })
  }
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(TestSessionQuery)
  const presets = await ctx.plugin(AgentPresets, { default: 'coding' })
  const unregister = new Map<string, () => Promise<void>>()
  for (const [id, tool] of [['coding', 'preset_only'], ['reviewing', 'reviewing_only']] as const) {
    unregister.set(id, await ctx.agentPresets.register({
      id,
      plugins: [{ name: pathToFileURL(join(fixtures, 'plugins/preset-tool.js')).href, config: { tool } }],
    }))
  }
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  const spawn = await ctx.plugin(SubagentSpawn, { providerName: 'separate' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>('parent'),
    meta: { agentPreset: 'coding' },
    agentOptions: { provider: 'mock', model: 'mock' },
    setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'coding') },
  })
  return { ctx, parent: handle.agent, adapter, spawn, presets, unregister }
}

/** Settlement messages must not consume responses scripted for the child. */
function parkParent(ctx: Context, parent: Agent): void {
  ctx.on('agent/pre-step', async ({ agent }, next) => agent === parent ? { kind: 'reject' } : next())
}

function startSpec(parent: Agent, agentPreset?: string, provider = 'separate') {
  return {
    provider,
    label: 'preset work',
    delivery: 'parent' as const,
    parent,
    prompt: [{ type: 'text' as const, text: 'work' }],
    ...(agentPreset === undefined ? {} : { agentPreset }),
    signal: new AbortController().signal,
  }
}

async function settled(ctx: Context, childId: SessionId) {
  await managerState(ctx).resident.get(childId)?.result.promise
  return loadStoredSession(ctx.sessionPersistence, childId)
}

function continueChild(ctx: Context, childId: SessionId) {
  return subagentManager(ctx).deliverPrompt(childId, [{ type: 'text', text: 'continue' }], {
    delivery: 'queue', source: { kind: 'user' }, signal: new AbortController().signal,
  })
}

describe('local child roles', () => {
  const role = { instructions: 'Review existing work for {{literal}}.', permission: 'read-only' as const }

  it.each(['native', 'ptc'] as const)('keeps the %s parent unchanged and restores the literal role and read-only tools', async (mode) => {
    const { ctx, parent, adapter, spawn } = await setup([
      toolCallResponse('initial-write', 'preset_only', {}),
      toolCallResponse('initial-read', 'read', {}),
      textResponse('done'),
      toolCallResponse('resumed-program', 'run_code', {}),
      toolCallResponse('resumed-message', 'send_message', {}),
      textResponse('continued'),
    ], { personaPrefix: 'Deployment persona.', personaSuffix: 'Keep project policy.' }, mode)
    parkParent(ctx, parent)
    const read = vi.fn(() => Promise.resolve('read marker'))
    const send = vi.fn(() => Promise.resolve('should not run'))
    const definition = (name: string, execute: () => Promise<string>, readOnly?: true) => defineTool({
      name, description: name, parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute, ...readOnly === true ? { readOnly } : {},
      guidance: { order: 'TOOL_READ', text: `Guidance for ${name}.` },
    })
    const sender = definition('send_message', send)
    ctx.tools.register(definition('read', read, true))
    ctx.tools.register(sender)
    expect(ctx.tools.admitsRegistration(sender, parent)).toBe(true)
    const expectedParentTools = mode === 'native' ? ['read', 'send_message', 'preset_only'] : ['run_code']
    expect(ctx.tools.getAll(parent).map(tool => tool.name)).toEqual(expectedParentTools)

    const mutable = { ...role }
    const starting = ctx.subagents.startActivation({ ...startSpec(parent), role: mutable })
    mutable.instructions = 'Changed after start.'
    const started = await starting
    const child = ctx.agents.get(started.childId)!
    expect(ctx.tools.admitsRegistration(sender, child)).toBe(false)
    expect((await started.result).stopReason).toBe('completed')
    expect(ctx.agents.get(started.childId)).toBeUndefined()
    await spawn.dispose()
    await continueChild(ctx, started.childId)
    const stored = await settled(ctx, started.childId)

    expect(stored.events.filter(event => event.type === 'subagent/descriptor')).toMatchObject([
      { data: { version: 4, mode: 'continuable', provider: 'separate', role } },
    ])
    const requests = adapter.requests.filter(request => request.sessionId === started.childId)
    expect(requests).toHaveLength(6)
    for (const request of requests) {
      expect(request.tools?.map(tool => tool.name)).toEqual(['read'])
      expect(request.tools?.[0]).not.toHaveProperty('readOnly')
      const systems = JSON.stringify(request.messages.filter(message => message.role === 'system'))
      expect(systems).toContain(role.instructions)
      expect(systems).toContain('Deployment persona.')
      expect(systems).toContain('Keep project policy.')
      expect(systems).toContain('Guidance for read.')
      expect(systems).not.toContain('Guidance for send_message.')
      expect(systems).not.toContain('Changed after start.')
      expect(systems).not.toContain('is the only tool you can call directly')
    }
    const toolResults = stored.events.flatMap(event => event.type === 'tool/result' ? [event.data.message] : [])
    expect(toolResults.map(result => result.isError)).toEqual([true, false, true, true])
    expect(read).toHaveBeenCalledOnce()
    expect(send).not.toHaveBeenCalled()
    expect(ctx.tools.getAll(parent).map(tool => tool.name)).toEqual(expectedParentTools)
  })

  it('executes inherited preset tools for an inherit role', async () => {
    const { ctx, parent, adapter } = await setup([toolCallResponse('preset-call', 'preset_only', {}), textResponse('done')])
    parkParent(ctx, parent)
    const started = await ctx.subagents.startActivation({ ...startSpec(parent), role: { ...role, permission: 'inherit' } })
    const stored = await settled(ctx, started.childId)
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toEqual(['preset_only'])
    expect(JSON.stringify(adapter.requests[0]?.messages.filter(message => message.role === 'system'))).toContain(role.instructions)
    expect(stored.events.flatMap(event => event.type === 'tool/result' ? [event.data.message.content] : []))
      .toEqual([[{ type: 'text', text: 'preset_only' }]])
  })

  it('starts a read-only role without a deployment root but does not supply one for inherit roles', async () => {
    const { ctx, parent, adapter } = await setup(undefined, {}, 'no-root')
    parkParent(ctx, parent)
    await expect(ctx.subagents.startActivation({ ...startSpec(parent), role: { ...role, permission: 'inherit' } }))
      .rejects.toMatchObject({ code: 'TOOL_REGISTRY_UNAVAILABLE' })
    expect(ctx.agents.list()).toEqual([parent])
    expect(adapter.requests).toEqual([])

    const started = await ctx.subagents.startActivation({ ...startSpec(parent), role })
    expect((await started.result).stopReason).toBe('completed')
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]?.tools ?? []).toEqual([])
    expect(() => ctx.tools.getAll(parent)).toThrow(expect.objectContaining({ code: 'TOOL_REGISTRY_UNAVAILABLE' }))
  })

  it('preserves an absent explicit effort when changing a role child’s live and cold speed', async () => {
    const { ctx, parent, adapter } = await setup(['hang', textResponse('continued')])
    parkParent(ctx, parent)
    const resolve = adapter.resolveModel.bind(adapter)
    vi.spyOn(adapter, 'resolveModel').mockImplementation(async (provider, model) => ({
      ...await resolve(provider, model), speeds: ['standard', 'fast'],
    }))
    const signal = new AbortController().signal
    const started = await ctx.subagents.startActivation({ ...startSpec(parent), role })
    const route = { provider: 'mock', model: 'mock' }
    const fast = { ...route, speed: 'fast' as const }
    const standard = { ...route, speed: 'standard' as const }
    expect(ctx.agents.get(started.childId)).toBeDefined()
    await expect(ctx.subagents.selectModel(started.childId, fast, { kind: 'user' }, signal)).resolves.toEqual(fast)
    await started.dispose()
    expect(ctx.agents.get(started.childId)).toBeUndefined()

    const requestsBeforeSelection = adapter.requests.length
    await expect(ctx.subagents.selectModel(started.childId, standard, { kind: 'user' }, signal)).resolves.toEqual(standard)
    expect(ctx.agents.get(started.childId)).toBeUndefined()
    expect(adapter.requests).toHaveLength(requestsBeforeSelection)

    const stored = await settled(ctx, started.childId)
    expect(stored.events.flatMap(event => event.type === 'model/selection' ? [event.data] : []))
      .toEqual([route, fast, standard])
    expect(parent.model.current()).toEqual(route)
  })

  it.each(['UNKNOWN_MODEL', 'UNSUPPORTED_REASONING_EFFORT'] as const)(
    'falls back from role binding failure %s to the parent selection without changing free delegation',
    async (code) => {
      const { ctx, parent, adapter } = await setup()
      parkParent(ctx, parent)
      const parentEffort = brandString<ReasoningEffortId>('high')
      const unavailableEffort = brandString<ReasoningEffortId>('retired-effort')
      parent.session.append('model/selection', { provider: 'mock', model: 'mock', reasoningEffort: parentEffort })
      const resolve = adapter.resolveModel.bind(adapter)
      vi.spyOn(adapter, 'resolveModel').mockImplementation(async (provider, model) => {
        if (model === 'retired-model') throw new LlmError('The role model was retired.', 'UNKNOWN_MODEL')
        return { ...await resolve(provider, model), reasoning: { efforts: [{ id: parentEffort, name: 'High' }] } }
      })
      const spec = {
        ...startSpec(parent), agentOptions: {
          provider: 'mock', model: code === 'UNKNOWN_MODEL' ? 'retired-model' : 'mock',
          reasoningEffort: unavailableEffort, maxTokens: 128,
        },
      }
      await expect(ctx.subagents.startActivation(spec)).rejects.toMatchObject({ code })
      expect(adapter.requests).toEqual([])

      const started = await ctx.subagents.startActivation({ ...spec, role })
      expect((await started.result).stopReason).toBe('completed')
      const stored = await settled(ctx, started.childId)
      expect(stored.events.filter(event => event.type === 'model/selection')).toMatchObject([
        { data: { provider: 'mock', model: 'mock', reasoningEffort: parentEffort } },
      ])
      expect(adapter.requests).toMatchObject([{ provider: 'mock', model: 'mock', reasoningEffort: parentEffort, maxTokens: 128 }])
    },
  )

  it('refuses roles for fork and for providers advertising roles without a fresh local child', async () => {
    const { ctx, parent, adapter } = await setup()
    const { capabilities } = ctx.subagents.getProvider('separate')!
    const externalStart = vi.fn(() => Promise.reject(new Error('An external provider cannot apply a local role')))
    ctx.subagents.registerProvider({ name: 'external-role', capabilities, inheritsParentContext: false, start: externalStart })
    ctx.subagents.registerProvider({ name: 'inherited-role', capabilities, inheritsParentContext: true, continuable: true })
    const message: unknown = expect.stringContaining('fresh local child')
    for (const provider of ['fork', 'external-role', 'inherited-role']) {
      await expect(ctx.subagents.startActivation({ ...startSpec(parent, undefined, provider), role }))
        .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message })
    }
    expect(externalStart).not.toHaveBeenCalled()
    expect(ctx.agents.list()).toEqual([parent])
    expect(adapter.requests).toEqual([])
  })

  it('refuses a complete prompt instead of streaming without the role', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    ctx.systemPrompt.section({ name: 'exclusive', order: 0, text: 'Replacement', complete: true })
    await expect(ctx.subagents.startActivation({ ...startSpec(parent), role }))
      .rejects.toMatchObject({ code: 'ROLE_PROMPT_UNAVAILABLE' })
    expect(ctx.agents.list()).toEqual([parent])
    expect(adapter.requests).toEqual([])
  })

  it('keeps inherited tool exclusions for read-only roles in declarations and alternate pipelines', async () => {
    const { ctx, parent, adapter } = await setup(['hang'], {}, 'no-root')
    const execute = vi.fn(() => Promise.resolve('must not execute'))
    const excluded = defineTool({
      name: 'excluded', description: 'Excluded read', parameters: {}, readOnly: true,
      guidance: { order: 'TOOL_READ', text: 'Guidance for excluded read.' },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute,
    })
    ctx.tools.register(excluded)
    const root = new NativeToolRegistry()
    ctx.tools.setRoot({
      admitsRegistration: tool => tool.name !== 'excluded',
      include: source => root.include(source),
      register: tool => root.register(tool),
      get: (name, scope) => name === 'excluded' ? undefined : root.get(name, scope),
      getAll: scope => root.getAll(scope).filter(tool => tool.name !== 'excluded'),
    })
    const started = await ctx.subagents.startActivation({ ...startSpec(parent), role })
    const child = ctx.agents.get(started.childId)!
    expect(ctx.tools.admitsRegistration(excluded, child)).toBe(false)
    expect(ctx.tools.getAll(child)).toEqual([])
    const call = { type: 'tool-call' as const, id: brandString<ToolCallId>('excluded'), name: 'excluded', arguments: '{}' }
    const input = { calls: [call], agent: child, signal: new AbortController().signal }
    const direct = await ctx.tools.execute(input)
    const alternate = await executeToolBatch(input, new ToolExecutionPipeline(ctx, { get: () => excluded }))
    for (const batch of [direct, alternate]) {
      expect(batch.results[0]?.result.error?.info).toEqual({ name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' })
    }
    expect(execute).not.toHaveBeenCalled()
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('Guidance for excluded read.')
    await started.dispose()
  })

  it('rejects a live unaudited replacement until its scoped registration is removed', async () => {
    const { ctx, parent } = await setup(['hang'])
    const execute = vi.fn(() => Promise.resolve('must not execute'))
    const read = vi.fn(() => Promise.resolve('audited read'))
    const unmarkedRead = defineTool({
      name: 'read', description: 'Unmarked read', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute,
    })
    const started = await ctx.subagents.startActivation({ ...startSpec(parent), role })
    const child = ctx.agents.get(started.childId)!
    expect(ctx.tools.getAll(child)).toEqual([])
    const unregisterRead = ctx.tools.register({ ...unmarkedRead, readOnly: true, execute: read })
    const unregisterReplacement = child.ctx.tools.register(unmarkedRead)
    expect(ctx.tools.get('read', parent)?.readOnly).toBe(true)
    expect(ctx.tools.get('read', child)).toBeUndefined()
    const call = { type: 'tool-call' as const, id: brandString<ToolCallId>('read'), name: 'read', arguments: '{}' }
    const input = { calls: [call], agent: child, signal: new AbortController().signal }
    const ordinary = await ctx.tools.execute(input)
    expect(ordinary.results[0]?.result.isError).toBe(true)
    const alternate = await executeToolBatch(input, new ToolExecutionPipeline(ctx, { get: () => unmarkedRead }))
    const text: unknown = expect.stringContaining('read-only subagent')
    expect(alternate.results[0]?.result.content).toMatchObject([{ text }])
    expect(alternate.results[0]?.result.error?.info).toEqual({ name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' })
    expect(execute).not.toHaveBeenCalled()

    unregisterReplacement()
    const admitted = await ctx.tools.execute(input)
    expect(admitted.results[0]?.result.content).toEqual([{ type: 'text', text: 'audited read' }])
    expect(read).toHaveBeenCalledOnce()
    unregisterRead()
    expect(ctx.tools.getAll(child)).toEqual([])
    await started.dispose()
  })

  it('releases the child and preserves the inherited registry when selecting the role root fails', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const published: SessionId[] = []
    ctx.on('agent/created', ({ agent }) => { published.push(agent.id) })
    const failure = new Error('Tool composition observer refused the read-only root')
    let rejected = false
    const stopRejecting = ctx.on('tools/change', () => {
      if (rejected) return
      rejected = true
      throw failure
    })
    const rejectedStart = await ctx.subagents.startActivation({ ...startSpec(parent), role }).catch((error: unknown) => error)
    expect(rejectedStart).toBeInstanceOf(AggregateError)
    expect((rejectedStart as AggregateError).errors).toContain(failure)
    stopRejecting()
    expect(ctx.agents.list()).toEqual([parent])
    expect(ctx.subagents.capacityOf(parent).running).toBe(0)
    expect(ctx.tools.getAll(parent).map(tool => tool.name)).toEqual(['preset_only'])
    expect(published).toEqual([])
    expect(adapter.requests).toEqual([])

    const retry = await ctx.subagents.startActivation({ ...startSpec(parent), role })
    expect((await retry.result).stopReason).toBe('completed')
    expect(published).toEqual([retry.childId])
    expect(adapter.requests[0]?.tools ?? []).toEqual([])
  })

  it('refuses cold delivery when assembly removes the role, then restores the untouched child', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startActivation({ ...startSpec(parent), role })
    const before = await settled(ctx, started.childId)
    const published: SessionId[] = []
    ctx.on('agent/created', ({ agent }) => { published.push(agent.id) })
    const stopRemoving = ctx.on('system-prompt/assemble', async (_prompt, { session }, next) => {
      const assembled = await next()
      if (session?.id !== started.childId) return assembled
      return { ...assembled, sections: assembled.sections.filter(section => section.name !== 'subagent:role') }
    })

    const message: unknown = expect.stringContaining('removed the subagent role instructions')
    await expect(continueChild(ctx, started.childId)).rejects.toMatchObject({ code: 'ROLE_PROMPT_UNAVAILABLE', message })
    stopRemoving()
    expect(published).toEqual([])
    expect(ctx.agents.get(started.childId)).toBeUndefined()
    expect(ctx.subagents.capacityOf(parent).running).toBe(0)
    expect(adapter.requests).toHaveLength(1)
    const failed = await settled(ctx, started.childId)
    const executionEvents = (stored: typeof before) => stored.events.filter(event =>
      event.type === 'agent/inbox/spliced' || event.type === 'user/message' || event.type === 'turn/start')
    expect(executionEvents(failed)).toEqual(executionEvents(before))

    await continueChild(ctx, started.childId)
    await settled(ctx, started.childId)
    expect(published).toEqual([started.childId])
    expect(adapter.requests).toHaveLength(2)
    expect(JSON.stringify(adapter.requests[1]?.messages.filter(message => message.role === 'system'))).toContain(role.instructions)
  })
})

describe('child preset start validation', () => {
  it('rejects an explicit same-as-parent preset before starting a fork', async () => {
    const { ctx, parent, adapter } = await setup()
    const beforeSessions = ctx.sessions.list().length
    const beforeEvents = parent.session.snapshotEvents()
    const published: string[] = []
    ctx.on('session/created', () => void published.push('session/created'))
    ctx.on('agent/created', () => void published.push('agent/created'))
    ctx.on('subagent/start', () => void published.push('subagent/start'))
    const spec = startSpec(parent, 'coding', 'fork')

    const starting = ctx.subagents.startActivation(spec)

    await expect(starting).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'subagent provider "fork" does not support independent agent preset selection',
    })
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
    expect(ctx.sessions.list()).toHaveLength(beforeSessions)
    expect(parent.session.snapshotEvents()).toEqual(beforeEvents)
    expect(published).toEqual([])
    expect(adapter.requests).toEqual([])
  })

  it('propagates a registry join failure unchanged', async () => {
    const { ctx, parent, adapter } = await setup()
    const failure = new Error('Child already joined a preset')
    vi.spyOn(ctx.agentPresets, 'composeFrom').mockImplementation(() => { throw failure })

    await expect(ctx.subagents.startActivation(startSpec(parent))).rejects.toBe(failure)
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
    expect(adapter.requests).toEqual([])
  })

  it('rejects an unknown independent preset with the registry RemoteError as a HarnessError', async () => {
    const { ctx, parent, adapter } = await setup()
    const failure: unknown = await ctx.subagents.startActivation(startSpec(parent, 'absent')).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(HarnessError)
    expect(failure).toMatchObject({ name: 'RemoteError', code: 'agent-preset/not-found', message: 'Unknown agent preset: absent' })
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
    expect(adapter.requests).toEqual([])
  })

  it('rolls back an independent spawn when the preset service has unloaded', async () => {
    const { ctx, parent, adapter, presets } = await setup()
    await presets.dispose()
    expect(ctx.get('agentPresets')).toBeUndefined()
    const beforeSessions = ctx.sessions.list().length
    const beforeEvents = parent.session.snapshotEvents()
    const published: string[] = []
    ctx.on('session/created', () => void published.push('session/created'))
    ctx.on('session/disposed', () => void published.push('session/disposed'))
    ctx.on('agent/created', () => void published.push('agent/created'))
    ctx.on('subagent/start', () => void published.push('subagent/start'))
    const spec = startSpec(parent, 'reviewing')

    await expect(ctx.subagents.startActivation(spec)).rejects.toMatchObject({
      code: 'PRESET_UNAVAILABLE',
      message: 'selecting a child agent preset requires the agent-presets service',
    })
    expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
    expect(ctx.sessions.list()).toHaveLength(beforeSessions)
    expect(parent.session.snapshotEvents()).toEqual(beforeEvents)
    expect(published).toEqual(['session/created', 'session/disposed'])
    expect(adapter.requests).toEqual([])
  })
})

describe('continuable child presets', () => {
  it('records an independent selection before its descriptor and sends only the selected preset tools', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startActivation(startSpec(parent, 'reviewing'))
    const stored = await settled(ctx, started.childId)

    expect(stored.meta.agentPreset).toBe('reviewing')
    const own = stored.events.slice(stored.inheritedEventCount)
    const selected = own.findIndex(event => event.type === 'agent-preset/selected')
    const descriptor = own.findIndex(event => event.type === 'subagent/descriptor')
    expect(selected).toBeGreaterThanOrEqual(0)
    expect(selected).toBeLessThan(descriptor)
    expect(descriptor).toBeLessThan(own.findIndex(event => event.type === 'turn/start'))
    expect(own[descriptor]?.data).toEqual({
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'continuable',
      provider: 'separate',
      label: 'preset work',
    })
    expect(adapter.requests[0]?.tools?.map(tool => tool.name)).toEqual(['reviewing_only'])
    expect(ctx.tools.getAll(parent).map(tool => tool.name)).toEqual(['preset_only'])
  })

  it('restores an explicit same-as-parent selection after the parent switches and the provider unloads', async () => {
    const { ctx, parent, adapter, spawn } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startActivation(startSpec(parent, 'coding'))
    await settled(ctx, started.childId)
    await ctx.agentPresets.recompose(parent.ctx, 'reviewing')
    await spawn.dispose()
    expect(ctx.subagents.getProvider('separate')).toBeUndefined()

    await continueChild(ctx, started.childId)
    const stored = await settled(ctx, started.childId)
    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['preset_only'], ['preset_only']])
    expect(stored.events.filter(event => event.type === 'agent-preset/selected')).toHaveLength(1)
    expect(stored.events.filter(event => event.type === 'subagent/descriptor')).toHaveLength(1)
    expect(ctx.tools.getAll(parent).map(tool => tool.name)).toEqual(['reviewing_only'])
  })

  it('restores a nested target with its own preset while its creator remains offline', async () => {
    const { ctx, parent, adapter } = await setup(['hang', textResponse('leaf'), textResponse('continued')])
    parkParent(ctx, parent)
    const creator = await ctx.subagents.startActivation(startSpec(parent, 'reviewing'))
    const branch = ctx.agents.get(creator.childId)!
    const leaf = await ctx.subagents.startActivation(startSpec(branch))
    await settled(ctx, leaf.childId)
    await creator.dispose()
    const restored: SessionId[] = []
    ctx.on('agent/created', ({ agent }) => { restored.push(agent.id) })

    await ctx.subagents.sendMessage(parent, leaf.childId, [{ type: 'text', text: 'continue' }], {
      signal: new AbortController().signal,
    })
    await settled(ctx, leaf.childId)

    expect(restored).toEqual([leaf.childId])
    expect(adapter.requests.filter(request => request.sessionId === leaf.childId)
      .map(request => request.tools?.map(tool => tool.name))).toEqual([['reviewing_only'], ['reviewing_only']])
    expect(ctx.tools.getAll(parent).map(tool => tool.name)).toEqual(['preset_only'])
    expect(ctx.agents.get(creator.childId)).toBeUndefined()
  })

  it('restores the latest projected selection when it differs from the creation header', async () => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    const stopSelecting = ctx.on('agent/created', async ({ agent, source }) => {
      if (source === 'startup' && agent.session.header.parentSession === parent.id) {
        await ctx.agentPresets.select(agent, 'reviewing')
      }
    })
    const started = await ctx.subagents.startActivation(startSpec(parent, 'coding'))
    const created = await settled(ctx, started.childId)
    stopSelecting()
    expect(created.meta.agentPreset).toBe('coding')
    expect(created.events.flatMap(event => event.type === 'agent-preset/selected' ? [event.data.agentPreset] : []))
      .toEqual(['coding', 'reviewing'])

    await continueChild(ctx, started.childId)
    await settled(ctx, started.childId)
    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['reviewing_only'], ['reviewing_only']])
  })

  it.each([undefined, 'coding'])('restores historical children from their own header preset %s', async (agentPreset) => {
    const { ctx, parent, adapter } = await setup(undefined, { personaPrefix: 'Deployment persona.', personaSuffix: 'Keep project policy.' })
    parkParent(ctx, parent)
    const childId = brandString<SessionId>('historical-child')
    const historical = await ctx.agents.create({
      sessionId: childId,
      meta: {
        parentSession: parent.id,
        origin: 'subagent',
        delegationDepth: 1,
        ...(agentPreset === undefined ? {} : { agentPreset }),
      },
      setup: (childCtx, child) => {
        child.session.append('subagent/descriptor', {
          version: 3, mode: 'continuable', provider: 'separate', label: 'historical',
          agentProvider: 'mock', agentModel: 'mock', persona: 'Historical child persona.',
          toolFilter: { allow: [] },
        })
        ctx.agentPresets.composeFrom(childCtx, parent.ctx)
      },
    })
    parent.session.append('subagent/catalog', {
      version: 0, childId, childCreatedAt: historical.agent.session.header.createdAt,
      mode: 'continuable', label: 'historical',
    })
    await historical.dispose()
    await ctx.agentPresets.recompose(parent.ctx, 'reviewing')

    await continueChild(ctx, childId)
    const stored = await settled(ctx, childId)
    expect(stored.meta.agentPreset).toBe(agentPreset)
    expect(stored.events.some(event => event.type === 'agent-preset/selected')).toBe(false)
    expect((adapter.requests[0]?.tools ?? []).map(tool => tool.name)).toEqual([])
    const system = JSON.stringify(adapter.requests[0]?.messages.filter(message => message.role === 'system'))
    expect(system).toContain('Historical child persona.')
    expect(system).toContain('Keep project policy.')
    expect(system).toContain('You are an AI agent powered by DeepSeek Harness.')
    expect(system).not.toContain('Deployment persona.')
  })

  it.each([
    { preset: undefined, child: 'reviewing', tool: 'reviewing_only' },
    { preset: 'reviewing', child: 'coding', tool: 'preset_only' },
  ])('restores the $child preset selected by a fork before the first turn', async ({ preset, child, tool }) => {
    const { ctx, parent, adapter } = await setup()
    parkParent(ctx, parent)
    if (preset !== undefined) await ctx.agentPresets.select(parent, preset)
    const stopSelecting = ctx.on('agent/created', async ({ agent, source }) => {
      if (source === 'startup' && agent.session.header.parentSession === parent.id) {
        await ctx.agentPresets.select(agent, child)
      }
    })
    const started = await ctx.subagents.startActivation(startSpec(parent, undefined, 'fork'))
    const created = await settled(ctx, started.childId)
    stopSelecting()
    expect(created.meta.isSeeded).toBe(preset !== undefined)
    expect(created.inheritedEventCount).toBe(preset === undefined ? 0 : 1)
    const own = created.events.slice(created.inheritedEventCount)
    expect(own.findIndex(event => event.type === 'agent-preset/selected'))
      .toBeGreaterThan(own.findIndex(event => event.type === 'subagent/descriptor'))

    await continueChild(ctx, started.childId)
    await settled(ctx, started.childId)
    expect(adapter.requests.map(request => request.tools?.map(tool => tool.name)))
      .toEqual([[tool], [tool]])
  })

  it('locks the inherited preset on a first-step fork and restores it on resume', async () => {
    const { ctx, parent, adapter } = await setup(['hang', textResponse('done'), textResponse('continued')])
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'delegate' }], source: { kind: 'user' } }))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    const cut = (await parent.session.readEvents()).find(event => event.type === 'step/start')?.seq
    let selectionError: unknown
    const stopSelecting = ctx.on('agent/created', async ({ agent, source }) => {
      if (source === 'startup' && agent.session.header.parentSession === parent.id) {
        selectionError = await ctx.agentPresets.select(agent, 'reviewing').catch((error: unknown) => error)
      }
    })
    const started = await ctx.subagents.startActivation(startSpec(parent, undefined, 'fork'))
    const created = await settled(ctx, started.childId)
    stopSelecting()
    expect(selectionError).toMatchObject({ code: 'agent-preset/locked' })
    expect(created.meta.isSeeded).toBe(true)
    expect(created.inheritedEventCount).toBe(cut)
    expect(created.events.slice(cut).some(event => event.type === 'agent-preset/selected')).toBe(false)

    await continueChild(ctx, started.childId)
    await settled(ctx, started.childId)
    expect(adapter.requests.slice(1).map(request => request.tools?.map(tool => tool.name)))
      .toEqual([['preset_only'], ['preset_only']])
  })

  it('rejects a retired preset on resume even while the creator still retains its generation', async () => {
    const { ctx, parent, adapter, unregister } = await setup()
    await ctx.agentPresets.select(parent, 'reviewing')
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'parent work' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startActivation(startSpec(parent, undefined, 'fork'))
    const created = await settled(ctx, started.childId)
    expect(created.events.slice(0, created.inheritedEventCount).some(event => event.type === 'agent-preset/selected')).toBe(true)
    expect(created.events.slice(created.inheritedEventCount).some(event => event.type === 'agent-preset/selected')).toBe(false)
    await unregister.get('reviewing')!()
    await expect(continueChild(ctx, started.childId)).rejects.toMatchObject({
      code: 'NOT_RESUMABLE', cause: { code: 'agent-preset/not-found' },
    })
    expect(adapter.requests).toHaveLength(2)
    expect(ctx.tools.getAll(parent).map(tool => tool.name)).toEqual(['reviewing_only'])
  })

  it.each(['missing', 'broken'] as const)('refuses an independent cold resume when its preset is %s', async (failure) => {
    const { ctx, parent, adapter, unregister } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startActivation(startSpec(parent, 'reviewing'))
    const created = await settled(ctx, started.childId)
    await unregister.get('reviewing')!()
    if (failure === 'broken') {
      await ctx.agentPresets.register({ id: 'reviewing', plugins: [{ name: 'cordis:missing-plugin' }] })
    }

    await expect(continueChild(ctx, started.childId)).rejects.toMatchObject({
      code: 'NOT_RESUMABLE',
      cause: { code: failure === 'missing' ? 'agent-preset/not-found' : 'agent-preset/invalid' },
    })
    const stored = await settled(ctx, started.childId)
    expect(adapter.requests).toHaveLength(1)
    expect(stored.events.slice(0, created.events.length)).toEqual(created.events)
    expect(stored.events.slice(created.events.length)).toMatchObject([{ type: 'session/end-seed', data: {} }])
    expect(ctx.tools.getAll(parent).map(tool => tool.name)).toEqual(['preset_only'])
  })

  it('refuses restoration when a recorded preset selection cannot be projected', async () => {
    const { ctx, parent, adapter, presets } = await setup()
    parkParent(ctx, parent)
    const started = await ctx.subagents.startActivation(startSpec(parent, 'reviewing'))
    await settled(ctx, started.childId)
    await presets.dispose()

    await expect(continueChild(ctx, started.childId)).rejects.toMatchObject({
      code: 'NOT_RESUMABLE',
      message: `subagent "${started.childId}" has no agent preset projection for restoration`,
    })
    expect(ctx.agents.get(started.childId)).toBeUndefined()
    expect(adapter.requests).toHaveLength(1)
  })
})
