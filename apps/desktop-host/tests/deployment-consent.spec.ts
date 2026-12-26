import { randomBytes, randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import type { SessionEventMap, SessionId } from '@deepseek-ai/dsh-session/types'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createSessionTestController } from '../../../packages/api/session-controller/tests/test-remote.ts'
import { watchDeploymentConsent } from '../src/quit-inspection.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'deployment-guest': { readonly kind: 'deployment-guest' }
  }
}

const phrase = 'Authorize this deployment'
const model = { provider: 'fixture', model: 'fixture' }
type Prompt = Parameters<Context['sessionController']['prompt']>[0]
type Input = SessionEventMap['user/message']

function message(source: Input['source']): Input {
  return { role: 'user', id: brandString<Input['id']>(randomUUID()), source, content: [{ type: 'text', text: phrase }] }
}

function login(ctx: Context, kind: 'owner' | 'deployment-guest'): string {
  const cookie = `test-session=${randomUUID()}`
  const peer = ctx.connection.createPeer({ principal: { kind } })
  ctx.connection.authentication.register({ authenticate: ({ headers }) => {
    if (headers instanceof Headers || headers.cookie !== cookie) return undefined
    return peer
  } })
  return cookie
}

async function chat(options?: typeof model) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
  await ctx.plugin(Connection).await()
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(brandString<SessionId>('chat'), options, { cwd: process.cwd() })
  await createSessionTestController(ctx, { defaultModelSelection: () => model, cwd: process.cwd() })
  await ctx.plugin(TypertGateway).await()
  const secret = randomBytes(32).toString('base64url')
  await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()
  const rpc = async (method: string, request: object, cookie = `dsh-desktop-session=${secret}`) => {
    const response = await fetch(`${ctx.webServer.getOrigin()}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } }),
    })
    expect(await response.json()).toMatchObject({ result: { ok: true, value: { accepted: true } } })
  }
  const prompt = (text: string, overrides: Partial<Prompt> = {}, cookie?: string) => rpc('session/prompt', {
    sessionId: agent.id, requestId: brandString<Prompt['requestId']>(randomUUID()), mode: 'queue',
    content: [{ type: 'text', text }], clientTimeZone: 'UTC', ...overrides,
  } satisfies Prompt, cookie)
  return { ctx, agent, prompt, rpc }
}

it('accepts the authenticated owner prompt even when no model can start', async () => {
  const { ctx, agent, prompt } = await chat()
  const approve = vi.fn()
  watchDeploymentConsent(ctx, phrase, approve)
  await prompt(phrase)
  await agent.whenIdle()
  expect(agent.inbox.nextTurn).toMatchObject([{ content: [{ text: phrase }] }])
  expect(approve).toHaveBeenCalledOnce()
})

it('ignores plugin steering, including the bare user source used by /plan, and user-message appends', async () => {
  const { ctx, agent } = await chat()
  const approve = vi.fn()
  watchDeploymentConsent(ctx, phrase, approve)
  agent.session.append('user/message', message({ kind: 'user' }), { surfaceOp: 'append' })
  agent.inject(message({ kind: 'system-prompt' }))
  agent.steer(message({ kind: 'user' }))
  await agent.whenIdle()
  expect(approve).not.toHaveBeenCalled()
})

it('accepts another authenticated owner after a plugin injects context during the same request', async () => {
  const { ctx, agent, prompt } = await chat()
  const cookie = login(ctx, 'owner')
  const child = await ctx.agents.create({ meta: { origin: 'subagent', parentSession: agent.id } })
  const approve = vi.fn()
  watchDeploymentConsent(ctx, phrase, approve)
  ctx.on('connection/request', (_request, _response, next) => {
    agent.inject(message({ kind: 'user' }))
    child.agent.inject(message({ kind: 'user', rpcId: brandString<Prompt['requestId']>(randomUUID()) }))
    return next()
  })
  await prompt('ordinary message', {}, cookie)
  expect(approve).not.toHaveBeenCalled()
  await prompt(phrase, {}, cookie)
  expect(approve).toHaveBeenCalledOnce()
})

it('accepts a fresh queued prompt during a busy turn, not edits or steering of an older item', async () => {
  const { ctx, agent, prompt, rpc } = await chat(model)
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  ctx.on('agent/pre-step', async (_payload, next) => {
    entered.resolve(undefined)
    await release.promise
    return next()
  })
  try {
    await prompt('already running')
    await entered.promise
    await prompt('draft')
    const itemId = agent.inbox.nextTurn[0]?.id
    const approve = vi.fn()
    watchDeploymentConsent(ctx, phrase, approve)
    const update = (action: object) => rpc('session/updateQueue', { sessionId: agent.id, itemId, action })
    await update({ kind: 'edit', content: [{ type: 'text', text: phrase }] })
    await update({ kind: 'steer' })
    expect(approve).not.toHaveBeenCalled()
    await prompt(phrase)
    expect(agent.status).toBe('running')
    expect(agent.inbox.nextTurn).toMatchObject([{ content: [{ text: phrase }] }])
    expect(approve).toHaveBeenCalledOnce()
    await prompt(phrase)
    expect(approve).toHaveBeenCalledOnce()
  } finally {
    release.resolve(undefined)
    await agent.whenIdle()
  }
})

it('ignores a prior receipt, its requeued claim and non-exact replies after the challenge', async () => {
  const { ctx, agent, prompt } = await chat()
  const requestId = brandString<Prompt['requestId']>(randomUUID())
  await prompt(phrase, { requestId })
  await agent.whenIdle()
  const approve = vi.fn()
  const cancel = watchDeploymentConsent(ctx, phrase, approve)
  await prompt(phrase, { requestId })
  await prompt(`> ${phrase}`)
  await prompt(`${phrase}\n`)
  await prompt(phrase, { content: [{ type: 'text', text: phrase }, { type: 'text', text: 'extra' }] })
  await agent.whenIdle()
  expect(approve).not.toHaveBeenCalled()
  cancel()
  await prompt(phrase)
  expect(approve).not.toHaveBeenCalled()
})

it('does not transfer a pending owner request to a replacement listener', async () => {
  const { ctx, prompt } = await chat()
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const approve = vi.fn()
  const cancel = watchDeploymentConsent(ctx, phrase, approve)
  ctx.on('connection/request', async (_request, _response, next) => {
    entered.resolve(undefined)
    await release.promise
    return next()
  })
  const earlier = prompt(phrase)
  try {
    await Promise.race([entered.promise, earlier])
    cancel()
    watchDeploymentConsent(ctx, phrase, approve)
  } finally {
    release.resolve(undefined)
    await earlier
  }
  expect(approve).not.toHaveBeenCalled()
  await prompt(phrase)
  expect(approve).toHaveBeenCalledOnce()
})

it('does not treat an admitted guest prompt as the owner’s reply', async () => {
  const { ctx, agent, prompt } = await chat()
  const cookie = login(ctx, 'deployment-guest')
  ctx.remoteAccess.registerPolicy('deployment-guest', { bindings: () => [{
    role: { name: 'deployment:guest', resource: 'session', actions: ['session/prompt'] },
    resource: { kind: 'session', id: agent.id },
  }] })
  const approve = vi.fn()
  watchDeploymentConsent(ctx, phrase, approve)
  await prompt(phrase, {}, cookie)
  await agent.whenIdle()
  expect(agent.inbox.nextTurn[0]?.source).toMatchObject({ kind: 'user', principal: { kind: 'deployment-guest' } })
  expect(approve).not.toHaveBeenCalled()
  await prompt(phrase, { mode: 'steer' })
  expect(approve).toHaveBeenCalledOnce()
})
