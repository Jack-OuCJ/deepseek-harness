/** The Desktop owns approval. It is valid only on the connection that requested it. */
import { createConnection, type Socket } from 'node:net'
import { z } from 'zod'
import { HarnessError } from '@deepseek-ai/dsh-error'
import {
  DEPLOYMENT_CHECK_MS, DEPLOYMENT_CONSENT_MS, deploymentErrorFields, deploymentPhrase, deploymentTarget, restoreDeploymentError,
} from '../src/deployment-protocol.ts'

const ready = z.object({
  type: z.literal('ready'), pid: z.int().positive(), hostPid: z.int().positive(), port: z.int().min(1).max(65535),
  version: z.string().min(1), commit: deploymentTarget.shape.commit,
})
const challenge = z.object({ type: z.literal('challenge'), phrase: z.string().min(1).max(512).regex(/^[^\p{Cc}]+$/u) })
const rejection = deploymentErrorFields.extend({ type: z.literal('error') }).strict()

interface Connection {
  readonly ready: z.infer<typeof ready>
  authorize(target: { commit: string; digest: string }): Promise<void>
  /** The Host may consume the grant even if the connection fails. Never retry it. */
  authorizeAutomatic(grant: { token: string; operation: string }): Promise<void>
  /** Read-only check of the running Host. The Desktop closes the connection after its reply. */
  verifyPlugin(plugin: { name: string; directory: string; version: string }): Promise<void>
  quit(): Promise<void>
}

async function* replies(socket: Socket) {
  let rest = ''
  socket.setEncoding('utf8')
  for await (const chunk of socket) {
    rest += String(chunk)
    if (rest.length > 8192) throw new Error('Oversized Desktop response')
    const lines = rest.split('\n')
    rest = lines.pop()!
    for (const line of lines) {
      const message: unknown = JSON.parse(line)
      const failure = rejection.safeParse(message)
      if (failure.success) throw restoreDeploymentError(failure.data)
      yield message
    }
  }
  throw new Error('Desktop disconnected before acknowledging deployment')
}

/**
 * Close the private connection on every outcome. No request is retried.
 * @param path - Process-specific socket in the local profile.
 * @param pid - Expected main process.
 * @param action - Runs once after verifying readiness; may only use the connection until it returns.
 * @returns The result of this operation, rejecting on stale identity, refusal or missing acknowledgement.
 */
export async function withDesktop<T>(path: string, pid: number, action: (desktop: Connection) => Promise<T>): Promise<T> {
  const socket = createConnection(path)
  const messages = replies(socket)
  async function read<S extends z.ZodType>(schema: S, timeout: number): Promise<z.output<S>> {
    const deadline = performance.now() + timeout
    const expired = () => new HarnessError('Timed out waiting for Desktop', 'DESKTOP_DEPLOYMENT_TIMEOUT')
    const timer = setTimeout(() => { socket.destroy(expired()) }, timeout)
    try {
      const response = await messages.next()
      if (performance.now() >= deadline) throw expired()
      return schema.parse(response.value)
    } finally { clearTimeout(timer) }
  }
  try {
    socket.write('{"type":"status"}\n')
    const status = await read(ready, 5000)
    if (status.pid !== pid) throw new Error('Desktop process changed')
    return await action({
      ready: status,
      async authorize({ commit, digest }) {
        socket.write(JSON.stringify({ type: 'prepare', commit, digest }) + '\n')
        const { phrase } = await read(challenge, 5000)
        const nonce = phrase.slice(phrase.lastIndexOf(' ') + 1)
        if (phrase !== deploymentPhrase({ commit, digest }, nonce)) {
          throw new HarnessError('Desktop challenge does not match the staged build', 'DESKTOP_DEPLOYMENT_PROTOCOL')
        }
        console.log(`Quitting interrupts active tasks. To install ${commit}, send this exact message in Desktop chat within ${DEPLOYMENT_CONSENT_MS / 60_000} minutes:\n${phrase}`)
        await read(z.object({ type: z.literal('approved') }), DEPLOYMENT_CONSENT_MS)
      },
      async authorizeAutomatic({ token, operation }) {
        socket.write(JSON.stringify({ type: 'automatic', token, operation }) + '\n')
        await read(z.strictObject({ type: z.literal('approved') }), DEPLOYMENT_CHECK_MS)
      },
      async verifyPlugin({ name, directory, version }) {
        socket.write(JSON.stringify({ type: 'verify-plugin', name, directory, version }) + '\n')
        await read(z.strictObject({ type: z.literal('verified') }), DEPLOYMENT_CHECK_MS)
      },
      async quit() {
        socket.write('{"type":"quit"}\n')
        await read(z.strictObject({ type: z.literal('clean') }), 180_000)
      },
    })
  } finally {
    socket.destroy()
  }
}
