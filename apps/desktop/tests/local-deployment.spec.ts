import { once } from 'node:events'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { deploymentSocket, startLocalDeployment } from '../src/local-deployment.ts'
import { withDesktop } from '../scripts/macos-deployment-client.ts'
import { HarnessError } from '@deepseek-ai/dsh-error'

const commit = 'a'.repeat(40)
const target = { type: 'prepare', commit: 'b'.repeat(40), digest: 'c'.repeat(64) }

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'ld-'))
  onTestFinished(async () => { await rm(home, { recursive: true, force: true }) })
  const path = deploymentSocket(home, process.pid)
  const approved = Promise.withResolvers<undefined>()
  const cleaned = Promise.withResolvers<undefined>()
  const approve = vi.fn((_phrase: string, _signal: AbortSignal) => approved.promise)
  const check = vi.fn((_check: object, _signal: AbortSignal) => approved.promise)
  const host = { hostPid: 101, port: 23817, approve, check }
  const quit = vi.fn(() => cleaned.promise)
  const exited = Promise.withResolvers<undefined>()
  const server = await startLocalDeployment({ home, version: '1.0.0', commit, host: () => host, quit, exit() { exited.resolve(undefined) } })
  onTestFinished(async () => { await server.close() })
  const client = async () => {
    const socket = connect(path)
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]()
    onTestFinished(() => { socket.destroy() })
    const read = async (): Promise<{ type: string; phrase?: string; message?: string }> => {
      const line = await lines.next()
      if (line.done) throw new Error('Connection closed without a reply')
      return JSON.parse(line.value) as { type: string; phrase?: string }
    }
    const send = (request: object) => { socket.write(`${JSON.stringify(request)}\n`) }
    send({ type: 'status' })
    expect(await read()).toEqual({ type: 'ready', pid: process.pid, hostPid: host.hostPid, version: '1.0.0', commit, port: host.port })
    return { socket, send, read }
  }
  return { path, client, approve, approved, quit, cleaned, exited, server, host }
}

// Windows named pipes do not implement the macOS Unix socket permission model.
describe.skipIf(process.platform === 'win32')('Local Dev deployment', () => {
  it.each([
    { type: 'quit' },
    { type: 'prepare', commit: 'ABCD', digest: target.digest },
    { ...target, digest: 'd'.repeat(63) },
    { ...target, approved: true },
    { type: 'automatic', token: 'f'.repeat(63), operation: 'restart' },
    { type: 'automatic', token: 'f'.repeat(64), operation: `app:${'A'.repeat(40)}` },
    { type: 'automatic', token: 'f'.repeat(64), operation: `plugin:../tools:${commit}` },
    { type: 'automatic', token: 'f'.repeat(64), operation: 'restart', approved: true },
    { type: 'verify-plugin', name: 'tools', directory: 'relative', version: '1.0.0' },
  ])('refuses malformed or preauthorized requests: %j', async (request) => {
    const f = await fixture()
    const client = await f.client()
    f.approved.resolve(undefined)
    client.send(request)
    expect((await client.read()).type).toBe('error')
    expect(f.approve).not.toHaveBeenCalled()
    expect(f.host.check).not.toHaveBeenCalled()
    expect(f.quit).not.toHaveBeenCalled()
  })

  it('exchanges an automatic grant for one clean shutdown on the same connection', async () => {
    const f = await fixture()
    const grant = { token: 'a'.repeat(64), operation: `app:${target.commit}` }
    f.approved.resolve(undefined)
    await withDesktop(f.path, process.pid, async (desktop) => {
      await desktop.authorizeAutomatic(grant)
      expect(f.host.check).toHaveBeenCalledWith({ type: 'automatic', ...grant }, expect.any(AbortSignal))
      expect(f.approve).not.toHaveBeenCalled()
      const outsider = await f.client()
      outsider.send({ type: 'quit' })
      expect((await outsider.read()).type).toBe('error')
      expect(f.quit).not.toHaveBeenCalled()
      f.cleaned.resolve(undefined)
      await desktop.quit()
    })
    await f.exited.promise
    expect(f.quit).toHaveBeenCalledOnce()
  })

  it('rejects a second request while a grant is pending and ignores a late approval', async () => {
    const f = await fixture()
    const checking = Promise.withResolvers<AbortSignal>()
    f.host.check.mockImplementationOnce((_request, signal) => {
      checking.resolve(signal)
      return f.approved.promise
    })
    const first = await f.client()
    const automatic = { type: 'automatic', token: 'f'.repeat(64), operation: 'restart' }
    first.send(automatic)
    const signal = await checking.promise
    const second = await f.client()
    second.send(target)
    expect((await second.read()).type).toBe('error')
    first.send(automatic)
    expect((await first.read()).type).toBe('error')
    expect(signal.aborted).toBe(true)
    f.approved.resolve(undefined)
    expect(f.host.check).toHaveBeenCalledOnce()
    expect(f.approve).not.toHaveBeenCalled()
    expect(f.quit).not.toHaveBeenCalled()
  })

  it('keeps a Host refusal private and never falls back to a challenge for another target', async () => {
    const f = await fixture()
    const grant = { token: 'a'.repeat(64), operation: `app:${commit}` }
    f.host.check.mockRejectedValueOnce(new Error(`wrong operation for ${grant.token}`))
    const result = withDesktop(f.path, process.pid, desktop => desktop.authorizeAutomatic(grant))
    await expect(result).rejects.toMatchObject({ code: 'DESKTOP_DEPLOYMENT_REFUSED', message: 'Deployment consent failed.' })
    expect(f.host.check).toHaveBeenCalledWith({ type: 'automatic', ...grant }, expect.any(AbortSignal))
    expect(f.approve).not.toHaveBeenCalled()
    expect(f.quit).not.toHaveBeenCalled()
  })

  it('verifies the loaded plugin without granting shutdown authority', async () => {
    const f = await fixture()
    const plugin = { name: 'local-tools', directory: '/tmp/plugins/local-tools', version: '1.2.3' }
    f.approved.resolve(undefined)
    await withDesktop(f.path, process.pid, async (desktop) => {
      await desktop.verifyPlugin(plugin)
      expect(f.host.check).toHaveBeenCalledWith({ type: 'verify-plugin', ...plugin }, expect.any(AbortSignal))
      await expect(desktop.quit()).rejects.toThrow()
    })
    expect(f.quit).not.toHaveBeenCalled()
  })

  it.each([299_999, 300_000])('keeps the five-minute backup window for automatic requests: %i ms', async (elapsed) => {
    const f = await fixture()
    const client = await f.client()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
    try {
      f.approved.resolve(undefined)
      client.send({ type: 'automatic', token: 'a'.repeat(64), operation: `plugin:tools:${commit}` })
      expect(await client.read()).toEqual({ type: 'approved' })
      clock.mockReturnValue(100 + elapsed)
      f.cleaned.resolve(undefined)
      client.send({ type: 'quit' })
      if (elapsed === 300_000) {
        expect((await client.read()).type).toBe('error')
        expect(f.quit).not.toHaveBeenCalled()
      } else {
        expect(await client.read()).toEqual({ type: 'clean' })
        await f.exited.promise
      }
    } finally { clock.mockRestore() }
  })

  it.each(['waiting', 'approved'] as const)('expires %s consent even when the deadline timer has not run', async (phase) => {
    const f = await fixture()
    const client = await f.client()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
    try {
      client.send(target)
      expect((await client.read()).type).toBe('challenge')
      if (phase === 'approved') {
        f.approved.resolve(undefined)
        expect((await client.read()).type).toBe('approved')
        clock.mockReturnValue(300_100)
        client.send({ type: 'quit' })
      } else {
        clock.mockReturnValue(600_100)
        f.approved.resolve(undefined)
      }
      expect((await client.read()).type).toBe('error')
      expect(f.quit).not.toHaveBeenCalled()
    } finally { clock.mockRestore() }
  })

  it('loses the challenge on disconnect and ignores a late match for the previous connection', async () => {
    const f = await fixture()
    const previous = Promise.withResolvers<undefined>()
    f.approve.mockReturnValueOnce(previous.promise)
    const first = await f.client()
    first.send(target)
    const original = await first.read()
    const signal = f.approve.mock.calls[0]![1]
    const cancelled = once(signal, 'abort')
    first.socket.destroy()
    await cancelled
    const second = await f.client()
    second.send(target)
    const next = await second.read()
    expect(next.type).toBe('challenge')
    expect(next.phrase).not.toBe(original.phrase)
    previous.resolve(undefined)
    second.send({ type: 'quit' })
    expect((await second.read()).type).toBe('error')
    expect(f.quit).not.toHaveBeenCalled()
  })

  it('refuses to stop a replacement Host with the old approval', async () => {
    const f = await fixture()
    const client = await f.client()
    client.send(target)
    await client.read()
    f.approved.resolve(undefined)
    expect((await client.read()).type).toBe('approved')
    ++f.host.hostPid
    client.send({ type: 'quit' })
    expect((await client.read()).type).toBe('error')
    expect(f.quit).not.toHaveBeenCalled()
  })

  it('reports only explicit Host startup as retryable to the deployment client', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ld-'))
    onTestFinished(async () => { await rm(home, { recursive: true, force: true }) })
    let starting = true
    const service = await startLocalDeployment({ home, version: '1', commit, host: () => starting ? 'starting' : undefined,
      quit: async () => {}, exit() {} })
    onTestFinished(() => service.close())
    const status = () => withDesktop(deploymentSocket(home, process.pid), process.pid, async connection => connection.ready)
    await expect(status()).rejects.toMatchObject({ code: 'DESKTOP_DEPLOYMENT_NOT_READY' })
    starting = false
    await expect(status()).rejects.toMatchObject({ code: 'DESKTOP_DEPLOYMENT_REFUSED' })
  })

  it.each([
    ['FIXTURE_CLEANUP_FAILED', 'Desktop cleanup failed'],
    ['DESKTOP_DEPLOYMENT_TIMEOUT', 'Host shutdown timed out'],
  ])('reports %s instead of clean without exposing private diagnostics', async (code, reason) => {
    const f = await fixture()
    const client = await f.client()
    client.send(target)
    await client.read()
    f.approved.resolve(undefined)
    expect((await client.read()).type).toBe('approved')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      client.send({ type: 'quit' })
      await vi.waitFor(() => { expect(f.quit).toHaveBeenCalledOnce() })
      const error = new HarnessError('fixture private diagnostic', code)
      error.name = 'FixtureCleanupError'
      f.cleaned.reject(error)
      const reply = await client.read()
      expect(reply).toMatchObject({ type: 'error', name: 'FixtureCleanupError', code })
      expect(reply.message).toContain(reason)
      expect(JSON.stringify(reply)).not.toContain('fixture private diagnostic')
      await f.exited.promise
    } finally { logged.mockRestore() }
  })

  it('binds consent to one connection and emits clean only after shutdown settles', async () => {
    const f = await fixture()
    expect((await lstat(dirname(f.path))).mode & 0o777).toBe(0o700)
    const controller = await f.client()
    controller.send(target)
    const challenge = await controller.read()
    expect(challenge.type).toBe('challenge')
    expect(challenge.phrase).toMatch(new RegExp(`${target.commit} ${target.digest} [0-9a-f]{32}$`))
    expect(f.approve).toHaveBeenCalledWith(challenge.phrase, expect.any(AbortSignal))
    const competing = await f.client()
    competing.send(target)
    expect((await competing.read()).type).toBe('error')
    f.approved.resolve(undefined)
    expect(await controller.read()).toEqual({ type: 'approved' })
    const outsider = await f.client()
    outsider.send({ type: 'quit' })
    expect((await outsider.read()).type).toBe('error')
    expect(f.quit).not.toHaveBeenCalled()
    const done = once(controller.socket, 'end')
    controller.send({ type: 'quit' })
    await vi.waitFor(() => { expect(f.quit).toHaveBeenCalledOnce() })
    f.cleaned.resolve(undefined)
    expect(await controller.read()).toEqual({ type: 'clean' })
    await done
    await f.exited.promise
  })
})
