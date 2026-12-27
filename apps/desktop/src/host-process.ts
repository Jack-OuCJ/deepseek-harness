/** Electron Node-mode child lifecycle for the shared Web application. */

import { spawn, type ChildProcess, type Serializable } from 'node:child_process'
import { DesktopParentAuthentication } from './parent-authentication.ts'
import { join } from 'node:path'
import { z } from 'zod'
import { HarnessError } from '@deepseek-ai/dsh-error'
import {
  DEPLOYMENT_CHECK_MS, DEPLOYMENT_CONSENT_MS, type DeploymentCheck, deploymentErrorFields, restoreDeploymentError,
} from './deployment-protocol.ts'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { desktopNodeEnvironment } from './node-environment.ts'
import { parsePluginOperationRecord, type PluginOperationRecord, type PluginOperationRunId } from '@deepseek-ai/dsh-plugin-manager/diagnostic'
import { invalidCredentialsDocument, parseCredentialsDocumentFailure } from '@deepseek-ai/dsh-credentials-local/document-recovery'

/** The parts of a spawned Host process a {@link DesktopHostChannel} uses; a `ChildProcess` satisfies it. */
export interface DesktopHostChild {
  readonly pid?: number | undefined
  readonly connected: boolean
  send(message: Serializable, callback?: (error: Error | null) => void): boolean
  kill(signal?: NodeJS.Signals): boolean
}

/**
 * An additional message exchange over one Host process's IPC channel, owned by a Main feature.
 * `attach` runs once per spawned Host before any message arrives.
 */
export interface DesktopHostChannel {
  /**
   * @param child - The spawned Host process; the channel sends on it only while it is connected.
   * @param host - `fail` reports an unexpected Host failure; `stopping` is true once Main requested teardown.
   * @returns Receiver offered every Host message first; true claims the message, false leaves it to the shell events.
   */
  attach(child: DesktopHostChild, host: { fail(error: Error): void; stopping(): boolean }): (message: unknown) => boolean
}

interface ReadyEvent {
  readonly type: 'ready'
  readonly url: string
  readonly injections?: readonly unknown[] | undefined
}

interface FatalEvent {
  readonly type: 'fatal'
  readonly message: string
  /** The Host's complete inspected error: stack, enumerable properties, cause chain. */
  readonly diagnostic?: string
  /** The rejected credentials document behind the failure; a malformed value is ignored, never a reason to drop the event. */
  readonly credentialsDocument?: unknown
}

interface PlatformSessionEvent {
  readonly type: 'platform-session'
  readonly session: PlatformSession | null
}

type DesktopHostEvent = ReadyEvent | FatalEvent | PlatformSessionEvent | {
  readonly type: 'starting'
  readonly runId: PluginOperationRunId
} | { readonly type: 'shutdown-complete' } | { readonly type: 'deployment-complete' } | {
  readonly type: 'deployment-consent' | 'deployment-check'
  readonly requestId: number
  readonly error?: string
} | {
  readonly type: 'file-drag-resource'
  readonly requestId: number
  readonly resource: { readonly path: string; readonly sha256: string; readonly size: number } | null
  readonly error?: string
} | {
  readonly type: 'update-tasks'
  readonly requestId: number
  readonly work: 'session' | 'background' | null
  readonly error?: string
} | {
  readonly type: 'quit-inspection'
  readonly requestId: number
  readonly activeTasks: boolean
  readonly scheduledTasks: boolean
  readonly error?: string
}

/** Correlated answer to one shell control request. */
type DesktopHostControlResponse = Extract<DesktopHostEvent, { readonly requestId: number }>

/** What quitting now would affect, as reported by the Host. */
export interface DesktopQuitInspection {
  readonly activeTasks: boolean
  readonly scheduledTasks: boolean
}

/** Quit inspection deadline; a slower Host counts as unknown work and the shell asks before quitting. */
export const QUIT_INSPECTION_DEADLINE_MS = 2_000

const MAX_HOST_DIAGNOSTIC_CHARS = 64 * 1024
const runIdSchema = z.uuid()

function isOwnedHostUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && url.hostname === '127.0.0.1' && url.username === '' && url.password === ''
      && url.pathname === '/' && url.search === '' && url.hash === ''
  } catch (_invalidUrl) {
    return false
  }
}

function isDesktopHostEvent(message: unknown): message is DesktopHostEvent {
  if (typeof message !== 'object' || message === null || !('type' in message)) return false
  const candidate = message as Record<string, unknown>
  switch (candidate.type) {
    case 'starting':
      return runIdSchema.safeParse(candidate.runId).success
    case 'shutdown-complete':
      return true
    case 'deployment-complete':
      return Object.keys(candidate).length === 1
    case 'deployment-consent':
    case 'deployment-check':
      return Number.isSafeInteger(candidate.requestId) && Object.keys(candidate).length === 2
    case 'ready':
      return isOwnedHostUrl(candidate.url)
    case 'platform-session': {
      const session = candidate.session
      if (session === null) return true
      if (typeof session !== 'object' || !('origin' in session) || !('token' in session)
        || typeof session.origin !== 'string' || typeof session.token !== 'string' || session.token.length === 0) return false
      if (!('userId' in session) || (session.userId !== null
        && (typeof session.userId !== 'string' || session.userId.length === 0))) return false
      if ('embeddedPageDist' in session && typeof session.embeddedPageDist !== 'string') return false
      if ('requestHeaders' in session && (typeof session.requestHeaders !== 'object' || session.requestHeaders === null
        || Array.isArray(session.requestHeaders)
        || Object.entries(session.requestHeaders).some(([name, value]) => typeof value !== 'string'
          || name !== name.toLowerCase() || /[\r\n]/.test(value)
          || ['authorization', 'x-dsh-auth-token', 'host', 'content-length', 'transfer-encoding', 'connection', 'content-type'].includes(name)))) return false
      try {
        const url = new URL(session.origin)
        return url.origin === session.origin && !url.username && !url.password
          && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      } catch { return false }
    }
    case 'fatal':
      return typeof candidate.message === 'string' && (candidate.diagnostic === undefined || typeof candidate.diagnostic === 'string')
    case 'update-tasks':
      return Number.isSafeInteger(candidate.requestId) && (candidate.work === null || candidate.work === 'session' || candidate.work === 'background')
        && (candidate.error === undefined || typeof candidate.error === 'string')
    case 'file-drag-resource': {
      const resource = candidate.resource
      return Number.isSafeInteger(candidate.requestId) && (candidate.error === undefined || typeof candidate.error === 'string')
        && (resource === null || (typeof resource === 'object' && 'path' in resource && typeof resource.path === 'string'
          && 'sha256' in resource && typeof resource.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(resource.sha256)
          && 'size' in resource && typeof resource.size === 'number' && Number.isSafeInteger(resource.size) && resource.size >= 0))
    }
    case 'quit-inspection':
      return Number.isSafeInteger(candidate.requestId) && typeof candidate.activeTasks === 'boolean'
        && typeof candidate.scheduledTasks === 'boolean' && (candidate.error === undefined || typeof candidate.error === 'string')
    default:
      return false
  }
}

async function exitsWithin(exit: Promise<void>, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => { resolve(false) }, milliseconds)
    timer.unref()
  })
  try {
    return await Promise.race([exit.then(() => true), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Host readiness plus the parent-owned credential used only by the main process. */
export interface DesktopHostReady {
  readonly url: string
  readonly injections?: readonly unknown[] | undefined
  /** Cookie header for the owned Host; synthesized locally and never received from the renderer. */
  readonly authenticationCookie: string
}

/** The child has exited, but task teardown did not finish successfully. */
export class DesktopHostUncleanExitError extends Error {}

/**
 * A Host failure reported over IPC before the process exited. `message` is what
 * the Host chose to show; `diagnostic` is its complete inspected error, kept
 * separately so a crash report can print it verbatim instead of a string escaped
 * inside another error's properties.
 */
export class DesktopHostFatalError extends Error {
  readonly #diagnostic: string | undefined

  /**
   * @param message - The Host's failure message.
   * @param diagnostic - The Host's inspected error, when the Host supplied one.
   */
  constructor(message: string, diagnostic: string | undefined) {
    super(message)
    this.#diagnostic = diagnostic
  }

  /** The Host's inspected error; a getter so `util.inspect` of this error does not repeat it as an escaped property. */
  get diagnostic(): string | undefined { return this.#diagnostic }
}

/** Launch configuration and Main-process listeners for one Desktop Host. */
export interface DesktopHostProcessOptions {
  /** Loopback inspector port for workspace development. */
  readonly inspectPort?: number | undefined
  /** Environment inherited by the Host and its plugin subprocesses. Defaults to the current process environment. */
  readonly environment?: NodeJS.ProcessEnv
  /** Dependency payload exposed to the profile as `DSH_PRIMARY_RUNTIME`. */
  readonly primaryRuntime?: string
  /** Bundled pnpm entry and Node launcher directory, scoped to package operations. */
  readonly packageManager?: { readonly pnpm: string; readonly nodeBin: string }
  /** Absolute path of the receiver preinstalled by Desktop. */
  readonly frameReceiverPath?: string
  /** Observe owner deployment requests only in local macOS builds. */
  readonly localDeployment?: boolean
  /** Receives the first unexpected child failure, including after readiness. */
  readonly onFailure?: ((error: Error) => void) | undefined
  /** Private credential updates for embedded Platform views. */
  readonly onPlatformSession?: (session: PlatformSession | null) => void
  /** Diagnostic sink; malformed records are ignored without failing the Host. */
  readonly onPluginOperation?: (record: PluginOperationRecord) => void
  /** Feature exchanges attached before the spawned Host sends its first message. */
  readonly channels?: readonly DesktopHostChannel[]
}

/** One Web backend running under the Electron executable in Node mode. */
export class DesktopHostProcess {
  readonly #authentication = new DesktopParentAuthentication()
  private runId: PluginOperationRunId | undefined
  private child: ChildProcess | undefined
  private readyResolve!: (ready: DesktopHostReady) => void
  private readyReject!: (error: Error) => void
  private readonly readyPromise = new Promise<DesktopHostReady>((resolve, reject) => {
    this.readyResolve = resolve
    this.readyReject = reject
  })
  private exitPromise: Promise<void> | undefined
  private stderr = ''
  private failureReported = false
  private stopping = false
  private shutdownCompleted = false
  private deploymentStop: Promise<void> | undefined
  private deploymentFailure: ((error: Error) => void) | undefined
  private nextControlId = 1
  private readonly controlRequests = new Map<number, {
    resolve: (response: DesktopHostControlResponse) => void
    reject: (error: Error) => void
  }>()

  /**
   * @param node - Absolute Electron executable in Node mode.
   * @param runtimeDir - Immutable packages carried by the current application.
   * @param projectDir - Desktop plugin profile and child working directory.
   * @param options - Launch configuration and listeners for this child.
   */
  constructor(
    private readonly node: string,
    private readonly runtimeDir: string,
    private readonly projectDir: string,
    private readonly options: DesktopHostProcessOptions = {},
  ) {}

  /**
   * Start this child once and await its Web application URL.
   * @returns Ready facts supplied by the child after application startup.
   */
  async start(): Promise<DesktopHostReady> {
    if (this.child !== undefined) return this.readyPromise
    const entry = join(this.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
    const { inspectPort, primaryRuntime, packageManager, frameReceiverPath, environment = process.env, channels = [] } = this.options
    const child = spawn(this.node, [
      '--expose-internals',
      ...(inspectPort === undefined ? [] : [`--inspect=127.0.0.1:${String(inspectPort)}`]),
      entry,
      this.runtimeDir,
      this.projectDir,
      // Empty asks the Host for the payload beside its runtime directory, so that layout has one owner.
      primaryRuntime ?? '',
      ...packageManager === undefined ? [] : [packageManager.pnpm, packageManager.nodeBin],
      ...(frameReceiverPath === undefined ? [] : ['--frame-receiver-path', frameReceiverPath]),
      ...this.options.localDeployment ? ['--local-deployment'] : [],
    ], {
      cwd: this.projectDir,
      env: desktopNodeEnvironment(this.node, undefined, environment),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    this.child = child
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-MAX_HOST_DIAGNOSTIC_CHARS) })
    child.stdout?.pipe(process.stdout)
    // Feature channels may request termination for invalid IPC, but must not escalate deployment cleanup.
    const channelChild: DesktopHostChild = {
      pid: child.pid,
      get connected() { return child.connected },
      send: (message, callback) => child.send(message, callback),
      kill: signal => !this.deploymentStop && child.kill(signal),
    }
    const receivers = channels.map(channel => channel.attach(channelChild, {
      fail: (error) => { this.fail(error) },
      stopping: () => this.stopping,
    }))
    child.on('message', (message: unknown) => {
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'plugin-operation') {
        const record = 'record' in message ? parsePluginOperationRecord(message.record) : undefined
        if (record !== undefined && record.runId === this.runId) {
          try { this.options.onPluginOperation?.(record) }
          catch (_error) {
            // Diagnostic persistence cannot invalidate the Host's business IPC channel.
            console.error('desktop plugin operation diagnostic sink failed')
          }
        }
        return
      }
      if (receivers.some(receive => receive(message))) return
      if (!isDesktopHostEvent(message)) {
        // A negative or malformed deployment check must never signal the running Host.
        if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'deployment-check') {
          if ('requestId' in message && typeof message.requestId === 'number') {
            const refused = 'error' in message && typeof message.error === 'string' && Object.keys(message).length === 3
            const code = refused ? 'DESKTOP_DEPLOYMENT_REFUSED' : 'DESKTOP_DEPLOYMENT_IPC'
            this.controlRequests.get(message.requestId)?.reject(new HarnessError('Desktop Host did not confirm the deployment check', code))
          }
          return
        }
        this.fail(new Error('dsh desktop host sent an invalid IPC event'))
        channelChild.kill('SIGTERM')
        return
      }
      if (message.type === 'starting') {
        if (this.runId === undefined && !this.failureReported && !this.stopping) {
          this.runId = message.runId
          void this.#authentication.deliver(child).catch((error: unknown) => {
            this.fail(error instanceof Error ? error : new Error(String(error)))
            channelChild.kill('SIGTERM')
          })
        }
      }
      else if (message.type === 'ready') {
        void this.#authentication.readyCookie().then((authenticationCookie) => {
          if (this.failureReported || this.stopping) return
          this.readyResolve({ url: message.url, injections: message.injections, authenticationCookie })
        }, (error: unknown) => {
          this.fail(error instanceof Error ? error : new Error(String(error)))
          channelChild.kill('SIGTERM')
        })
      }
      else if (message.type === 'platform-session') this.options.onPlatformSession?.(message.session)
      else if (message.type === 'shutdown-complete' || message.type === 'deployment-complete') {
        const expected = this.deploymentStop ? 'deployment-complete' : 'shutdown-complete'
        if (this.stopping && message.type === expected) this.shutdownCompleted = true
        else this.fail(new Error('dsh desktop host acknowledged an unrequested shutdown'))
      }
      else if (message.type === 'fatal') {
        if (this.deploymentStop) {
          const failure = deploymentErrorFields.safeParse(message)
          if (failure.success) this.fail(restoreDeploymentError(failure.data))
          else this.fail(new HarnessError('Invalid deployment failure from Host', 'DESKTOP_DEPLOYMENT_IPC', { cause: failure.error }))
          return
        }
        const error = new DesktopHostFatalError(message.message, message.diagnostic)
        // The Host's typed rejection is rebuilt as the cause, so recovery routes on its name and code as it would in the Host.
        const rejected = parseCredentialsDocumentFailure(message.credentialsDocument)
        if (rejected !== undefined) {
          error.cause = invalidCredentialsDocument(rejected.path, rejected.issue, `credentials-local: the Host rejected the document at ${rejected.path}`)
        }
        this.fail(error)
      }
      else {
        const request = this.controlRequests.get(message.requestId)
        if (message.error === undefined) request?.resolve(message)
        else request?.reject(new Error(message.error))
      }
    })
    child.once('error', (error) => { this.fail(error) })
    this.exitPromise = new Promise<void>((resolve) => {
      child.once('close', (code) => {
        this.deploymentFailure = undefined
        const suffix = this.stderr.trim() === '' ? '' : `: ${this.stderr.trim()}`
        if (code !== 0 && code !== null) this.fail(new Error(`dsh desktop host exited with ${String(code)}${suffix}`))
        else this.fail(new Error(`dsh desktop host stopped${suffix}`))
        resolve()
      })
    })
    return this.readyPromise
  }

  /** PID of the connected Host, absent during teardown or after failure. */
  get pid(): number | undefined {
    if (!this.child?.connected || this.failureReported || this.stopping) return undefined
    return this.child.pid
  }

  /**
   * @param phrase - One pending connection's exact challenge.
   * @param signal - Cancel the Host listener when the connection ends or expires.
   * @returns Completion only for a matching Host reply; rejects on timeout, cancellation or IPC failure.
   */
  async approveDeployment(phrase: string, signal: AbortSignal): Promise<void> {
    const response = await this.control({ type: 'deployment-consent', phrase }, DEPLOYMENT_CONSENT_MS,
      'Deployment consent expired', 'desktop deployment', signal)
    if (response.type !== 'deployment-consent') throw new HarnessError('Unexpected consent response', 'DESKTOP_DEPLOYMENT_IPC')
  }

  /**
   * @param check - Redeem a single grant or verify the running plugin without authorizing shutdown.
   * @param signal - Stop waiting on disconnect; a consumed grant cannot be recovered.
   * @returns Resolves only for this Host's matching acknowledgement.
   */
  async checkDeployment(check: DeploymentCheck, signal: AbortSignal): Promise<void> {
    const response = await this.control({ type: 'deployment-check', check }, DEPLOYMENT_CHECK_MS,
      'Deployment check expired', 'desktop deployment', signal)
    if (response.type !== 'deployment-check') throw new HarnessError('Unexpected deployment response', 'DESKTOP_DEPLOYMENT_IPC')
  }

  /**
   * Inspect active work or lock request admission for update handoff.
   * @param action - Read-only inspection, admission lock, or recovery unlock.
   * @returns Affected work or null when idle. Locking waits briefly for admitted requests before inspection.
   */
  async updateTasks(action: 'inspect' | 'lock' | 'unlock'): Promise<'session' | 'background' | null> {
    const response = await this.control({ type: 'update-tasks', action }, 10_000, 'desktop update: task inspection timed out', 'desktop update')
    if (response.type !== 'update-tasks') throw new Error('desktop update: Host answered with a different control response')
    return response.work
  }

  /**
   * Ask the Host what quitting now would interrupt.
   * @returns Active tasks and armed scheduled reminders; rejects when the Host is unavailable or misses
   * {@link QUIT_INSPECTION_DEADLINE_MS}, and the shell then asks before quitting.
   */
  async inspectQuit(): Promise<DesktopQuitInspection> {
    const response = await this.control({ type: 'quit-inspection' }, QUIT_INSPECTION_DEADLINE_MS, 'desktop quit: inspection timed out', 'desktop quit')
    if (response.type !== 'quit-inspection') throw new Error('desktop quit: Host answered with a different control response')
    return { activeTasks: response.activeTasks, scheduledTasks: response.scheduledTasks }
  }

  /**
   * @param address - Session-scoped file reference.
   * @param signal - preparation cancellation.
   * @returns privately authorized local resource, or null when nonlocal.
   */
  async resolveDragResource(address: string, signal?: AbortSignal): Promise<
    { readonly path: string; readonly sha256: string; readonly size: number } | null
  > {
    const response = await this.control({ type: 'file-drag-resource', address }, 12_000, 'File drag authorization timed out', 'file drag', signal)
    if (response.type !== 'file-drag-resource') throw new Error('Host returned a different control response')
    return response.resource
  }

  private async control(
    request: { readonly type: 'update-tasks'; readonly action: 'inspect' | 'lock' | 'unlock' } | { readonly type: 'quit-inspection' }
      | { readonly type: 'file-drag-resource'; readonly address: string }
      | { readonly type: 'deployment-consent'; readonly phrase: string }
      | { readonly type: 'deployment-check'; readonly check: DeploymentCheck },
    deadlineMs: number, deadlineMessage: string, operation: string, signal?: AbortSignal,
  ): Promise<DesktopHostControlResponse> {
    const child = this.child
    if (child === undefined || !child.connected || this.failureReported || this.stopping) {
      throw new Error(`${operation}: Host is unavailable`)
    }
    signal?.throwIfAborted()
    const requestId = this.nextControlId++
    let timer: ReturnType<typeof setTimeout> | undefined
    const abort = (): void => {
      if (request.type === 'deployment-consent' && child.connected) {
        child.send({ type: 'deployment-cancel', requestId }, (error) => { if (error) console.error('Desktop consent cancellation failed', error) })
      }
      if (request.type === 'file-drag-resource' && child.connected) child.send({ type: 'file-drag-cancel', requestId }, (_error) => {
        // The request still rejects locally if the Host has disconnected.
      })
      const reason: unknown = signal?.reason
      this.controlRequests.get(requestId)?.reject(reason instanceof Error ? reason : new Error(deadlineMessage))
    }
    try {
      return await new Promise<DesktopHostControlResponse>((resolve, reject) => {
        this.controlRequests.set(requestId, { resolve, reject })
        timer = setTimeout(abort, deadlineMs)
        signal?.addEventListener('abort', abort, { once: true })
        child.send({ ...request, requestId }, (error) => { if (error !== null) reject(error) })
      })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      this.controlRequests.delete(requestId)
    }
  }

  /**
   * Require a disposal acknowledgement and a clean Host exit within 60 seconds. Never send a kill signal.
   * @returns The same teardown result for all subsequent stops, including failures and timeouts.
   */
  stopForDeployment(): Promise<void> {
    return this.deploymentStop ??= this.requestDeploymentStop()
  }

  private async requestDeploymentStop(): Promise<void> {
    const child = this.child
    if (!child?.connected || !this.exitPromise || this.failureReported || this.stopping) {
      throw new HarnessError('Desktop Host unavailable for deployment', 'DESKTOP_DEPLOYMENT_IPC')
    }
    this.stopping = true
    this.options.onPlatformSession?.(null)
    const failed = Promise.withResolvers<never>()
    this.deploymentFailure = failed.reject
    const timeout = 60_000
    const deadline = performance.now() + timeout
    child.send({ type: 'deployment-shutdown' }, (error) => { if (error) failed.reject(error) })
    if (!await exitsWithin(Promise.race([this.exitPromise, failed.promise]), timeout) || performance.now() >= deadline) {
      throw new HarnessError('Host shutdown timed out; deployment cancelled', 'DESKTOP_DEPLOYMENT_TIMEOUT')
    }
    this.child = undefined
    if (!this.shutdownCompleted || child.exitCode !== 0 || child.signalCode !== null) {
      throw new DesktopHostUncleanExitError('Desktop Host did not confirm a clean deployment shutdown')
    }
  }

  /**
   * Request teardown and await child exit. Join any deployment stop without escalation.
   * @param requireGraceful - True rejects update handoff after escalation or unsuccessful exit.
   * @returns Completion of owned process teardown. DesktopHostUncleanExitError confirms exit but refuses installation;
   * other failures do not confirm exit.
   */
  async stop(requireGraceful = false): Promise<void> {
    if (this.deploymentStop) return this.deploymentStop
    const child = this.child
    if (child === undefined) return
    this.stopping = true
    this.options.onPlatformSession?.(null)
    if (child.connected) child.send({ type: 'shutdown' }, (error) => { if (error !== null) this.fail(error) })
    const exited = this.exitPromise ?? Promise.resolve()
    const graceful = await exitsWithin(exited, 10_000)
    if (!graceful) child.kill('SIGTERM')
    if (!await exitsWithin(exited, 5_000)) {
      child.kill('SIGKILL')
      if (!await exitsWithin(exited, 5_000)) {
        throw new Error('dsh desktop host did not exit after SIGKILL')
      }
    }
    this.child = undefined
    if (requireGraceful && (!graceful || child.exitCode !== 0 || !this.shutdownCompleted)) {
      // This diagnostic reaches expandable UI; arbitrary plugin stderr can contain credentials.
      throw new DesktopHostUncleanExitError(`desktop update: Host did not complete graceful task teardown (exit ${String(child.exitCode)}, signal ${String(child.signalCode)}, shutdown acknowledged ${String(this.shutdownCompleted)}, graceful deadline exceeded ${String(!graceful)})`)
    }
  }

  private fail(error: Error): void {
    this.deploymentFailure?.(error)
    if (this.runId !== undefined) Object.assign(error, { hostRunId: this.runId })
    this.options.onPlatformSession?.(null)
    this.readyReject(error)
    for (const request of this.controlRequests.values()) request.reject(error)
    this.controlRequests.clear()
    if (!this.failureReported && !this.stopping) {
      this.failureReported = true
      try { this.options.onFailure?.(error) } catch (listenerError) {
        console.error('desktop host failure listener failed', listenerError)
      }
    }
  }
}
