/** Install a verified local build at a stable path without exposing a partial bundle. */
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { getSystemErrorMessage } from 'node:util'
import { localUnsignedPackageEnvironment } from './desktop-package-environment.mjs'

const LOCAL_APP_NAME = 'DeepSeek Harness Local Dev.app'
// Darwin renamex_np flags: exchange two existing entries, or refuse to replace a destination.
const RENAME_SWAP = 0x00000002
const RENAME_EXCL = 0x00000004

const IS_RUNNING = `
ObjC.import('AppKit');
function run(args) {
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  for (let i = 0; i < apps.count; i++) {
    const url = apps.objectAtIndex(i).bundleURL;
    if (!url.isNil() && ObjC.unwrap(url.URLByResolvingSymlinksInPath.path) === args[0]) return 'running';
  }
  return 'stopped';
}
`

/**
 * Reject a symlink, non-directory or unexpected application identifier.
 * @param path - Existing macOS app bundle.
 */
export function requireLocalBundle(path: string): void {
  if (!lstatSync(path).isDirectory()) throw new Error(`Not an application directory: ${path}`)
  const identifier = execFileSync('/usr/bin/plutil', [
    '-extract', 'CFBundleIdentifier', 'raw', '-expect', 'string', '-o', '-', join(path, 'Contents', 'Info.plist'),
  ], { encoding: 'utf8', env: {}, timeout: 5000 }).trim()
  if (identifier !== localUnsignedPackageEnvironment({}).DSH_DESKTOP_APP_ID) {
    throw new Error(`Not a local DeepSeek Harness build: ${path} (${identifier})`)
  }
}

function requireStopped(path: string): void {
  const state = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', IS_RUNNING, realpathSync(path)], { encoding: 'utf8' }).trim()
  if (state !== 'stopped') throw new Error(`Quit the app at ${path} before installing a new build.`)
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

/**
 * Copy an assembled local build into a private sibling directory before publishing it.
 * @param source - App bundle that passed the packaging runtime checks.
 * @param applications - Applications directory in the invoking user's home.
 * @returns The installed path. Before the atomic rename, failures leave any previous app in place.
 */
export async function installMacOSLocalApp(source: string, applications: string): Promise<string> {
  const destination = join(applications, LOCAL_APP_NAME)
  try {
    const rename = await loadMacOSRename()
    mkdirSync(applications, { recursive: true })
    if (!lstatSync(applications).isDirectory()) throw new Error(`Not a real directory: ${applications}`)
    const staging = mkdtempSync(join(applications, '.dsh-local-install-'))
    const stagedApp = join(staging, LOCAL_APP_NAME)
    try {
      execFileSync('/usr/bin/ditto', [source, stagedApp])
      requireLocalBundle(stagedApp)
      const replacing = lstatSync(destination, { throwIfNoEntry: false }) !== undefined
      if (replacing) {
        requireLocalBundle(destination)
        requireStopped(destination)
      }
      rename(stagedApp, destination, replacing)
    } finally {
      cleanInstallStaging(staging)
    }
    return destination
  } catch (cause) {
    throw new Error(`desktop package: could not install ${destination}; the destination was not replaced`, { cause })
  }
}
