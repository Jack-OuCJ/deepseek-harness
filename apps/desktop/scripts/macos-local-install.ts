/** Install a verified local build at a stable path without exposing a partial bundle. */
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getSystemErrorMessage } from 'node:util'
import { LEGACY_MAC_APP, LOCAL_MAC_APP, LOCAL_MAC_EXECUTABLE } from '../src/local-mac.ts'
import { localUnsignedPackageEnvironment } from './desktop-package-environment.mjs'

// Darwin renamex_np flags: exchange two existing entries, or refuse to replace a destination.
const RENAME_SWAP = 0x00000002
const RENAME_EXCL = 0x00000004

const IS_RUNNING = `
ObjC.import('AppKit');
function run(args) {
  const expected = ObjC.unwrap($.NSURL.fileURLWithPath(args[0]).URLByResolvingSymlinksInPath.path);
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  for (let i = 0; i < apps.count; i++) {
    const url = apps.objectAtIndex(i).bundleURL;
    if (!url.isNil() && ObjC.unwrap(url.URLByResolvingSymlinksInPath.path) === expected) return 'running';
  }
  return 'stopped';
}
`

/**
 * Reject links along the identity paths and require the local bundle ID and executable.
 * @param path - Existing macOS app bundle.
 * @param deadline - Optional deployment deadline on the performance clock. Each plist read is capped at five seconds.
 */
export function requireLocalBundle(path: string, deadline = Infinity): void {
  if (!lstatSync(path).isDirectory()) throw new Error(`Not an application directory: ${path}`)
  const contents = join(path, 'Contents')
  const plist = join(contents, 'Info.plist')
  if (!lstatSync(contents).isDirectory() || !lstatSync(plist).isFile()) throw new Error(`Invalid application Info.plist: ${plist}`)
  function field(key: string): string {
    const timeout = Math.min(5000, Math.floor(deadline - performance.now()))
    if (timeout <= 0) throw new Error('Deployment backup timed out; no quit requested')
    return execFileSync('/usr/bin/plutil', [
      '-extract', key, 'raw', '-expect', 'string', '-o', '-', plist,
    ], { encoding: 'utf8', env: {}, timeout }).trim()
  }
  const identifier = field('CFBundleIdentifier')
  if (identifier !== localUnsignedPackageEnvironment({}).DSH_DESKTOP_APP_ID) {
    throw new Error(`Not a local DeepSeek Harness build: ${path} (${identifier})`)
  }
  const binaries = join(contents, 'MacOS')
  if (field('CFBundleExecutable') !== LOCAL_MAC_EXECUTABLE || !lstatSync(binaries).isDirectory()) {
    throw new Error(`Invalid Desktop executable in ${path}`)
  }
  const executable = lstatSync(join(binaries, LOCAL_MAC_EXECUTABLE))
  if (!executable.isFile() || (executable.mode & 0o100) === 0) throw new Error(`Invalid Desktop executable in ${path}`)
}

function requireStopped(path: string): void {
  const state = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', IS_RUNNING, realpathSync(path)], {
    encoding: 'utf8', env: {}, timeout: 5000,
  }).trim()
  if (state !== 'stopped') throw new Error(`Quit the app at ${path} before installing a new build.`)
}

/**
 * @param applications - User Applications directory, never a symlink.
 * @returns The sole installed path or undefined for a first install. Even dangling links occupy a path.
 */
export function installedMacOSApp(applications: string): string | undefined {
  if (!lstatSync(applications).isDirectory()) throw new Error(`Not a real directory: ${applications}`)
  const current = join(applications, LOCAL_MAC_APP)
  const legacy = join(applications, LEGACY_MAC_APP)
  const occupied = [current, legacy].filter(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined)
  if (occupied.length > 1) throw new Error(`Both ${current} and ${legacy} exist. Resolve the conflict before installing.`)
  return occupied[0]
}

/**
 * Load the synchronous Darwin operation before the final process check.
 * @returns An atomic rename that exchanges two entries when replacing, or requires an absent destination otherwise.
 */
export async function loadMacOSRename(): Promise<(source: string, destination: string, replacing: boolean) => void> {
  if (process.platform !== 'darwin') throw new Error('Local app installation requires macOS')
  const koffi = (await import('koffi')).default
  const rename = koffi.load(null).func('int renamex_np(const char *, const char *, unsigned int)')
  return (source, destination, replacing) => {
    if (rename(source, destination, replacing ? RENAME_SWAP : RENAME_EXCL) !== 0) {
      throw new Error(`Cannot publish the new app: ${getSystemErrorMessage(-koffi.errno())}`)
    }
  }
}

/**
 * Report leftover staging independently of the installation outcome.
 * @param staging - Private directory whose contents are no longer needed for recovery.
 */
export function cleanInstallStaging(staging: string): void {
  try {
    rmSync(staging, { recursive: true, force: true })
  } catch (error) {
    console.warn(`desktop package: could not clean local install staging ${staging}:`, error)
  }
}

function directoryId(path: string): string {
  const directory = lstatSync(path, { bigint: true })
  if (!directory.isDirectory()) throw new Error(`Expected an application directory: ${path}`)
  return `${directory.dev}:${directory.ino}`
}

interface Replacement {
  app: string
  staged: string
  rename: Awaited<ReturnType<typeof loadMacOSRename>>
  requireStopped: (path: string) => void
  verifyPrevious: (path: string) => void
  verifyTarget: (path: string) => void
  record?: string
}

/**
 * Stop after setup or the first exchange fails. Preserve all recovery paths if the old build cannot be verified.
 * @param cause - Failure before replacement.
 * @param app - Original installation path.
 * @param staging - Private directory, absent if setup failed before creating it.
 * @param verifyPrevious - Check the original against the installer's identity requirements.
 * @param record - Deployment backup directory, absent for manual installs.
 */
export function stopBeforeReplacement(
  cause: unknown, app: string, staging: string | undefined, verifyPrevious: (path: string) => void, record?: string,
): never {
  const message = `Installation stopped before replacement: ${cause}`
  try {
    verifyPrevious(app)
  } catch (verification) {
    const paths = [app, staging, record].filter(Boolean).join(', ')
    throw new AggregateError([cause, verification], `${message}; previous app unconfirmed: ${verification}. `
      + `Candidate not installed or reopened. Do not reopen. Inspect ${paths}.`)
  }
  if (staging !== undefined) cleanInstallStaging(staging)
  throw new Error(`${message}; previous app verified in place. Candidate not installed or reopened.`, { cause })
}

/**
 * Exchange the stopped app with a private copy. Only an exclusive rename may change its public name.
 * @param input - Existing app, verified private copy, Darwin rename and caller-specific identity and process checks.
 * @returns Final installed path. On failure, retain staging unless the original is verified at its original path.
 */
export function replaceLocalApp(input: Replacement): string {
  const { app, staged, rename, requireStopped, verifyPrevious, verifyTarget } = input
  const applications = dirname(app)
  const destination = join(applications, LOCAL_MAC_APP)
  const staging = dirname(staged)
  let installed = app
  function requirePaths(expected: string, sibling: string): void {
    if (directoryId(installed) !== expected || directoryId(staged) !== sibling) throw new Error('Unexpected app directory replacement')
  }
  let original: string
  let candidate: string
  try {
    original = directoryId(app)
    candidate = directoryId(staged)
    verifyPrevious(app)
    requireStopped(app)
    if (installedMacOSApp(applications) !== app) throw new Error('Installed app changed before replacement')
    requirePaths(original, candidate)
    rename(staged, app, true)
  } catch (cause) {
    stopBeforeReplacement(cause, app, staging, verifyPrevious, input.record)
  }
  try {
    requirePaths(candidate, original)
    if (app !== destination) {
      rename(app, destination, false)
      installed = destination
    }
    verifyTarget(installed)
    if (installedMacOSApp(applications) !== installed) throw new Error('Installed app changed after replacement')
    requirePaths(candidate, original)
  } catch (cause) {
    try {
      verifyPrevious(staged)
      requireStopped(installed)
      requirePaths(candidate, original)
      if (installed !== app) {
        rename(installed, app, false)
        installed = app
        requirePaths(candidate, original)
      }
      rename(staged, app, true)
      verifyPrevious(app)
      requirePaths(original, candidate)
    } catch (recovery) {
      const paths = [installed, staging, input.record].filter(Boolean).join(', ')
      throw new AggregateError([cause, recovery], `Installation failed: ${cause}; rollback unconfirmed: ${recovery}. `
        + `Do not reopen. Inspect ${paths}.`)
    }
    cleanInstallStaging(staging)
    throw new Error(`Installation failed: ${cause}; previous app restored and verified`, { cause })
  }
  cleanInstallStaging(staging)
  return installed
}

/**
 * Copy an assembled local build into a private sibling directory before publishing it.
 * @param source - App bundle that passed the packaging runtime checks.
 * @param applications - Applications directory in the invoking user's home.
 * @returns The installed path. A failed migration restores the previous app or reports its recovery directory.
 */
export async function installMacOSLocalApp(source: string, applications: string): Promise<string> {
  const destination = join(applications, LOCAL_MAC_APP)
  let replacement: Replacement
  let staging: string | undefined
  try {
    const rename = await loadMacOSRename()
    mkdirSync(applications, { recursive: true })
    const app = installedMacOSApp(applications)
    if (app) requireLocalBundle(app)
    requireLocalBundle(source)
    staging = mkdtempSync(join(applications, '.dsh-local-install-'))
    const staged = join(staging, LOCAL_MAC_APP)
    execFileSync('/usr/bin/ditto', [source, staged], { env: {} })
    requireLocalBundle(staged)
    if (!app) {
      if (installedMacOSApp(applications)) throw new Error('Another installation appeared during staging')
      rename(staged, destination, false)
      cleanInstallStaging(staging)
      return destination
    }
    replacement = { app, staged, rename, requireStopped, verifyPrevious: requireLocalBundle, verifyTarget: requireLocalBundle }
  } catch (cause) {
    if (staging !== undefined) cleanInstallStaging(staging)
    throw new Error(`desktop package: could not install ${destination}; the destination was not replaced: ${cause}`, { cause })
  }
  return replaceLocalApp(replacement)
}
