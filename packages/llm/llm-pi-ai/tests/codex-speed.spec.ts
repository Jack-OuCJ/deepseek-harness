import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { zstdDecompressSync } from 'node:zlib'
import { closeOpenAICodexWebSocketSessions, resetOpenAICodexWebSocketDebugStats } from '@earendil-works/pi-ai/api/openai-codex-responses'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, type ModelSpeed, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as Retry from '@deepseek-ai/dsh-llm-retry'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { PiAiAdapter } from '../src/adapter.ts'
import { resolveProfiles } from '../src/config.ts'
import { assemble } from './assemble.ts'
import { memoryAuth } from './auth-double.ts'

const PROVIDER = 'openai-codex'
const MODEL = 'gpt-6.2-sol'
const TOKEN = `test.${btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } }))}.test`
const item = { type: 'message', id: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reply', annotations: [] }] }
function responseEvents(id: string, output: object): string[] {
  return [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', output_index: 0, item: output },
    { type: 'response.output_item.done', output_index: 0, item: output },
    { type: 'response.completed', response: {
      id, status: 'completed', output: [output], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    } },
  ].map(event => JSON.stringify(event))
}

const events = responseEvents('response', item)

afterEach(() => { vi.unstubAllGlobals() })

function registerCodex(ctx: Context, transport: 'auto' | 'sse' | 'websocket'): void {
  const profiles = resolveProfiles({
    [PROVIDER]: { transport, retryPolicy: { mode: 'normal', backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } } },
  })
  ctx.effect(() => ctx.llm.registerAdapter([PROVIDER], new PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: () => Promise.resolve(undefined),
    auth: memoryAuth({ [PROVIDER]: { type: 'oauth', access: TOKEN, refresh: 'unused', expires: Date.now() + 3_600_000 } }),
  })))
}

function requestBody(body: RequestInit['body']): object {
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) throw new Error('Expected a request body')
  if (typeof body !== 'string') body = zstdDecompressSync(body).toString()
  const parsed: unknown = JSON.parse(body)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a request object')
  return parsed
}

function sseResponse(frames = events): Response {
  return new Response(frames.map(data => `data: ${data}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
}

it.each([
  ['sse', MODEL],
  ['sse', 'gpt-6.2-astra'],
  ['websocket', MODEL],
  ['websocket', 'gpt-6.2-astra'],
] as const)('serializes all Codex speeds on %s for %s', async (transport, model) => {
  const payloads: object[] = []
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    if (transport !== 'sse') throw new Error('Expected a WebSocket request')
    payloads.push(requestBody(init.body))
    return Promise.resolve(sseResponse())
  })
  vi.stubGlobal('WebSocket', class extends EventTarget {
    readonly readyState = 1

    constructor() {
      super()
      if (transport !== 'websocket') throw new Error('Expected an SSE request')
      queueMicrotask(() => { this.dispatchEvent(new Event('open')) })
    }

    send(body: string): void {
      payloads.push(requestBody(body))
      queueMicrotask(() => {
        for (const data of events) this.dispatchEvent(new MessageEvent('message', { data }))
      })
    }

    close(): void {}
  })

  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  registerCodex(ctx, transport)
  const speeds: readonly (ModelSpeed | undefined)[] = [undefined, 'standard', 'fast', 'ultrafast']
  for (const speed of speeds) {
    const prepared = await ctx.llm.prepareCall({ provider: PROVIDER, model, ...speed === undefined ? {} : { speed } })
    const result = await assemble(ctx, { ...prepared.config, messages: [] })
    expect(result.finish).toEqual({ kind: 'stop' })
  }
  expect(payloads).toMatchObject([
    { model, service_tier: 'default' },
    { model, service_tier: 'default' },
    { model, service_tier: 'priority' },
    { model, service_tier: 'ultrafast' },
  ])
})

it('offers speeds across the Codex catalog and on configured models using the Codex protocol', async () => {
  const codexModel = 'new-codex-model'
  let profiles = resolveProfiles({ [PROVIDER]: {}, openai: {} })
  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: () => Promise.resolve(undefined),
    auth: memoryAuth(),
  })
  const speeds = ['standard', 'fast', 'ultrafast']

  const catalog = await adapter.listModels(PROVIDER)
  expect(catalog.length).toBeGreaterThan(1)
  for (const model of catalog) {
    expect(model.speeds).toEqual(speeds)
    await expect(adapter.resolveModel(PROVIDER, model.id)).resolves.toMatchObject({ speeds })
  }
  const [responsesModel] = await adapter.listModels('openai')
  if (responsesModel === undefined) throw new Error('Expected a non-Codex model')
  expect(responsesModel).not.toHaveProperty('speeds')
  await expect(adapter.resolveModel('openai', responsesModel.id)).resolves.not.toHaveProperty('speeds')

  profiles = resolveProfiles({
    [PROVIDER]: { baseURL: 'https://gateway.example', models: [{ id: codexModel }] },
  })
  await expect(adapter.listModels(PROVIDER)).resolves.toMatchObject([
    { id: codexModel, speeds },
  ])
  await expect(adapter.resolveModel(PROVIDER, codexModel)).resolves.toMatchObject({ speeds })
})

it('rejects an invalid Codex payload before sending a tier', async () => {
  const profiles = resolveProfiles({ [PROVIDER]: { apiKeyEnv: 'TEST_CODEX_KEY' } })
  const provider = profiles.get(PROVIDER)?.piProvider
  if (provider === undefined) throw new Error('Expected the Codex provider')
  provider.streamSimple = (model, _context, options) => {
    options?.onPayload?.(null, model)
    throw new Error('Expected the adapter to reject a null payload')
  }
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  ctx.effect(() => ctx.llm.registerAdapter([PROVIDER], new PiAiAdapter({
    profiles: () => profiles,
    resolveApiKey: () => Promise.resolve(TOKEN),
    auth: memoryAuth(),
  })))
  const result = await assemble(ctx, { provider: PROVIDER, model: MODEL, speed: 'fast', messages: [] })
  expect(result.finish).toMatchObject({
    kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'pi-ai Codex request payload must be an object' },
  })
})

it('preserves the captured tier when a WebSocket send falls back to SSE', async () => {
  const websocketPayloads: object[] = []
  const ssePayloads: object[] = []
  vi.stubGlobal('WebSocket', class extends EventTarget {
    readonly readyState = 1

    constructor() {
      super()
      queueMicrotask(() => { this.dispatchEvent(new Event('open')) })
    }

    send(body: string): void {
      websocketPayloads.push(requestBody(body))
      queueMicrotask(() => { this.dispatchEvent(new CloseEvent('close', { code: 1006 })) })
    }

    close(): void {}
  })
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    ssePayloads.push(requestBody(init.body))
    return Promise.resolve(sseResponse())
  })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  registerCodex(ctx, 'auto')

  const prepared = await ctx.llm.prepareCall({ provider: PROVIDER, model: MODEL, speed: 'ultrafast' })
  let lastChunk: StreamChunk | undefined
  for await (const chunk of prepared.stream({ ...prepared.config, messages: [] })) lastChunk = chunk

  expect(lastChunk).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  expect(websocketPayloads).toMatchObject([{ type: 'response.create', model: MODEL, service_tier: 'ultrafast' }])
  expect(ssePayloads).toMatchObject([{ model: MODEL, service_tier: 'ultrafast' }])
})

async function codexSession(transport: 'sse' | 'auto' = 'sse') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Retry)
  registerCodex(ctx, transport)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(brandString<SessionId>(`codex-speed-${transport}`), { provider: PROVIDER, model: MODEL })
  return { ctx, agent }
}

function prompt(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

it('retries a mid-stream WebSocket error at the same tier without replaying or dispatching a failed tool call', async () => {
  const payloads: object[] = []
  vi.stubGlobal('WebSocket', class extends EventTarget {
    readonly readyState = 1

    constructor() {
      super()
      queueMicrotask(() => { this.dispatchEvent(new Event('open')) })
    }

    send(body: string): void {
      payloads.push(requestBody(body))
      const id = payloads.length === 1 ? 'committed' : 'discarded'
      const frames = responseEvents(id, { type: 'function_call', id: `item_${id}`, call_id: `call_${id}`, name: 'publish', arguments: '{}' })
      queueMicrotask(() => {
        if (id === 'discarded') frames.pop()
        for (const data of frames) this.dispatchEvent(new MessageEvent('message', { data }))
        if (id === 'discarded') this.dispatchEvent(new Event('error'))
      })
    }

    close(): void {}
  })
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    payloads.push(requestBody(init.body))
    return Promise.resolve(sseResponse())
  })
  const { agent, ctx } = await codexSession('auto')
  onTestFinished(() => {
    closeOpenAICodexWebSocketSessions(agent.id)
    resetOpenAICodexWebSocketDebugStats(agent.id)
  })
  let executions = 0
  ctx.effect(() => ctx.tools.register(defineContentToolFixture({
    name: 'publish', description: 'Publish once', parameters: {},
    async execute() { executions++; return [{ type: 'text', text: 'published' }] },
  })))
  agent.model.select({ provider: PROVIDER, model: MODEL, speed: 'fast' })
  agent.followup(prompt('Publish once'))
  await agent.whenIdle()

  const log = agent.session.snapshotEvents()
  expect(log.filter(event => event.type === 'llm/retry')).toMatchObject([
    { data: { turn: 1, step: 2, failure: { code: 'TRANSPORT', message: 'WebSocket error' } } },
  ])
  expect(payloads).toHaveLength(3)
  expect(payloads[2]).toMatchObject({ service_tier: 'priority' })
  expect(payloads[2]).toHaveProperty('input', expect.arrayContaining([
    expect.objectContaining({ type: 'function_call_output', call_id: 'call_committed', output: 'published' }),
  ]))
  expect(JSON.stringify(payloads[2])).not.toContain('call_discarded')
  expect(JSON.stringify(log.filter(event => event.type === 'assistant/attempt'))).toContain('call_discarded')
  expect(executions).toBe(1)
  expect(log.filter(event => event.type === 'turn/end')).toMatchObject([{ data: { reason: { kind: 'completed' } } }])
})

it('does not retry a Codex API rejection with the same WebSocket error text', async () => {
  const fetch = vi.fn(async () => Response.json(
    { error: { type: 'invalid_request_error', message: 'WebSocket error' } },
    { status: 400, headers: { 'x-request-id': 'req_rejected' } },
  ))
  vi.stubGlobal('fetch', fetch)
  const { agent } = await codexSession()
  agent.followup(prompt('Rejected request'))
  await agent.whenIdle()

  expect(fetch).toHaveBeenCalledTimes(1)
  expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
    data: { reason: { kind: 'error', error: { code: 'INVALID_REQUEST', status: 400, requestId: 'req_rejected', message: 'WebSocket error' } } },
  })
})

it('retries at the captured tier and uses the new tier for the next tool continuation', async () => {
  const payloads: object[] = []
  const requestCaptured = Promise.withResolvers<undefined>()
  const firstResponse = Promise.withResolvers<Response>()
  const toolCall = { type: 'function_call', id: 'item_lookup', call_id: 'call_lookup', name: 'lookup', arguments: '{}' }
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    payloads.push(requestBody(init.body))
    if (payloads.length === 1) {
      requestCaptured.resolve(undefined)
      return firstResponse.promise
    }
    if (payloads.length === 2) return Promise.resolve(sseResponse(responseEvents('lookup', toolCall)))
    return Promise.resolve(sseResponse())
  })
  const { agent, ctx } = await codexSession()
  ctx.effect(() => ctx.tools.register(defineContentToolFixture({
    name: 'lookup', description: 'Look up a value', parameters: {},
    execute: async () => [{ type: 'text', text: 'found' }],
  })))
  const route = { provider: PROVIDER, model: MODEL }
  agent.model.select({ ...route, speed: 'ultrafast' })
  agent.followup(prompt('Look up the value'))
  await requestCaptured.promise
  try {
    agent.model.select({ ...route, speed: 'fast' })
  } finally {
    firstResponse.resolve(Response.json({ error: { message: '502 fixture temporarily unavailable' } }, { status: 502 }))
  }
  await agent.whenIdle()

  expect(payloads).toMatchObject([
    { model: MODEL, service_tier: 'ultrafast' },
    { model: MODEL, service_tier: 'ultrafast' },
    { model: MODEL, service_tier: 'priority' },
  ])
  expect(payloads[2]).toHaveProperty('input', expect.arrayContaining([
    expect.objectContaining({ type: 'function_call_output', call_id: 'call_lookup', output: 'found' }),
  ]))
  expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end'))
    .toMatchObject([{ data: { reason: { kind: 'completed' } } }])
})

it('reports a Codex tier rejection and sends Standard only after the user chooses it', async () => {
  const payloads: object[] = []
  const message = 'Ultrafast service tier is unavailable for this account.'
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    const payload = requestBody(init.body)
    payloads.push(payload)
    if ('service_tier' in payload && payload.service_tier === 'default') return Promise.resolve(sseResponse())
    return Promise.resolve(Response.json({ error: { type: 'invalid_request_error', message } }, { status: 400 }))
  })
  const { agent } = await codexSession()
  const route = { provider: PROVIDER, model: MODEL }

  agent.model.select({ ...route, speed: 'ultrafast' })
  agent.followup(prompt('First request'))
  await agent.whenIdle()
  expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end'))
    .toMatchObject([{ data: { reason: { kind: 'error', error: { message } } } }])
  expect(agent.model.current()).toEqual({ ...route, speed: 'ultrafast' })
  expect(payloads).toMatchObject([{ model: MODEL, service_tier: 'ultrafast' }])

  agent.followup(prompt('Try the saved tier again'))
  await agent.whenIdle()
  agent.model.select({ ...route, speed: 'standard' })
  agent.followup(prompt('Send at Standard'))
  await agent.whenIdle()
  expect(payloads).toMatchObject([
    { model: MODEL, service_tier: 'ultrafast' },
    { model: MODEL, service_tier: 'ultrafast' },
    { model: MODEL, service_tier: 'default' },
  ])
  expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1))
    .toMatchObject({ data: { reason: { kind: 'completed' } } })
})
