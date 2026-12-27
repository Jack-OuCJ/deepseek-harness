/** A local connection must observe each acknowledgement in order. */
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { withDesktop } from '../scripts/macos-deployment-client.ts'

it.skipIf(process.platform === 'win32').for([
  'approved', 'cancelled', 'disconnect', 'wrong pid', 'wrong challenge', 'late clean', 'automatic disconnect', 'failed clean',
])(
  'requires a live approval and clean teardown: %s', async (scenario, { onTestFinished }) => {
    const root = mkdtempSync('/tmp/dsh-client-')
    const path = join(root, 'test.sock')
    const requests: string[] = []
    const automatic = scenario === 'automatic disconnect' || scenario === 'failed clean'
    let time = 0
    if (scenario === 'late clean') {
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
      onTestFinished(() => { clock.mockRestore() })
    }
    const server = createServer((socket) => {
      createInterface({ input: socket }).on('line', (line) => {
        const request = JSON.parse(line) as { type: string }
        requests.push(request.type)
        if (request.type === 'status') {
          socket.write(JSON.stringify({ type: 'ready', pid: scenario === 'wrong pid' ? 99 : 1,
            hostPid: 2, version: '1.0.0', commit: 'a'.repeat(40), port: 4321 }) + '\n')
        } else if (request.type === 'prepare') {
          const digest = scenario === 'wrong challenge' ? '0' : '1'
          const phrase = `确认退出并部署 Local Dev ${'b'.repeat(40)} ${digest.repeat(64)} ${'c'.repeat(32)}`
          socket.write(JSON.stringify({ type: 'challenge', phrase }) + '\n')
          if (scenario === 'cancelled') socket.end('{"type":"error","name":"ConsentError","code":"CONSENT_CANCELLED","message":"cancelled"}\n')
          else socket.write('{"type":"approved"}\n')
        } else if (request.type === 'automatic') {
          socket.write('{"type":"approved"}\n')
        } else if (scenario === 'failed clean') {
          socket.end('{"type":"clean","error":"cleanup failed"}\n')
        } else {
          time = 180_000
          const disconnected = scenario === 'disconnect' || scenario === 'automatic disconnect'
          socket.end(disconnected ? '' : '{"type":"clean"}\n')
        }
      })
    })
    onTestFinished(async () => {
      await new Promise<void>(resolve => server.close(() => { resolve() }))
      rmSync(root, { recursive: true, force: true })
    })
    server.listen(path)
    await once(server, 'listening')
    const approved = vi.fn()
    const operation = withDesktop(path, 1, async (desktop) => {
      if (automatic) await desktop.authorizeAutomatic({ token: 'b'.repeat(64), operation: 'restart' })
      else await desktop.authorize({ commit: 'b'.repeat(40), digest: '1'.repeat(64) })
      approved()
      await desktop.quit()
    })
    if (scenario === 'approved') await expect(operation).resolves.toBeUndefined()
    else if (scenario === 'cancelled') await expect(operation).rejects.toMatchObject({ name: 'ConsentError', code: 'CONSENT_CANCELLED' })
    else if (scenario === 'late clean') await expect(operation).rejects.toMatchObject({ code: 'DESKTOP_DEPLOYMENT_TIMEOUT' })
    else await expect(operation).rejects.toThrow()
    if (scenario === 'cancelled' || scenario === 'wrong pid' || scenario === 'wrong challenge') {
      expect(approved).not.toHaveBeenCalled()
      expect(requests).not.toContain('quit')
    } else expect(requests).toEqual(['status', automatic ? 'automatic' : 'prepare', 'quit'])
  },
)
