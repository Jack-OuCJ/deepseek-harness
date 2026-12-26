/** Hand off one verified local build to the explicit installer for each target. */
import { execFileSync } from 'node:child_process'
import { closeSync, lstatSync, mkdirSync, openSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { getSystemErrorMessage } from 'node:util'
import { LOCAL_MAC_APP } from '../src/local-mac.ts'
import { installMacOSLocalApp } from './macos-local-install.ts'

const LOCK_EX_NB = 2 | 4 // Darwin LOCK_EX | LOCK_NB.

async function withPendingBuild<T>(targetRoot: string, action: (directory: string) => Promise<T>): Promise<T> {
  if (process.platform !== 'darwin') throw new Error('Local Desktop builds require macOS')
  const koffi = (await import('koffi')).default
  const flock = koffi.load(null).func('int flock(int, int)')
  const directory = join(targetRoot, 'local-install')
  mkdirSync(directory, { recursive: true })
  const fd = openSync(join(directory, 'lock'), 'a')
  try {
    if (flock(fd, LOCK_EX_NB) !== 0) {
      throw new Error(`Cannot lock ${directory}; do not overlap local builds and installs (${getSystemErrorMessage(-koffi.errno())})`)
    }
    return await action(directory)
  } finally {
    closeSync(fd)
  }
}

function pendingApp(directory: string): string {
  return join(directory, LOCAL_MAC_APP)
}

/**
 * Replace the target's pending build only after packaging and its checks succeed.
 * @param targetRoot - The macOS target's workspace-owned build directory.
 * @param build - Packaging operation; returns the verified app path, or undefined on reported failure.
 * @returns A copy of the verified app isolated from ordinary packaging outputs, or undefined on reported failure.
 */
export async function stageMacOSLocalBuild(targetRoot: string, build: () => Promise<string | undefined>): Promise<string | undefined> {
  return withPendingBuild(targetRoot, async (directory) => {
    const pending = pendingApp(directory)
    const copying = join(directory, 'copying')
    rmSync(copying, { recursive: true, force: true })
    if (lstatSync(pending, { throwIfNoEntry: false }) !== undefined) {
      // Hide the old copy before deleting it so an interrupted removal cannot leave a ready app.
      renameSync(pending, copying)
      rmSync(copying, { recursive: true, force: true })
    }
    const source = await build()
    if (source === undefined) return undefined
    try {
      execFileSync('/usr/bin/ditto', [source, copying])
      renameSync(copying, pending)
    } catch (cause) {
      throw new Error('Desktop packaging found no app ready to install: staging the verified build failed', { cause })
    }
    return pending
  })
}

/**
 * Install the verified pending copy without building or changing it.
 * @param targetRoot - The macOS target's workspace-owned build directory.
 * @param applications - The destination user Applications directory.
 * @returns Installed app path. Failed installations retain the pending bundle for retry.
 */
export async function installStagedMacOSBuild(targetRoot: string, applications: string): Promise<string> {
  return withStagedMacOSBuild(targetRoot, pending => installMacOSLocalApp(pending, applications))
}

/**
 * @param targetRoot - Target directory shared with the local packaging command.
 * @param action - Operation holding the build lock until settlement, including any confirmation wait.
 * @returns Operation result; rejects before invoking it if no staged app is available or the lock is busy.
 */
export async function withStagedMacOSBuild<T>(targetRoot: string, action: (pending: string) => Promise<T>): Promise<T> {
  return withPendingBuild(targetRoot, async (directory) => {
    const pending = pendingApp(directory)
    if (!lstatSync(pending, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('No verified local app is ready to install. Run: pnpm run package:desktop:mac:local')
    }
    return action(pending)
  })
}
