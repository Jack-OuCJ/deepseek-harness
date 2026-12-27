/** Real handshake, backup and atomic exchange; no installed application or system launch. */
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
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

it.skipIf(process.platform !== 'darwin').for(['success', 'legacy', 'conflict', 'denied', 'bad backup', 'changed build', 'cleanup error', 'timeout', 'wrong version',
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
    const commit = 'b'.repeat(40)
    await writeApp(app, previous)
    if (scenario === 'conflict') await writeApp(legacy, previous)
    await writeApp(source, commit)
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
    const service = await startLocalDeployment({
      home, commit: previous, version: '1.2.3', quit, exit: () => {},
      host: () => ({ hostPid: process.pid, port: 4321, approve: async () => {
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
    const result = deployLocal({ home, record, applications: home, commandDestination, source, databases: [db] })
    const receipt = join(record, 'success.json')
    if (scenario === 'success' || scenario === 'legacy' || scenario === 'starting') {
      await result
      expect(runtime.waitForExit).toHaveBeenCalledWith(app, process.pid)
      expect(runtime.verifyHost).toHaveBeenCalledWith(app, expect.objectContaining({ pid: process.pid }))
      expect(runtime.reopen).toHaveBeenCalledWith(destination, process.pid)
      expect(existsSync(legacy)).toBe(false)
      expect(attempts).toBe(scenario === 'starting' ? 2 : 1)
      expect(readDesktopBuildCommit).toHaveBeenCalledWith(expect.any(String), 30_000)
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
    const installed = ['success', 'legacy', 'starting', 'wrong version', 'late ready', 'permanent error'].includes(scenario)
    expect(inspectBundle(destination).commit).toBe(installed ? commit : previous)
    expect(runtime.reopen).toHaveBeenCalledTimes(installed ? 1 : 0)
    if (migrating) {
      expect(repairMovedCommand).toHaveBeenCalledWith(home, commandDestination)
      expect(repairMovedCommand).toHaveBeenCalledBefore(vi.mocked(runtime.reopen))
    } else expect(repairMovedCommand).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(['conflict', 'denied', 'bad backup', 'changed build'].includes(scenario) ? 0 : 1)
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
