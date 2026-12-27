/** Real handshake, backup and atomic exchange; no installed application or system launch. */
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { deploymentSocket, startLocalDeployment } from '../src/local-deployment.ts'
import { deployLocal } from '../scripts/deploy-macos-local.ts'
import { repairMovedCommand } from '../scripts/macos-local-command.ts'
import { inspectBundle } from '../scripts/macos-deployment-bundle.ts'
import * as runtime from '../scripts/macos-deployment-runtime.ts'
import { readDesktopBuildCommit } from '../scripts/desktop-build-commit.mjs'
import { executable, writeApp } from './fixtures/local-bundle.ts'

vi.mock('../scripts/desktop-build-commit.mjs', () => ({ readDesktopBuildCommit: vi.fn() }))
vi.mock('../scripts/macos-local-command.ts', () => ({ repairMovedCommand: vi.fn() }))
vi.mock('../scripts/macos-deployment-runtime.ts', () => ({
  runningPid: vi.fn(), waitForExit: vi.fn(), reopen: vi.fn(), verifyHost: vi.fn(),
}))
afterEach(() => { vi.resetAllMocks() })

it.skipIf(process.platform !== 'darwin').for(['loaded', 'modified', 'changed after launch', 'wrong module', 'failed launch', 'CLI restored',
  'CLI failed', 'CLI stale manifest', 'CLI stale lock', 'external link', 'external manifest', 'external lock',
  'external writer', 'link replaced', 'app changed', 'old changed'])(
  'switches a prepared local plugin only after shutdown and checks the running Host: %s', async (scenario, { onTestFinished }) => {
    const home = realpathSync(mkdtempSync('/tmp/dsh-plug-'))
    onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
    const app = join(home, 'olumi.app')
    const record = join(home, 'record')
    const profile = join(home, 'profiles/desktop')
    const link = join(profile, 'node_modules/fixture')
    const old = join(home, 'old')
    const commit = 'b'.repeat(40)
    const directory = join(home, `releases/fixture-${commit}`)
    const cli = join(app, 'Contents/Resources/runtime/cli/bin')
    await writeApp(app, 'a'.repeat(40))
    for (const dir of [record, cli, directory, old, join(profile, 'node_modules')]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const dir of [old, directory]) writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }))
    symlinkSync(old, link)
    const manifest = (path: string) => JSON.stringify({ dependencies: { fixture: `link:${path}` }, dsh: { profile: { bundles: ['fixture'] } } })
    const lock = (path: string) => `importers:\n  .:\n    dependencies:\n      fixture:\n        specifier: link:${path}\n        version: link:${relative(profile, path)}\n`
    const file = join(profile, 'package.json')
    const lockfile = join(profile, 'pnpm-lock.yaml')
    const calls = join(home, 'calls')
    writeFileSync(file, manifest(old))
    if (scenario !== 'loaded') writeFileSync(lockfile, lock(old))
    writeFileSync(join(cli, 'dsh'), `#!/bin/bash
set -eu
[[ "$1 $2 $3 $4" == 'plugin --profile desktop add' ]]
path="\${5#fixture@link:}"
echo "$path" >> '${calls}'
if [[ "$path" == '${directory}' ]]; then
  /bin/ln -sfn "$path" '${link}'
  [[ '${scenario}' == 'CLI stale manifest' ]] || printf %s '${manifest(directory)}' > '${file}'
  [[ '${scenario}' == 'CLI stale lock' ]] || printf %s '${lock(directory)}' > '${lockfile}'
  [[ '${scenario}' != 'CLI failed' ]] || exit 1
  [[ '${scenario}' == 'CLI restored' ]] || exit 0
fi
/bin/ln -sfn '${old}' '${link}'
printf %s '${manifest(old)}' > '${file}'
printf %s '${lock(old)}' > '${lockfile}'
[[ "$path" == '${old}' ]]
`, { mode: 0o700 })
    vi.mocked(readDesktopBuildCommit).mockReturnValue({ commit, dirty: false })
    vi.mocked(runtime.runningPid).mockReturnValue(process.pid)
    const quit = vi.fn(async () => { expect(realpathSync(link)).toBe(old) })
    const grant = { operation: `plugin:fixture:${commit}`, token: 'c'.repeat(64) }
    const service = await startLocalDeployment({ home, version: '1.2.3', commit: 'a'.repeat(40), quit, exit() {},
      host: () => ({ hostPid: process.pid, port: 1234, approve: async () => { throw new Error('manual') }, check: async (request) => {
        expect(request).toEqual({ type: 'automatic', ...grant })
        if (scenario === 'modified') writeFileSync(join(directory, 'changed.js'), 'changed')
      } }),
    })
    onTestFinished(() => service.close())
    vi.mocked(runtime.waitForExit).mockImplementation(async () => { vi.mocked(runtime.runningPid).mockReturnValue(undefined) })
    const pid = process.pid + 1
    const next = createServer(socket => socket.once('data', () => {
      socket.write(JSON.stringify({ type: 'ready', pid, hostPid: pid + 1, version: '1.2.3', commit: 'a'.repeat(40), port: 1234 }) + '\n')
      socket.once('data', (data) => {
        expect(JSON.parse(data.toString())).toEqual({ type: 'verify-plugin', name: 'fixture', directory, version: '1.0.0' })
        if (scenario === 'changed after launch') writeFileSync(executable(app), 'changed')
        socket.end(scenario === 'wrong module' ? '{"type":"error"}\n' : '{"type":"verified"}\n')
      })
    }))
    onTestFinished(async () => { if (next.listening) await next[Symbol.asyncDispose]() })
    vi.mocked(runtime.reopen).mockImplementation(async () => {
      expect(realpathSync(link)).toBe(directory)
      if (scenario === 'external link' || scenario === 'link replaced') {
        unlinkSync(link)
        symlinkSync(scenario === 'external link' ? record : directory, link)
      }
      if (scenario === 'external manifest') writeFileSync(file, `${manifest(directory)}\n`)
      if (scenario === 'external lock') writeFileSync(lockfile, `${lock(directory)}# external\n`)
      if (scenario === 'external writer') writeFileSync(`${file}.lock`, `${process.pid}\n`)
      if (scenario === 'app changed') writeFileSync(executable(app), 'changed')
      if (scenario === 'old changed') writeFileSync(join(old, 'index.js'), 'changed')
      if (!['loaded', 'wrong module', 'changed after launch'].includes(scenario)) throw new Error('launch failed')
      vi.mocked(runtime.runningPid).mockReturnValue(pid)
      next.listen(deploymentSocket(home, pid))
      await once(next, 'listening')
      return pid
    })
    const result = deployLocal({ home, applications: home, record, databases: [], grant, commandDestination: join(home, 'bin/dsh') })
    const restored = ['failed launch', 'CLI restored'].includes(scenario)
    if (scenario === 'loaded') await result
    else if (scenario === 'modified') await expect(result).rejects.toThrow(/changed during deployment/u)
    else if (restored) await expect(result).rejects.toThrow(/previous link verified in place/u)
    else await expect(result).rejects.toThrow(/recovery unconfirmed/u)
    expect(existsSync(join(record, 'success.json'))).toBe(scenario === 'loaded')
    expect(quit).toHaveBeenCalledTimes(scenario === 'modified' ? 0 : 1)
    expect(runtime.reopen).toHaveBeenCalledTimes(scenario.startsWith('CLI') || scenario === 'modified' ? 0 : 1)
    if (scenario === 'modified') expect(existsSync(calls)).toBe(false)
    else expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(scenario === 'failed launch' ? [directory, old] : [directory])
    const expected = restored || scenario === 'modified' ? old : directory
    expect(realpathSync(link)).toBe(scenario === 'external link' ? record : expected)
    const expectedManifest = manifest(scenario === 'CLI stale manifest' ? old : expected)
    const expectedLock = lock(scenario === 'CLI stale lock' ? old : expected)
    expect(readFileSync(file, 'utf8')).toBe(expectedManifest + (scenario === 'external manifest' ? '\n' : ''))
    expect(readFileSync(lockfile, 'utf8')).toBe(expectedLock + (scenario === 'external lock' ? '# external\n' : ''))
  },
)

it.skipIf(process.platform !== 'darwin').for(['automatic', 'restart', 'forged', 'wrong target',
  'success', 'legacy', 'conflict', 'denied', 'bad backup', 'changed build', 'cleanup error', 'timeout', 'wrong version',
  'permanent error', 'starting', 'late ready', 'checkout changed after exit'])(
  'deploys only after the old process confirms cleanup: %s', async (scenario, { onTestFinished }) => {
    const home = mkdtempSync('/tmp/dsh-flow-')
    onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
    const record = join(home, 'run')
    mkdirSync(record, { mode: 0o700 })
    const destination = join(home, 'olumi.app')
    const legacy = join(home, 'DeepSeek Harness Local Dev.app')
    const migrating = scenario === 'legacy' || scenario === 'wrong version'
    const app = migrating ? legacy : destination
    const source = join(home, 'Pending.app')
    const db = join(home, 'data.db')
    const previous = 'a'.repeat(40)
    const restart = scenario === 'restart'
    const commit = restart ? previous : 'b'.repeat(40)
    const token = 'c'.repeat(64)
    const operation = restart ? 'restart' : `app:${commit}`
    const automatic = ['automatic', 'restart', 'forged', 'wrong target'].includes(scenario)
    const grant = { operation: scenario === 'wrong target' ? `app:${previous}` : operation, token }
    await writeApp(app, previous)
    if (scenario === 'conflict') await writeApp(legacy, previous)
    if (!restart) await writeApp(source, commit)
    if (scenario === 'bad backup') writeFileSync(db, 'not a database')
    else {
      const writer = new DatabaseSync(db)
      try { writer.exec('CREATE TABLE items (n INTEGER)') } finally { writer.close() }
    }
    const original = readFileSync(db)
    vi.mocked(readDesktopBuildCommit).mockReturnValue({ commit, dirty: false })
    vi.mocked(runtime.runningPid).mockReturnValue(process.pid)
    const quit = vi.fn(async () => {
      expect(existsSync(join(record, 'backup', 'manifest.json'))).toBe(true)
      if (scenario === 'cleanup error') throw new Error('cleanup failed')
    })
    const check = vi.fn(async (request: object) => {
      expect(request).toEqual({ type: 'automatic', operation, token })
      if (scenario === 'forged') throw new Error('refused')
    })
    const service = await startLocalDeployment({
      home, commit: previous, version: '1.2.3', quit, exit: () => {},
      host: () => ({ hostPid: process.pid, port: 4321, check, approve: async () => {
        if (automatic) throw new Error('Unexpected second challenge')
        if (scenario === 'denied') throw new Error('no consent')
        if (scenario === 'changed build') writeFileSync(executable(source), 'changed')
      } }),
    })
    onTestFinished(() => service.close())
    vi.mocked(runtime.waitForExit).mockImplementation(async () => {
      if (scenario === 'timeout') throw new Error('timeout')
      if (scenario === 'checkout changed after exit') vi.mocked(readDesktopBuildCommit).mockReturnValue({ commit, dirty: true })
      vi.mocked(runtime.runningPid).mockReturnValue(undefined)
    })
    const pid = process.pid + 1
    const version = scenario === 'wrong version' ? '2.0.0' : '1.2.3'
    let time = 0
    let attempts = 0
    const next = createServer(socket => socket.once('data', () => {
      ++attempts
      if (attempts === 1 && (scenario === 'permanent error' || scenario === 'starting')) {
        const code = scenario === 'starting' ? 'DESKTOP_DEPLOYMENT_NOT_READY' : 'DESKTOP_DEPLOYMENT_REFUSED'
        socket.end(JSON.stringify({ type: 'error', name: 'DesktopDeploymentError', code, message: 'Host unavailable' }) + '\n')
        return
      }
      time = 150_000
      socket.end(JSON.stringify({ type: 'ready', pid, hostPid: pid + 1, version, commit, port: 1234 }) + '\n')
    }))
    onTestFinished(async () => { await next[Symbol.asyncDispose]() })
    vi.mocked(runtime.reopen).mockImplementation(async (path) => {
      expect(path).toBe(destination)
      expect(inspectBundle(path).commit).toBe(commit)
      vi.mocked(runtime.runningPid).mockReturnValue(pid)
      next.listen(deploymentSocket(home, pid))
      await once(next, 'listening')
      if (scenario === 'late ready') {
        const clock = vi.spyOn(performance, 'now').mockImplementation(() => time)
        onTestFinished(() => { clock.mockRestore() })
        vi.mocked(runtime.runningPid).mockImplementation(() => { time = 149_900; return pid })
      }
      return pid
    })
    const commandDestination = join(home, 'bin', 'dsh')
    const input = { home, record, applications: home, commandDestination, databases: [db] }
    const update = { ...input, source, ...automatic ? { grant } : {} }
    const result = deployLocal(restart ? { ...input, grant } : update)
    const receipt = join(record, 'success.json')
    if (scenario === 'success' || scenario === 'legacy' || scenario === 'starting' || scenario === 'automatic' || restart) {
      await result
      expect(runtime.waitForExit).toHaveBeenCalledWith(app, process.pid)
      expect(runtime.verifyHost).toHaveBeenCalledWith(app, expect.objectContaining({ pid: process.pid }))
      expect(runtime.reopen).toHaveBeenCalledWith(destination, process.pid)
      expect(existsSync(legacy)).toBe(false)
      expect(attempts).toBe(scenario === 'starting' ? 2 : 1)
      if (restart) expect(readDesktopBuildCommit).not.toHaveBeenCalled()
      else expect(readDesktopBuildCommit).toHaveBeenCalledWith(expect.any(String), 30_000)
      expect(check).toHaveBeenCalledTimes(automatic ? 1 : 0)
      expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({ app: destination, pid, version, commit })
      expect(runtime.verifyHost).toHaveBeenCalledWith(destination, expect.objectContaining({ pid, port: 1234 }))
    } else {
      if (scenario === 'conflict') {
        await expect(result).rejects.toThrow(/both/iu)
        expect(runtime.runningPid).not.toHaveBeenCalled()
        expect(inspectBundle(legacy).commit).toBe(previous)
      } else if (scenario === 'checkout changed after exit') {
        await expect(result).rejects.toThrow(/clean checkout.*previous app verified in place.*not installed or reopened/u)
      } else if (scenario === 'permanent error') {
        await expect(result).rejects.toMatchObject({ code: 'DESKTOP_DEPLOYMENT_REFUSED' })
        expect(attempts).toBe(1)
      } else if (scenario === 'late ready') {
        await expect(result).rejects.toMatchObject({ code: 'DESKTOP_DEPLOYMENT_TIMEOUT' })
        expect(attempts).toBe(1)
      } else await expect(result).rejects.toThrow()
      expect(existsSync(receipt)).toBe(false)
    }
    const installed = ['automatic', 'success', 'legacy', 'starting', 'wrong version', 'late ready', 'permanent error'].includes(scenario)
    expect(inspectBundle(destination).commit).toBe(installed ? commit : previous)
    expect(runtime.reopen).toHaveBeenCalledTimes(installed || restart ? 1 : 0)
    if (migrating) {
      expect(repairMovedCommand).toHaveBeenCalledWith(home, commandDestination)
      expect(repairMovedCommand).toHaveBeenCalledBefore(vi.mocked(runtime.reopen))
    } else expect(repairMovedCommand).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(['forged', 'wrong target', 'conflict', 'denied', 'bad backup', 'changed build'].includes(scenario) ? 0 : 1)
    expect(readFileSync(db)).toEqual(original)
  },
)

it.skipIf(process.platform !== 'darwin')('does not request command repair for an already installed build', async ({ onTestFinished }) => {
  const home = mkdtempSync('/tmp/dsh-flow-')
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const commit = 'c'.repeat(40)
  const source = join(home, 'Pending.app')
  await writeApp(join(home, 'olumi.app'), commit)
  await writeApp(source, commit)
  vi.mocked(readDesktopBuildCommit).mockReturnValue({ commit, dirty: false })
  await deployLocal({ home, record: join(home, 'run'), applications: home, commandDestination: join(home, 'dsh'), source, databases: [] })
  expect(repairMovedCommand).not.toHaveBeenCalled()
  expect(runtime.runningPid).not.toHaveBeenCalled()
  expect(runtime.reopen).not.toHaveBeenCalled()
})
