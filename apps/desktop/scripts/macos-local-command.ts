/** Preserve an existing Desktop command selection across the local macOS bundle rename. */
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { inspectFileCommand, installFileCommand, macCommandPaths } from '../src/command-installation.ts'
import { LEGACY_MAC_APP, LOCAL_MAC_APP } from '../src/local-mac.ts'

/**
 * Repair only a dangling, receipt-owned link to the previous local app. Never request elevation.
 * @param applications - Directory containing the published app.
 * @param destination - Desktop's fixed command location.
 * @returns Resolves after repair or a separate warning; the app is already installed.
 */
export async function repairMovedCommand(applications: string, destination: string): Promise<void> {
  const previous = join(applications, LEGACY_MAC_APP)
  const old = macCommandPaths(join(previous, 'Contents', 'Resources'))
  const options = { destination, ...macCommandPaths(join(applications, LOCAL_MAC_APP, 'Contents', 'Resources')) }
  try {
    if (lstatSync(previous, { throwIfNoEntry: false }) !== undefined) return
    const state = await inspectFileCommand(options)
    if (!state.managed || state.available || state.target !== old.launcher) return
    await installFileCommand(options, state.fingerprint)
  } catch (error) {
    console.warn('Cannot repair the dsh link automatically. In olumi, choose Manage dsh Command → Repair.', error)
  }
}
