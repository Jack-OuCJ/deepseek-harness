/** One Local Dev maintenance transaction, continued by Terminal after the original Desktop exits. */
import { lstatSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultDshHome } from '@deepseek-ai/dsh-home-paths'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { deploymentSocket } from '../src/local-deployment.ts'
import { readDesktopBuildCommit } from './desktop-build-commit.mjs'
import { desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { withStagedMacOSBuild } from './macos-local-build.ts'
import { backupDeployment, inspectBundle, publishDeployment, type Bundle } from './macos-deployment-bundle.ts'
import { withDesktop } from './macos-deployment-client.ts'
import { deploymentDatabases } from './macos-deployment-databases.ts'
import { reopen, runningPid, verifyHost, waitForExit } from './macos-deployment-runtime.ts'
import { packagingErrorDetails } from './packaging-step.mjs'

interface Deployment {
  home: string
  app: string
  source: string
  databases: readonly string[]
  record: string
}

function requireCheckout(target: Bundle): void {
  const checkout = readDesktopBuildCommit(resolve(import.meta.dirname, '../../..'), 30_000)
  if (checkout.dirty || checkout.commit !== target.commit) throw new Error('A clean checkout matching the staged commit is required')
}

function requireVersion(actual: { version: string; commit: string }, expected: Bundle): void {
  if (actual.commit !== expected.commit || actual.version !== expected.version) {
    throw new Error(`Unexpected running Desktop: ${actual.version} ${actual.commit}; expected ${expected.version} ${expected.commit}`)
  }
}

async function waitForService(home: string, app: string, pid: number) {
  const path = deploymentSocket(home, pid)
  const deadline = performance.now() + 150_000
  let failure: unknown
  // Launch Services can finish before the new application has started its Host.
  while (performance.now() < deadline) {
    if (runningPid(app) !== pid) throw new Error('Desktop changed while waiting for the new Host')
    if (performance.now() >= deadline) break
    try {
      const ready = await withDesktop(path, pid, async connection => connection.ready)
      if (performance.now() >= deadline) break
      return ready
    } catch (error) {
      const starting = error instanceof HarnessError && error.code === 'DESKTOP_DEPLOYMENT_NOT_READY'
      const unavailable = error instanceof Error && 'syscall' in error && error.syscall === 'connect' && 'code' in error
        && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
      if (!starting && !unavailable) throw error
      failure = error
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    await delay(Math.min(1000, remaining))
  }
  throw new HarnessError('Timed out waiting for the new Desktop Host', 'DESKTOP_DEPLOYMENT_TIMEOUT', { cause: failure })
}

/**
 * Deploy under the pending-build lock. Never retry a quit, swap, or launch.
 * @param input - Fixed installation and profile, locked candidate, additional databases and private record directory.
 * @returns Resolves after a verified relaunch or if the installed version and commit already match.
 */
export async function deployLocal(input: Deployment): Promise<void> {
  const { home, app, source, record } = input
  const target = inspectBundle(source)
  requireCheckout(target)
  const previous = inspectBundle(app)
  if (target.commit === previous.commit && target.version === previous.version) {
    console.log('Already installed; no deployment requested.')
    return
  }
  const pid = runningPid(app)
  if (pid === undefined) throw new Error('Start the installed Local Dev application before requesting deployment')
  const identity = lstatSync(source, { bigint: true })
  console.log(`Checking Local Dev PID ${pid} before requesting consent`)
  await withDesktop(deploymentSocket(home, pid), pid, async (desktop) => {
    requireVersion(desktop.ready, previous)
    await verifyHost(app, desktop.ready)
    await desktop.authorize(target)
    const databases = deploymentDatabases(desktop.ready.hostPid, input.databases)
    console.log(`Backing up the current app and ${databases.length} SQLite databases`)
    await backupDeployment(app, databases, record)
    const current = lstatSync(source, { bigint: true })
    if (identity.dev !== current.dev || identity.ino !== current.ino || inspectBundle(source).digest !== target.digest
      || inspectBundle(app).digest !== previous.digest) throw new Error('Application changed during consent or backup')
    requireCheckout(target)
    if (deploymentDatabases(desktop.ready.hostPid, input.databases).some(path => !databases.includes(path))) {
      throw new Error('New database opened during backup; review the database list before retrying')
    }
    if (runningPid(app) !== pid) throw new Error('Desktop changed before quit')
    console.log('Backups verified. Waiting for normal Desktop shutdown')
    await desktop.quit()
  })
  await waitForExit(app, pid)
  console.log('Desktop stopped. Installing the approved build')
  await publishDeployment({ app, source, previous, target, record, requireCheckout, requireStopped: () => {
    if (runningPid(app) !== undefined) throw new Error('Desktop relaunched during installation')
  } })
  console.log('Installed. Reopening once; do not launch another copy')
  const next = await reopen(app, pid)
  const ready = await waitForService(home, app, next)
  requireVersion(ready, target)
  await verifyHost(app, ready)
  writeFileSync(join(record, 'success.json'), JSON.stringify({ app, ...ready }), { flag: 'wx', mode: 0o600 })
  console.log(`Verified Local Dev PID ${next}: ${ready.version} ${ready.commit}`)
}

if (import.meta.main) {
  try {
    const [record, ...databases] = process.argv.slice(2)
    if (!record || process.platform !== 'darwin') throw new Error('Use pnpm run deploy:desktop:mac:local on macOS')
    const app = join(homedir(), 'Applications', 'DeepSeek Harness Local Dev.app')
    const { root } = desktopTargetBuildPaths(resolveDesktopBuildTarget({}))
    await withStagedMacOSBuild(root, source => deployLocal({ home: defaultDshHome(), app, source, databases, record }))
  } catch (error) {
    console.error('Deployment incomplete. Review the last stage and backups before retrying. No user database was replaced.')
    console.error(packagingErrorDetails(error, []))
    process.exitCode = 1
  }
}
