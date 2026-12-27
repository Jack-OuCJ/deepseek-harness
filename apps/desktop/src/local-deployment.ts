/** Process-private Local Dev maintenance channel shared with the macOS deployment assistant. */
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import {
  DEPLOYMENT_CHECK_MS, DEPLOYMENT_CONSENT_MS, type DeploymentCheck, deploymentChecks,
  deploymentErrorFields, deploymentPhrase, deploymentTarget,
} from './deployment-protocol.ts'

const requestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('status') }),
  deploymentTarget.extend({ type: z.literal('prepare') }),
  ...deploymentChecks,
  z.strictObject({ type: z.literal('quit') }),
])

interface DeploymentHost {
  hostPid: number
  port: number
  approve(phrase: string, signal: AbortSignal): Promise<void>
  check(request: DeploymentCheck, signal: AbortSignal): Promise<void>
}

interface DeploymentOptions {
  home: string
  version: string
  commit: string
  /** Only startup is retryable. Absence refuses a competing quit, update or unusable Host. */
  host(): DeploymentHost | 'starting' | undefined
  /** Begin a non-escalating shutdown synchronously. Reject unless all cleanup succeeds. */
  quit(): Promise<void>
  /** Let Electron quit after the reply is flushed or the connection has closed. */
  exit(): void
}

/**
 * @param home - Resolved DSH home.
 * @param pid - Electron Main process serving the connection.
 * @returns The per-process Unix socket inside the owner's private directory.
 */
export function deploymentSocket(home: string, pid: number): string {
  const path = join(home, 'deploy', `${pid}.sock`)
  // Darwin's sockaddr_un has 104 bytes including the terminating NUL. Node can silently truncate it.
  return z.string().refine(value => Buffer.byteLength(value) < 104, 'Deployment socket path is too long').parse(path)
}

async function checkDirectory(path: string, forbidden: number): Promise<void> {
  const stat = await lstat(path)
  z.object({ uid: z.literal(process.getuid?.()), directory: z.literal(true), unsafe: z.literal(0) })
    .parse({ uid: stat.uid, directory: stat.isDirectory(), unsafe: stat.mode & forbidden })
}

function line(value: object): string { return `${JSON.stringify(value)}\n` }

// Keep error identity but never export a plugin's raw message, stack, or cause.
function rejection(code: string, message: string, cause?: unknown) {
  const failure = deploymentErrorFields.safeParse({
    name: cause instanceof HarnessError ? cause.name : 'DesktopDeploymentError',
    code: cause instanceof HarnessError ? cause.code : code,
    message,
  })
  if (failure.success) return { type: 'error', ...failure.data }
  return { type: 'error', name: 'DesktopDeploymentError', code, message }
}

/**
 * Start one bounded, single-use consent exchange per deployment. No state survives a client disconnect.
 * @param options - In-memory build identity and the owning Electron lifecycle.
 * @returns A cancellation hook for competing quit requests and an idempotent server disposer.
 * @throws If the private socket cannot be created safely. Never replaces an existing socket.
 */
export async function startLocalDeployment(options: DeploymentOptions): Promise<{ cancel(): void; close(): Promise<void> }> {
  const path = deploymentSocket(options.home, process.pid)
  await checkDirectory(options.home, 0o022)
  await mkdir(dirname(path), { mode: 0o700, recursive: true })
  await checkDirectory(dirname(path), 0o077)
  const clients = new Set<Socket>()
  let pending: Socket | undefined
  let closing: Promise<void> | undefined
  let quitting = false
  const cancel = (): void => { pending?.destroy() }
  const close = (): Promise<void> => closing ??= new Promise<void>((resolve, reject) => {
    for (const client of clients) client.destroy()
    server.close((error) => { if (error) reject(error); else resolve() })
  })

  const shutdown = async (socket: Socket): Promise<void> => {
    quitting = true
    let reply: object
    try {
      await options.quit()
      reply = { type: 'clean' }
    } catch (error) {
      console.error('Desktop cleanup failed; deployment cancelled', error)
      const reason = error instanceof HarnessError && error.code === 'DESKTOP_DEPLOYMENT_TIMEOUT'
        ? 'Host shutdown timed out. Installation stopped; check for a remaining Desktop Host before retrying.'
        : 'Desktop cleanup failed. Do not install; check the application logs.'
      reply = rejection('DESKTOP_DEPLOYMENT_CLEANUP', reason, error)
    }
    if (!socket.destroyed) {
      await new Promise<void>((resolve) => {
        socket.once('close', resolve)
        socket.end(line(reply), resolve)
      })
    }
    await close()
    options.exit()
  }

  const server = createServer((socket) => {
    clients.add(socket)
    const consent = new AbortController()
    let phase: 'connected' | 'ready' | 'waiting' | 'approved' | 'done' = 'connected'
    let hostPid: number | undefined
    let deadline: number
    let timer: NodeJS.Timeout
    const release = (): void => {
      phase = 'done'
      clearTimeout(timer)
      if (pending === socket) pending = undefined
      consent.abort()
    }
    const fail = (failure = rejection('DESKTOP_DEPLOYMENT_REFUSED', 'Deployment unavailable, expired or out of sequence. Start a new request.')): void => {
      if (phase === 'done') return
      release()
      socket.end(line(failure), () => socket.destroy())
    }
    const expireAfter = (ms: number): void => {
      clearTimeout(timer)
      deadline = Date.now() + ms
      timer = setTimeout(() => { fail() }, ms)
    }
    socket.on('error', () => socket.destroy())
    socket.once('end', release)
    socket.once('close', () => { release(); clients.delete(socket) })
    expireAfter(60_000)
    const receive = (input: string): void => {
      const request = requestSchema.parse(JSON.parse(input))
      const host = options.host()
      if (!host || quitting || Date.now() >= deadline) { fail(); return }
      if (host === 'starting') {
        if (phase === 'connected' && request.type === 'status') fail(rejection('DESKTOP_DEPLOYMENT_NOT_READY', 'Desktop Host is starting.'))
        else fail()
        return
      }
      if (hostPid !== undefined && hostPid !== host.hostPid) { fail(); return }
      if (phase === 'connected' && request.type === 'status') {
        hostPid = host.hostPid
        phase = 'ready'
        socket.write(line({ type: 'ready', pid: process.pid, hostPid, port: host.port, version: options.version, commit: options.commit }))
        return
      }
      if (phase === 'ready' && !pending && (request.type === 'prepare' || request.type === 'automatic' || request.type === 'verify-plugin')) {
        pending = socket
        phase = 'waiting'
        let result: Promise<void>
        if (request.type === 'prepare') {
          expireAfter(DEPLOYMENT_CONSENT_MS)
          const phrase = deploymentPhrase(request, randomBytes(16).toString('hex'))
          result = host.approve(phrase, consent.signal)
          socket.write(line({ type: 'challenge', phrase }))
        } else {
          expireAfter(DEPLOYMENT_CHECK_MS)
          result = host.check(request, consent.signal)
        }
        void result.then(() => {
          const owner = options.host()
          if (phase !== 'waiting' || socket.destroyed || !owner || owner === 'starting' || owner.hostPid !== hostPid || Date.now() >= deadline) {
            fail(); return
          }
          if (request.type === 'verify-plugin') {
            release()
            socket.end(line({ type: 'verified' }), () => socket.destroy())
            return
          }
          phase = 'approved'
          expireAfter(300_000)
          socket.write(line({ type: 'approved' }))
        }).catch((error: unknown) => {
          const message = request.type === 'verify-plugin' ? 'Loaded plugin verification failed.' : 'Deployment consent failed.'
          fail(rejection('DESKTOP_DEPLOYMENT_REFUSED', message, error))
        })
        return
      }
      if (phase === 'approved' && pending === socket && request.type === 'quit') {
        release()
        void shutdown(socket).catch((error: unknown) => { console.error('Desktop deployment handoff failed', error) })
        return
      }
      fail()
    }
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      if (phase === 'done' || socket.destroyed) return
      buffer += chunk
      if (buffer.length > 1024) { fail(); return }
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      try {
        for (const input of lines) receive(input)
      } catch { fail() }
    })
  })
  server.maxConnections = 16
  server.listen(path)
  await once(server, 'listening')
  server.on('error', (error) => {
    console.error('Desktop deployment socket failed', error)
    void close().catch(console.error)
  })
  return { cancel, close }
}
