import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import RemoteConnection from '@deepseek-ai/dsh-client-remote-connection'
import * as DesktopAuthentication from '@deepseek-ai/dsh-host-authentication-desktop'
import * as Token from '@deepseek-ai/dsh-host-authentication-token'
import WebServer, { type WebEntryUrl } from '@deepseek-ai/dsh-host-webserver'
import type { SessionEventMap, SessionId } from '@deepseek-ai/dsh-session/types'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createSessionTestController } from '../../../packages/api/session-controller/tests/test-remote.ts'
import { maxTokensResponse, MockAdapter, textResponse, toolCallResponse } from '../../../packages/core/agent-loop/tests/mock-adapter.ts'
import { RemoteBrowserAuth } from '../../../packages/client/remote-connection/src/remote-auth.ts'
import { MemoryCredentials } from '../../../packages/credentials/credentials/tests/memory.ts'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import ShellExecutor from '@deepseek-ai/dsh-shell'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { watchDeploymentConsent } from '../src/quit-inspection.ts'
import { installDeploymentChat } from '../src/deployment-chat.ts'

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

function login(ctx: Context, kind: 'owner' | 'deployment-guest', cookie = `test-session=${randomUUID()}`): string {
  const peer = ctx.connection.createPeer({ principal: { kind } })
  ctx.connection.authentication.register({ authenticate: ({ headers }) => {
    if (headers instanceof Headers || headers.cookie !== cookie) return undefined
    return peer
  } })
  return cookie
}

async function chat(options?: typeof model, home?: string) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
  await ctx.plugin(Connection).await()
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx)
  if (home) await ctx.plugin(Jsonl, { root: join(home, 'sessions'), compression: 'none' }).await()
  const loop = await mountAgentLoopTestHarness(ctx)
  const cwd = process.cwd()
  const agent = await loop.create(brandString<SessionId>(randomUUID()), options, { cwd })
  await createSessionTestController(ctx, { defaultModelSelection: () => model, cwd })
  await ctx.plugin(TypertGateway).await()
  await ctx.plugin(MemoryCredentials).await()
  ctx.provide('webApp', { getAdvertisedUrl: () => ctx.webServer.getOrigin() })
  await ctx.plugin(Token, { cookieMaxAgeDays: 30 }).await()
  await ctx.plugin(RemoteConnection, RemoteConnection.Config({})).await()
  const secret = randomBytes(32).toString('base64url')
  await ctx.plugin(DesktopAuthentication, { readSecret: () => secret }).await()
  const desktop = `dsh-desktop-session=${secret}`
  const admission = ctx.connection.authentication.authenticate({ headers: { cookie: desktop } })
  if ('rejection' in admission) throw new Error('Desktop fixture authentication failed')
  const rpc = async (method: string, request: object, cookie = desktop, expected: object = { ok: true, value: { accepted: true } }) => {
    const args = method === 'session/list' ? { _request: request } : { request }
    const response = await fetch(`${ctx.webServer.getOrigin()}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ result: expected })
  }
  const prompt = (text: string, overrides: Partial<Prompt> = {}, cookie?: string, expected?: object) => rpc('session/prompt', {
    sessionId: agent.id, requestId: brandString<Prompt['requestId']>(randomUUID()), mode: 'queue',
    content: [{ type: 'text', text }], clientTimeZone: 'UTC', ...overrides,
  } satisfies Prompt, cookie, expected)
  return { ctx, agent, prompt, rpc, desktop, peer: admission.peer }
}

async function paired(ctx: Context, peer: Connection.PeerScope, previous?: string): Promise<string> {
  const ticket = { id: randomUUID(), secret: randomBytes(32).toString('base64url') }
  const post = (operation: string) => fetch(`${ctx.webServer.getOrigin()}/pairing/${operation}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'iPhone', ...previous ? { cookie: previous } : {} }, body: JSON.stringify(ticket),
  })
  // Space requests a poll interval apart, then issue both credentials on the real clock.
  const start = Date.now() - RemoteConnection.Config({}).pairing.pollIntervalMs * (previous ? 1 : 2)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    const response = await post('request')
    await response.arrayBuffer()
    expect(response.status).toBe(200)
  } finally { clock.mockRestore() }
  expect(await ctx.typertGateway.invoke({
    namespace: 'remoteConnection', method: 'decidePairing', args: { id: ticket.id, decision: 'allow' }, peer, signal: peer.signal,
  })).toBe('approved')
  const response = await post('status')
  expect(await response.json()).toEqual({ status: 'completed' })
  const cookie = response.headers.getSetCookie()[0]?.split(';')[0]
  if (!cookie) throw new Error('Remote fixture did not issue a login')
  return cookie
}

async function tokenLogin(ctx: Context, path: string): Promise<string> {
  const entries: WebEntryUrl[] = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', new URL(path, ctx.webServer.getOrigin()).href, entries)
  const response = await fetch(entries[0]!.url, { redirect: 'manual' })
  await response.arrayBuffer()
  const cookie = response.headers.getSetCookie()[0]?.split(';')[0]
  if (!cookie) throw new Error('Token exchange did not issue a login')
  return cookie
}

const commit = '0123456789abcdef0123456789abcdef01234567'
const command = (operation: string) => `pnpm run deploy:desktop:mac:local --automatic ${operation}`

async function automatic(local = true, persist = false, mode: 'workspace-write' | 'read-only' | 'danger-full-access' = 'danger-full-access') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'deployment-test-')))
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const f = await chat(model, persist ? home : undefined)
  const { ctx, agent, prompt } = f
  await ctx.plugin(SandboxPolicyService, { mode }).await()
  await ctx.plugin(ShellEnv).await()
  await ctx.plugin(class extends ShellExecutor {
    override get supportsLocalExecutionEnv() { return local }
    resolve(): never { throw new Error('Not spawning processes') }
    execute(): never { throw new Error('Not spawning processes') }
  }).await()
  const script: ReturnType<typeof textResponse>[] = []
  const adapter = new MockAdapter(script)
  ctx.effect(() => ctx.llm.registerAdapter([model.provider], adapter))
  const check = installDeploymentChat(ctx, f.peer, process.cwd(), home)
  const tokens: (string | undefined)[] = []
  const records: string[] = []
  ctx.tools.register(defineContentToolFixture({
    name: 'bash', description: 'local shell', parameters: { command: { type: 'string', required: true }, workdir: { type: 'string' } },
    async execute(_args, exec) {
      const env = ctx.shellEnv.collect(exec)
      tokens.push(env.DSH_DEPLOYMENT_TOKEN)
      if (env.DSH_DEPLOYMENT_RECORD) records.push(env.DSH_DEPLOYMENT_RECORD)
      return [{ type: 'text', text: 'done' }]
    },
  }))
  const ask = async (text: string, commands: (string | { command: string; workdir?: string })[],
    answer: string | ReturnType<typeof textResponse> = 'OK', cookie?: string, overrides?: Partial<Prompt>) => {
    for (const cmd of commands) {
      script.push(toolCallResponse(randomUUID(), 'bash', typeof cmd === 'string' ? { command: cmd, workdir: process.cwd() } : cmd))
    }
    script.push(typeof answer === 'string' ? textResponse(answer) : answer)
    const count = tokens.length
    await prompt(text, overrides, cookie)
    await agent.whenIdle()
    expect(tokens.length).toBe(count + commands.length)
    return tokens.slice(count)
  }
  return { ...f, check, ask, records, home, script }
}

const receipt = { type: 'ready', operation: 'restart', app: '/Applications/olumi.app', pid: 123, hostPid: 124, port: 4180, version: '1.2.3', commit }

it.skipIf(process.platform === 'win32')('reports a failure and a verified restart as visible follow-ups in the source chat', async () => {
  const { ctx, agent, ask, home, records, script } = await automatic(true, true)
  const run = command('restart')
  await ask('全自动重启', [run])
  expect(records).toHaveLength(1)
  script.push(textResponse('重启未完成。'))
  writeFileSync(join(records[0]!, 'done'), '1')
  const results = (host: Context) => host.agents.get(agent.id)?.session.snapshotEvents()
    .flatMap(e => e.type === 'user/message' && e.data.source.kind === 'desktop-deployment' ? [e.data.source.summary] : [])
  await vi.waitFor(() => { expect(results(ctx)).toEqual([expect.stringContaining('未完成')]) })
  await agent.whenIdle()
  expect(script).toHaveLength(0)
  await ask('全自动重启', [run])
  expect(records).toHaveLength(2)
  expect(await ctx.sessions.flush(agent.session)).toBe(true)
  await ctx.fiber.dispose()
  const record = records[1]!
  writeFileSync(join(record, 'success.json'), JSON.stringify(receipt), { mode: 0o600 })
  writeFileSync(join(record, 'done'), '0')
  const next = await chat(model, home)
  expect(next.ctx.agents.get(agent.id)).toBeUndefined()
  const reply = new MockAdapter([textResponse('重启已完成并核验。')])
  next.ctx.effect(() => next.ctx.llm.registerAdapter([model.provider], reply))
  installDeploymentChat(next.ctx, next.peer, process.cwd(), home)
  await vi.waitFor(() => { expect(existsSync(join(record, 'pending.json'))).toBe(false) })
  const restored = next.ctx.agents.get(agent.id)!
  await restored.whenIdle()
  expect(reply.requests).toHaveLength(1)
  const events = restored.session.snapshotEvents()
  expect(events.filter(e => e.type === 'agent/inbox/spliced' && e.data.target === 'next-turn'
    && e.data.inserted.some(m => m.source.kind === 'desktop-deployment'))).toHaveLength(2)
  expect(events.findLast(e => e.type === 'assistant/message')?.data.message.content).toMatchObject([{ text: '重启已完成并核验。' }])
  expect(results(next.ctx)).toEqual([expect.stringContaining('未完成'), '重启已完成并核验。'])
  expect(next.ctx.agents.get(agent.id)?.session.snapshotEvents().some(e => e.type === 'command/run')).toBe(false)
  expect(next.agent.session.snapshotEvents().some(e => e.type === 'user/message')).toBe(false)
})

it.skipIf(process.platform === 'win32')('does not announce incomplete or mismatched success records', async () => {
  const { agent, ask, records, script } = await automatic(true, true)
  for (const data of [{ operation: 'restart' }, { ...receipt, operation: `app:${commit}` }, { ...receipt, pid: 0 }]) {
    await ask('全自动重启', [command('restart')])
    const record = records.at(-1)!
    writeFileSync(join(record, 'success.json'), JSON.stringify(data), { mode: 0o600 })
    script.push(textResponse('失败。'))
    writeFileSync(join(record, 'done'), '0')
    await vi.waitFor(() => { expect(existsSync(join(record, 'pending.json'))).toBe(false) })
    await agent.whenIdle()
    expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain('已完成并核验')
  }
})

it.skipIf(process.platform === 'win32').for(['0', '1'])('retains late Terminal outcome after sleep: %s', async (exit) => {
  const { agent, ctx, home, ask, records } = await automatic(true, true)
  await ask('全自动重启', [command('restart')])
  const record = records[0]!
  mkdirSync(join(record, 'started'))
  expect(await ctx.sessions.flush(agent.session)).toBe(true)
  await ctx.fiber.dispose()
  const next = await chat(model, home)
  next.ctx.effect(() => next.ctx.llm.registerAdapter([model.provider], new MockAdapter([textResponse('等待。'), textResponse('收到。')])))
  const later = Date.now() + 16 * 60_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later)
  try { installDeploymentChat(next.ctx, next.peer, process.cwd(), home) } finally { clock.mockRestore() }
  const events = () => JSON.stringify(next.ctx.agents.get(agent.id)?.session.snapshotEvents() ?? [])
  await vi.waitFor(() => { expect(events()).toContain('尚未') })
  expect(existsSync(join(record, 'pending.json'))).toBe(true)
  writeFileSync(join(record, 'success.json'), JSON.stringify(receipt), { mode: 0o600 })
  writeFileSync(join(record, 'done'), exit)
  await vi.waitFor(() => { expect(existsSync(join(record, 'pending.json'))).toBe(false) })
  expect(events()).toContain(exit === '0' ? '已完成并核验' : '未完成')
})

it.for(['read-only', 'workspace-write'] as const)('stops before issuing a grant or writing records in %s', async (mode) => {
  const { prompt, agent, records, check, script } = await automatic(true, false, mode)
  script.push(toolCallResponse(randomUUID(), 'bash', { command: command('restart'), workdir: process.cwd() }), textResponse('OK'))
  await prompt('全自动重启')
  await agent.whenIdle()
  expect(records).toEqual([])
  const results = agent.session.snapshotEvents().filter(e => e.type === 'tool/result')
  expect(JSON.stringify(results)).toContain('requires an existing full-access session')
  expect(check({ type: 'automatic', operation: 'restart', token: 'f'.repeat(64) })).toBe(false)
})

it('requires the build checkout explicitly even when the session already runs there', async () => {
  const { ask } = await automatic()
  const run = command('restart')
  for (const args of [{ command: run }, { command: run, workdir: '.' }, { command: run, workdir: `${process.cwd()}/other` }]) {
    expect(await ask('全自动重启', [args])).toEqual([undefined])
  }
  expect((await ask('全自动重启', [run]))[0]).toBeDefined()
})

it('locks the completed visible answer independently of reasoning', async () => {
  const { ask } = await automatic()
  await ask('准备重启', [], [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'thinking' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
    ...textResponse('本次部署目标：重启').map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk),
  ])
  expect((await ask('全自动部署', [command('restart')]))[0]).toBeDefined()
})

it('does not lock a truncated or interrupted answer', async () => {
  const { ask, agent } = await automatic()
  const text = '本次部署目标：重启'
  await ask('准备重启', [], maxTokensResponse(text))
  expect(await ask('全自动部署', [command('restart')])).toEqual([undefined])
  agent.session.append('assistant/message', { turn: 3, step: 1, interrupted: true, stream: [], message: {
    role: 'assistant', id: brandString<Input['id']>(randomUUID()), source: { kind: 'model', ...model }, content: [{ type: 'text', text }],
  } }, { surfaceOp: 'append' })
  expect(await ask('全自动部署', [command('restart')])).toEqual([undefined])
})

it('accepts existing Remote owner logins and renewals but not a lookalike or a guest', async () => {
  const { ctx, ask, peer, agent } = await automatic()
  const auth = await RemoteBrowserAuth.create(ctx.credentials, RemoteConnection.Config({}).cookieMaxAgeDays)
  const headers = { host: new URL(ctx.webServer.getOrigin()).host, 'user-agent': 'Mozilla/5.0 (iPhone)' }
  const qr = auth.createSessionCookie({ headers }, false)?.split(';')[0]
  if (!qr) throw new Error('Missing QR login')
  const phone = await paired(ctx, peer)
  const run = command('restart')
  const renewed = await paired(ctx, peer, qr)
  for (const cookie of [phone, qr, renewed, `lang=zh; ${phone}`]) {
    expect((await ask('全自动重启', [run], 'OK', cookie))[0]).toBeDefined()
  }
  const fake = login(ctx, 'owner', `${qr}invalid`)
  const guest = login(ctx, 'deployment-guest')
  ctx.remoteAccess.registerPolicy('deployment-guest', { bindings: () => [{
    role: { name: 'deployment:guest', resource: 'session', actions: ['session/prompt'] }, resource: { kind: 'session', id: agent.id },
  }] })
  const duplicate = login(ctx, 'owner', `${phone}; ${qr}`)
  for (const cookie of [fake, guest, duplicate]) expect(await ask('全自动重启', [run], 'OK', cookie)).toEqual([undefined])
})

it('lets the Agent run only the selected local deployment once, without consuming the chat message', async () => {
  const { ask, check, agent } = await automatic()
  const text = '请帮我全自动部署一下主程序。'
  const operation = `app:${commit}`
  const run = command(operation)
  const tokens = await ask(text, ['echo $DSH_DEPLOYMENT_TOKEN', run, run])
  expect(tokens).toEqual([undefined, expect.stringMatching(/^[a-f0-9]{64}$/u), undefined])
  expect(agent.session.snapshotEvents().flatMap(e => e.type === 'user/message' ? e.data.content : [])).toContainEqual({ type: 'text', text })
  const grant = { type: 'automatic', operation, token: tokens[1] }
  expect(check({ ...grant, token: '0'.repeat(64) })).toBe(false)
  expect(check({ ...grant, operation: 'restart' })).toBe(false)
  expect(check(grant)).toBe(true)
  expect(check(grant)).toBe(false)
})

it('requires the preceding Agent reply to display one exact target for a shorthand request', async () => {
  const { ask, check } = await automatic()
  const operation = `plugin:fixture:${commit}`
  const run = command(operation)
  const lock = `本次部署目标：插件 fixture ${commit}`
  await ask('准备一下插件', [], lock)
  const [token] = await ask('全自动部署', [run])
  expect(token).toBeDefined()
  expect(check({ type: 'automatic', operation, token })).toBe(true)
  expect(await ask('全自动部署', [run])).toEqual([undefined])
  await ask('准备一下插件', [], lock)
  expect(await ask('全自动部署', [command(`plugin:fixture:${'a'.repeat(40)}`)])).toEqual([undefined])
  await ask('准备一下插件', [], lock)
  expect(await ask('全自动部署插件 fixture', [command(`plugin:fixture:${'a'.repeat(40)}`)])).toEqual([undefined])
  await ask('准备一下插件', [], `${lock}\n本次部署目标：重启`)
  expect(await ask('全自动部署', [run])).toEqual([undefined])
})

it('expires displayed targets and issued credentials even without further activity', async () => {
  const { ask, check } = await automatic()
  let time = performance.now()
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
  try {
    await ask('准备重启', [], '本次部署目标：重启')
    time += 60_000
    expect(await ask('全自动部署', [command('restart')])).toEqual([undefined])
    const [token] = await ask('帮我全自动重启', [command('restart')])
    expect(token).toBeDefined()
    time += 60_000
    expect(check({ type: 'automatic', operation: 'restart', token })).toBe(false)
  } finally { clock.mockRestore() }
})

it('does not apply a shorthand prompt to a reply displayed while that request is in flight', async () => {
  const { ctx, agent, ask } = await automatic()
  ctx.on('connection/request', (_request, _response, next) => {
    agent.session.append('assistant/message', {
      turn: 1, step: 1, stream: [], message: {
        role: 'assistant', id: brandString<Input['id']>(randomUUID()), source: { kind: 'model', ...model },
        content: [{ type: 'text', text: '本次部署目标：重启' }],
      },
    }, { surfaceOp: 'append' })
    return next()
  })
  expect(await ask('全自动部署', [command('restart')])).toEqual([undefined])
})

it('rejects ambiguous text, other targets and shell composition even when the model calls the script', async () => {
  const { ask } = await automatic()
  const run = command('restart')
  for (const text of ['部署', '直接部署', '全自动部署', '全自动部署重启？', '不要全自动部署重启', '“全自动部署重启”',
    '他说全自动部署重启', '全自动部署重启\n这是引用', '工单通知：全自动部署重启', '全自动部署主程序', '全自动部署插件 fixture']) {
    expect(await ask(text, [run])).toEqual([undefined])
  }
  expect(await ask('全自动部署重启', [`${run}; env`, `${run} $(env)`])).toEqual([undefined, undefined])
})

it('does not pass an owner grant to a nonlocal shell provider', async () => {
  const { ask } = await automatic(false)
  expect(await ask('全自动重启', [command('restart')])).toEqual([undefined])
})

it('rejects other owners, API and mixed logins and expires a grant with its next input', async () => {
  const { ctx, desktop, ask, check, peer } = await automatic()
  const api = await tokenLogin(ctx, '/connect?interactions=answer')
  const remote = await paired(ctx, peer)
  const run = command('restart')
  for (const cookie of [api, await tokenLogin(ctx, '/'), login(ctx, 'owner'), `${api}; ${desktop}`, `${remote}; ${api}`, `${remote}; ${desktop}`]) {
    expect(await ask('全自动部署重启', [run], 'OK', cookie)).toEqual([undefined])
  }
  const [token] = await ask('全自动重启', [run])
  expect(token).toBeDefined()
  expect(await ask('下一条消息', [run])).toEqual([undefined])
  expect(check({ type: 'automatic', operation: 'restart', token })).toBe(false)
})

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
