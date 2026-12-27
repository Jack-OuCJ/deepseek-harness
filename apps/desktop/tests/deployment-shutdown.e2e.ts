/** Exercise deployment shutdown in the built Host with an isolated Desktop profile. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopHostProcess, DesktopHostUncleanExitError } from '../src/host-process.ts'
import { builtHost, prepareDesktopHome } from './harness.ts'

afterEach(() => { vi.unstubAllEnvs() })

describe.skipIf(!existsSync(builtHost))('built Desktop Host deployment shutdown', () => {
  it.each([
    { handle: 'timer', reject: false, status: 0 },
    { handle: 'socket', reject: false, status: 0 },
    { handle: 'timer', reject: false, status: 42 },
    { handle: 'timer', reject: true, status: 1 },
  ])('exits with a live $handle (disposer rejects: $reject, status: $status)', async ({ handle, reject, status }) => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-deploy-'))
    let host: DesktopHostProcess | undefined
    try {
      const { project, paths } = await prepareDesktopHome(root)
      writeFileSync(join(paths.profile, 'cordis.patch.yml'), `- insert:
    - id: deployment-probe
      name: ./deployment-probe.mjs
`)
      writeFileSync(join(paths.profile, 'deployment-probe.mjs'), `
        import { once } from 'node:events'
        import { writeFile } from 'node:fs/promises'
        import { writeFileSync } from 'node:fs'
        import { connect, createServer } from 'node:net'
        export function apply(ctx) {
          process.once('exit', code => writeFileSync('exit-status', String(code)))
          ctx.effect(() => async () => {
            // Bound the fixture's lifetime on a broken build without keeping it alive ourselves.
            setTimeout(() => process.exit(79), 5000).unref()
            if (${handle === 'socket'}) {
              const server = createServer().listen(0, '127.0.0.1')
              await once(server, 'listening')
              const accepted = once(server, 'connection')
              const client = connect(server.address().port, '127.0.0.1')
              await Promise.all([once(client, 'connect'), accepted])
              server.close()
            } else setInterval(() => {}, 1000)
            await writeFile('disposed', 'complete')
            if (${reject}) throw new Error('private cleanup failure')
            process.exitCode = ${status}
          })
        }
      `)
      host = new DesktopHostProcess(process.execPath, project, paths.profile)
      await host.start()
      const stopped = host.stopForDeployment()
      if (reject) await expect(stopped).rejects.toMatchObject({ message: 'Desktop Host cleanup failed; deployment cancelled' })
      else if (status === 0) await stopped
      else await expect(stopped).rejects.toBeInstanceOf(DesktopHostUncleanExitError)
      expect(readFileSync(join(paths.profile, 'disposed'), 'utf8')).toBe('complete')
      // Main can receive a failure before the child has finished exiting.
      await vi.waitFor(() => { expect(readFileSync(join(paths.profile, 'exit-status'), 'utf8')).toBe(String(status)) })
    } finally {
      try { await host?.stop() } catch (_shutdownFailed) { /* The deployment result is asserted above. */ }
      rmSync(root, { recursive: true, force: true })
    }
  })
})
