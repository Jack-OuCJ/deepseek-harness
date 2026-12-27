/** One Local Dev maintenance transaction, continued by Terminal after the original Desktop exits. */
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { defaultDshHome } from '@deepseek-ai/dsh-home-paths'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { load } from 'js-yaml'
import { z } from 'zod'
import { deploymentSocket } from '../src/local-deployment.ts'
import { deploymentGrant, type DeploymentGrant } from '../src/deployment-protocol.ts'
import { LOCAL_MAC_APP } from '../src/local-mac.ts'
import { MAC_COMMAND_DESTINATION, macCommandPaths } from '../src/command-installation.ts'
import { readDesktopBuildCommit } from './desktop-build-commit.mjs'
import { desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { withStagedMacOSBuild } from './macos-local-build.ts'
import { repairMovedCommand } from './macos-local-command.ts'
import { installedMacOSApp } from './macos-local-install.ts'
import { backupDeployment, bundleDigest, inspectBundle, publishDeployment, verifyBackup, type Bundle } from './macos-deployment-bundle.ts'
import { withDesktop } from './macos-deployment-client.ts'
import { deploymentDatabases } from './macos-deployment-databases.ts'
import { reopen, runningPid, verifyHost, waitForExit } from './macos-deployment-runtime.ts'
import { packagingErrorDetails } from './packaging-step.mjs'

type Deployment = {
  home: string
  applications: string
  commandDestination: string
  databases: readonly string[]
  record: string
} & ({ source: string; grant?: DeploymentGrant | undefined } | { source?: never; grant: DeploymentGrant })

function requireCheckout(target: Bundle): void {
  const checkout = readDesktopBuildCommit(resolve(import.meta.dirname, '../../..'), 30_000)
  if (checkout.dirty || checkout.commit !== target.commit) throw new Error('A clean checkout matching the staged commit is required')
}

function requireVersion(actual: { version: string; commit: string }, expected: Bundle): void {
  if (actual.commit !== expected.commit || actual.version !== expected.version) {
    throw new Error(`Unexpected running Desktop: ${actual.version} ${actual.commit}; expected ${expected.version} ${expected.commit}`)
  }
}

function requireStopped(path: string): void {
  if (runningPid(path) !== undefined) throw new Error('Desktop relaunched during installation')
}

// Agent prepares the release. Only Desktop's own CLI may change the stopped profile.
function linkedPlugin(home: string, app: string, operation: string) {
  const [, name = '', commit] = operation.split(':')
  if (!name || !commit) throw new HarnessError('Missing plugin identity', 'DESKTOP_DEPLOYMENT_REFUSED')
  const profile = join(home, 'profiles/desktop')
  const link = join(profile, 'node_modules', name)
  const directory = join(home, 'releases', `${name}-${commit}`)
  const file = join(profile, 'package.json')
  const lockfile = join(profile, 'pnpm-lock.yaml')
  function state() {
    const symlink = lstatSync(link, { bigint: true })
    const lock = lstatSync(lockfile, { throwIfNoEntry: false })
    if (!symlink.isSymbolicLink() || !lstatSync(file).isFile() || (lock && !lock.isFile())
      || lstatSync(`${file}.lock`, { throwIfNoEntry: false })) {
      throw new HarnessError('Plugin profile is busy or not a local link', 'DESKTOP_DEPLOYMENT_REFUSED')
    }
    return { path: realpathSync(link), identity: [symlink.dev, symlink.ino, symlink.ctimeNs],
      manifest: readFileSync(file, 'utf8'), lock: lock && readFileSync(lockfile, 'utf8') }
  }
  const before = state()
  const previous = before.path
  const schema = z.looseObject({ dependencies: z.record(z.string(), z.string()),
    dsh: z.looseObject({ profile: z.looseObject({ bundles: z.array(z.string()) }) }) })
  const manifest = schema.parse(JSON.parse(before.manifest))
  const spec = manifest.dependencies[name]
  const checkout = readDesktopBuildCommit(directory, 30_000)
  if (!manifest.dsh.profile.bundles.includes(name) || !spec?.startsWith('link:')
    || realpathSync(resolve(profile, spec.slice(5))) !== previous || previous === directory || directory !== realpathSync(directory)
    || checkout.dirty || checkout.commit !== commit) {
    throw new HarnessError('Expected an enabled local link and a clean plugin release', 'DESKTOP_DEPLOYMENT_REFUSED')
  }
  const pkg = z.object({ name: z.literal(name), version: z.string().min(1) })
  const { version } = pkg.parse(JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')))
  pkg.parse(JSON.parse(readFileSync(join(previous, 'package.json'), 'utf8')))
  const digest = bundleDigest(directory)
  const previousDigest = bundleDigest(previous)
  let switched: typeof before | undefined
  function verify(writing = false): void {
    if (bundleDigest(directory) !== digest || bundleDigest(previous) !== previousDigest) {
      throw new HarnessError('Plugin changed during deployment', 'DESKTOP_DEPLOYMENT_REFUSED')
    }
    if (writing) requireStopped(app)
    if (!isDeepStrictEqual(state(), switched ?? before)) {
      throw new HarnessError('Plugin or profile changed during deployment', 'DESKTOP_DEPLOYMENT_REFUSED')
    }
  }
  function install(path: string) {
    verify(true)
    const { launcher } = macCommandPaths(join(app, 'Contents/Resources'))
    execFileSync(launcher, ['plugin', '--profile', 'desktop', 'add', `${name}@link:${path}`, '--offline', '--ignore-scripts'], {
      env: { HOME: homedir(), DSH_HOME: home, PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'inherit', 'inherit'],
    })
    const current = state()
    const updated = schema.parse(JSON.parse(current.manifest))
    const dependency = z.object({ specifier: z.string(), version: z.string() })
    const importer = z.object({ dependencies: z.object({ [name]: dependency }) })
    const lock = z.object({ importers: z.object({ '.': importer }) }).parse(load(current.lock ?? ''))
    const entry = lock.importers['.'].dependencies[name]
    const specs = [updated.dependencies[name], entry?.specifier, entry?.version]
    if (current.path !== path || specs.some(value => !value?.startsWith('link:') || resolve(profile, value.slice(5)) !== path)
      || !isDeepStrictEqual(updated, { ...manifest, dependencies: { ...manifest.dependencies, [name]: updated.dependencies[name] } })) {
      throw new HarnessError('Plugin switch not confirmed', 'DESKTOP_DEPLOYMENT_REFUSED')
    }
    return current
  }
  function publish(): void {
    // A failed CLI can undo its own changes. Only a confirmed switch belongs to this deployment.
    switched = install(directory)
    verify()
  }
  function recover(): void {
    const current = state()
    if (current.path === previous && current.manifest === before.manifest && current.lock === before.lock
      && bundleDigest(previous) === previousDigest) return
    if (!switched) throw new HarnessError('Plugin switch not confirmed', 'DESKTOP_DEPLOYMENT_REFUSED')
    install(previous)
  }
  return { target: { name, directory, version }, previous, verify, publish, recover }
}

async function waitForService(home: string, app: string, pid: number, plugin?: ReturnType<typeof linkedPlugin>) {
  const path = deploymentSocket(home, pid)
  const deadline = performance.now() + 150_000
  let failure: unknown
  // Launch Services can finish before the new application has started its Host.
  while (performance.now() < deadline) {
    if (runningPid(app) !== pid) throw new Error('Desktop changed while waiting for the new Host')
    if (performance.now() >= deadline) break
    try {
      const ready = await withDesktop(path, pid, async (connection) => {
        if (plugin) await connection.verifyPlugin(plugin.target)
        return connection.ready
      })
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
 * Back up and quit once. Only a confirmed plugin switch can be reversed while Desktop is stopped.
 * @param input - Local paths, databases and record directory. App installs require a locked build;
 *   without an automatic grant they request chat consent. Restarts and plugin updates require a grant instead of a build.
 * @returns Resolves after a verified relaunch, or without quitting for a matching non-automatic installation.
 */
export async function deployLocal(input: Deployment): Promise<void> {
  const { home, applications, source, record, grant } = input
  const app = installedMacOSApp(applications)
  if (!app) throw new Error('No local Desktop installation found. Install the staged build manually first.')
  const previous = inspectBundle(app)
  const target = source ? inspectBundle(source) : previous
  if (grant) deploymentGrant.parse(grant)
  const plugin = grant?.operation.startsWith('plugin:') ? linkedPlugin(home, app, grant.operation) : undefined
  if (source ? grant && grant.operation !== `app:${target.commit}` : !plugin && grant?.operation !== 'restart') {
    throw new HarnessError('Deployment target does not match the request', 'DESKTOP_DEPLOYMENT_REFUSED')
  }
  if (source) requireCheckout(target)
  if (!grant && app === join(applications, LOCAL_MAC_APP) && target.commit === previous.commit && target.version === previous.version) {
    console.log('Already installed; no deployment requested.')
    return
  }
  const pid = runningPid(app)
  if (pid === undefined) throw new Error('Start the installed Local Dev application before requesting deployment')
  const identity = lstatSync(source || app, { bigint: true })
  console.log(`Checking Local Dev PID ${pid} before requesting consent`)
  await withDesktop(deploymentSocket(home, pid), pid, async (desktop) => {
    requireVersion(desktop.ready, previous)
    await verifyHost(app, desktop.ready)
    if (grant) await desktop.authorizeAutomatic(grant)
    else await desktop.authorize(target)
    const databases = deploymentDatabases(desktop.ready.hostPid, input.databases)
    console.log(`Backing up the current app and ${databases.length} SQLite databases`)
    await backupDeployment(app, databases, record)
    const current = lstatSync(source || app, { bigint: true })
    if (identity.dev !== current.dev || identity.ino !== current.ino || (source && inspectBundle(source).digest !== target.digest)
      || inspectBundle(app).digest !== previous.digest) throw new Error('Application changed during consent or backup')
    if (source) requireCheckout(target)
    plugin?.verify()
    if (deploymentDatabases(desktop.ready.hostPid, input.databases).some(path => !databases.includes(path))) {
      throw new Error('New database opened during backup; review the database list before retrying')
    }
    if (installedMacOSApp(applications) !== app || runningPid(app) !== pid) throw new Error('Desktop changed before quit')
    console.log('Backups verified. Waiting for normal Desktop shutdown')
    await desktop.quit()
  })
  await waitForExit(app, pid)
  const verifyInstalled = (path: string, expected: Bundle) => {
    if (installedMacOSApp(applications) !== path || inspectBundle(path).digest !== expected.digest) {
      throw new HarnessError('Application changed during deployment', 'DESKTOP_DEPLOYMENT_REFUSED')
    }
  }
  let installed = app
  if (source) {
    console.log('Desktop stopped. Installing the approved build')
    installed = await publishDeployment({ app, source, previous, target, record, requireCheckout, requireStopped })
    if (installed !== app) await repairMovedCommand(applications, input.commandDestination)
  } else {
    verifyBackup(record, previous)
    requireStopped(app)
    verifyInstalled(app, previous)
  }
  try {
    if (plugin) {
      console.log(`Replacing ${plugin.target.name}; previous link: ${plugin.previous}`)
      plugin.publish()
      requireStopped(app)
    }
    console.log('Reopening once; do not launch another copy')
    const next = await reopen(installed, pid)
    const ready = await waitForService(home, installed, next, plugin)
    requireVersion(ready, target)
    await verifyHost(installed, ready)
    plugin?.verify()
    if (grant) verifyInstalled(installed, target)
    const result = { app: installed, ...ready, operation: grant?.operation, plugin: plugin?.target }
    writeFileSync(join(record, 'success.json'), JSON.stringify(result), { flag: 'wx', mode: 0o600 })
    console.log(`Verified Local Dev PID ${next}: ${ready.version} ${ready.commit}`)
  } catch (cause) {
    if (!plugin) throw cause
    try {
      requireStopped(app)
      verifyInstalled(app, previous)
      plugin.recover()
    } catch (rollback) {
      throw new AggregateError([cause, rollback], `Plugin deployment failed; recovery unconfirmed. Check ${record}.`)
    }
    throw new HarnessError('Plugin deployment failed; previous link verified in place', 'DESKTOP_DEPLOYMENT_REFUSED', { cause })
  }
}

if (import.meta.main) {
  try {
    const [record, ...databases] = process.argv.slice(2)
    if (!record || process.platform !== 'darwin') throw new Error('Use pnpm run deploy:desktop:mac:local on macOS')
    const applications = join(homedir(), 'Applications')
    let grant: DeploymentGrant | undefined
    if (databases[0] === '--automatic') {
      databases.shift()
      const path = join(record, 'grant.json')
      const data = readFileSync(path, 'utf8')
      unlinkSync(path)
      grant = deploymentGrant.parse(JSON.parse(data))
    }
    const input = { home: defaultDshHome(), applications, commandDestination: MAC_COMMAND_DESTINATION, databases, record }
    if (grant && !grant.operation.startsWith('app:')) await deployLocal({ ...input, grant })
    else {
      const { root } = desktopTargetBuildPaths(resolveDesktopBuildTarget({}))
      await withStagedMacOSBuild(root, source => deployLocal({ ...input, source, grant }))
    }
  } catch (error) {
    console.error('Deployment incomplete. Review the last stage and backups before retrying. No user database was replaced.')
    console.error(packagingErrorDetails(error, []))
    process.exitCode = 1
  }
}
