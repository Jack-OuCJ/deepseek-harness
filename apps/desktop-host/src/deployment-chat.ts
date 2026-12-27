/** Authorize one local deployment command from a live owner turn, without consuming chat input. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { PeerScope } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-client-remote-connection'
import type {} from '@deepseek-ai/dsh-commands/types'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-shell'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-tool-jobs'
import { loadedPlugin } from './automatic-deployment.ts'
import { deploymentRecords } from './deployment-result.ts'

const MAX_BYTES = 8192
const MINUTE = 60_000
const invocation = 'pnpm run deploy:desktop:mac:local --automatic '
const argumentsPattern = /^(restart|(?:app|plugin:[a-z0-9][a-z0-9-]{0,63}):[a-f0-9]{40})(?: (?:\/[\w./-]+|'\/[^'\r\n]*'))*$/u

type Admission = { request: IncomingMessage; body: Buffer[]; pending: boolean; lock: Lock | undefined }
type Lock = { agent: Agent; operation: string; expires: number }

// The Agent selects the revision. An explicit execution sentence must agree with the operation.
function intent(text: string, lock?: string): string | undefined {
  const match = /^(?:请)?(?:现在)?(?:帮我)?全自动(重启|部署)(?:一下)?[ ]*(.*?)[。！!]?$/u.exec(text.trim())
  if (!match) return
  const target = match[2]
  if (match[1] === '重启') return !target || /^(?:DSH|olumi)$/iu.test(target) ? 'restart' : undefined
  if (!target) return lock
  if (target === '重启') return 'restart'
  if (/^(?:主程序|DSH|olumi)$/iu.test(target)) return 'app'
  const plugin = /^(?:插件 *([a-z0-9][a-z0-9-]{0,63})|([a-z0-9][a-z0-9-]{0,63}) *插件)$/u.exec(target)
  if (plugin) return `plugin:${plugin[1] ?? plugin[2]}`
}

function displayed(text: string): string | undefined {
  if (text === '本次部署目标：重启') return 'restart'
  const match = /^本次部署目标：(?:主程序|插件 ([a-z0-9][a-z0-9-]{0,63})) ([a-f0-9]{40})$/u.exec(text)
  if (match) return match[1] ? `plugin:${match[1]}:${match[2]}` : `app:${match[2]}`
}

// A listener may reinsert an older RPC message during another prompt's admission.
function direct(ctx: Context, admission: Admission, desktop: PeerScope, agent: Agent, id: string, text: string): boolean {
  const { request, body } = admission
  const login = ctx.connection.authentication.authenticate(request)
  if ('rejection' in login || request.headers.authorization) return false
  if (login.peer !== desktop && !ctx.get('remoteConnection')?.ownsPeer(login.peer)) return false
  // Browsers also send unrelated Cookies, including logins for other ports on this host.
  const cookies = request.headers.cookie?.split(';') ?? []
  if (cookies.length > 1) {
    let matches = 0
    for (const cookie of cookies) {
      const headers = { ...request.headers, cookie: cookie.trim() }
      const result = ctx.connection.authentication.authenticate({ headers, socket: request.socket })
      if ('rejection' in result) {
        if (result.rejection !== 401) return false
      } else if (result.peer !== login.peer || ++matches > 1) return false
    }
    if (matches !== 1) return false
  }
  let data: unknown
  try { data = JSON.parse(Buffer.concat(body).toString('utf8')) }
  catch (_invalidBody) { return false }
  for (const key of ['payload', 'args', 'request']) {
    if (!data || typeof data !== 'object') return false
    data = Reflect.get(data, key)
  }
  return !!data && typeof data === 'object' && 'sessionId' in data && data.sessionId === agent.id
    && 'requestId' in data && data.requestId === id && 'content' in data && isDeepStrictEqual(data.content, [{ type: 'text', text }])
}

/**
 * @param ctx - Running Desktop Host.
 * @param desktop - Peer authenticated with the private Desktop startup credential.
 * @param root - Absolute checkout directory embedded in the installed Local Dev build.
 * @param parent - Private Terminal deployment directory outside the checkout.
 * @returns Single-use check for Main's private connection, also supporting a read-only plugin check.
 */
export function installDeploymentChat(ctx: Context, desktop: PeerScope, root: string, parent: string) {
  const prepare = deploymentRecords(ctx, parent)
  const prompt = new AsyncLocalStorage<Admission>()
  let lock: Lock | undefined
  let candidate: { agent: Agent; turn: number; operation: string } | undefined
  let pending: (Lock & { id: string; ready: boolean }) | undefined
  let issued: (Lock & { token: string }) | undefined
  ctx.effect(() => () => { candidate = lock = pending = issued = undefined; prompt.disable() })
  ctx.on('connection/request', async (request, _response, next) => {
    if (request.method !== 'POST' || request.url !== '/api/session/prompt'
      || request.readableFlowing === true || Number(request.headers['content-length']) > MAX_BYTES) return next()
    const admission: Admission = { request, body: [], pending: true, lock }
    let bytes = 0
    const observe = (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= MAX_BYTES) admission.body.push(chunk)
      else admission.body.length = 0
    }
    request.pause()
    request.on('data', observe)
    try { await prompt.run(admission, next) }
    finally { request.off('data', observe); admission.body.length = 0; admission.pending = false }
  }, { global: true })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (message.source.kind === 'tool-jobs' && agent.status === 'running') return
    if (candidate?.agent === agent) candidate = undefined
    const previous = lock
    if (lock?.agent === agent) lock = undefined
    if (pending?.agent === agent) pending = undefined
    if (issued?.agent === agent) issued = undefined
    const admission = prompt.getStore()
    const { source, content } = message
    if (!admission?.pending || source.kind !== 'user' || !('rpcId' in source) || 'principal' in source
      || agent.status !== 'idle' || ctx.agents.get(agent.id) !== agent || !source.rpcId || content.length !== 1) return
    admission.pending = false
    const { origin } = agent.session.header
    if ((origin !== undefined && origin !== 'rewind') || content[0]?.type !== 'text') return
    const text = content[0].text
    const locked = previous === admission.lock && previous?.agent === agent && previous.expires > performance.now()
      ? previous.operation : undefined
    const requested = intent(text, locked)
    if (!requested || !direct(ctx, admission, desktop, agent, source.rpcId, text)) return
    const operation = locked?.startsWith(`${requested}:`) ? locked : requested
    pending = { agent, operation, id: message.id, ready: false, expires: performance.now() + 60 * MINUTE }
  }, { global: true })
  ctx.on('session/event', (session, event) => {
    if (pending?.agent.session === session) {
      if (event.type === 'turn/end') pending = undefined
      if (event.type === 'user/message' && event.data.source.kind === 'user' && pending) {
        if (event.data.id === pending.id) pending.ready = true
        else pending = undefined
      }
    }
    if (event.type === 'turn/end' && candidate?.agent.session === session) {
      const { turn, operation, agent } = candidate
      candidate = undefined
      if (event.data.turn === turn && event.data.reason.kind === 'completed') lock = { agent, operation, expires: performance.now() + MINUTE }
    }
    if (event.type !== 'assistant/message' && event.type !== 'command/run' && event.type !== 'user/message') return
    if (candidate?.agent.session === session) candidate = undefined
    if (lock?.agent.session === session) lock = undefined
    if (event.type !== 'assistant/message' || event.data.interrupted) return
    const content = event.data.message.content.filter(block => block.type !== 'reasoning')
    if (content.length !== 1 || content[0]?.type !== 'text') return
    const operation = displayed(content[0].text.trim())
    const agent = ctx.agents.get(session.id)
    if (operation && agent?.session === session) candidate = { agent, operation, turn: event.data.turn }
  }, { global: true })
  ctx.get('shellEnv')?.register({
    name: 'desktop-deployment', variables: {
      DSH_DEPLOYMENT_TOKEN: { description: 'Private one-use local deployment authorization.' },
      DSH_DEPLOYMENT_RECORD: { description: 'Private directory for this deployment and its result.' },
    },
    resolve(exec) {
      const args = exec.arguments
      if (!pending?.ready || pending.agent !== exec.agent || exec.host || !exec.toolStep || exec.signal.aborted || exec.name !== 'bash'
        || !args || typeof args !== 'object' || !('command' in args) || typeof args.command !== 'string') return {}
      if (!args.command.startsWith(invocation) || !('workdir' in args) || args.workdir !== root) return {}
      const operation = argumentsPattern.exec(args.command.slice(invocation.length))?.[1]
      if (!operation || !ctx.get('shell')?.supportsLocalExecutionEnv) return {}
      const current = pending
      pending = undefined
      if (current.expires <= performance.now() || (current.operation !== operation && !operation.startsWith(`${current.operation}:`))) return {}
      if (ctx.get('sandboxPolicy')?.resolve({ session: current.agent.session }).mode !== 'danger-full-access') {
        throw new HarnessError('Automatic deployment requires an existing full-access session. No deployment started.',
          'DESKTOP_DEPLOYMENT_REFUSED')
      }
      if (realpathSync(root) !== root) return {}
      const record = prepare(current.agent.id, operation)
      issued = { agent: current.agent, operation, token: randomBytes(32).toString('hex'), expires: performance.now() + MINUTE }
      return { DSH_DEPLOYMENT_TOKEN: issued.token, DSH_DEPLOYMENT_RECORD: record }
    },
  })
  return (input: unknown): boolean => {
    if (!input || typeof input !== 'object' || !('type' in input)) return false
    if (input.type === 'verify-plugin') return loadedPlugin(ctx, input)
    if (input.type !== 'automatic' || !issued || performance.now() >= issued.expires
      || !('token' in input) || issued.token !== input.token || !('operation' in input) || issued.operation !== input.operation) return false
    issued = undefined
    return true
  }
}
