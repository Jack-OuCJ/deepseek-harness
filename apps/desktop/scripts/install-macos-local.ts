/** Install the pending macOS build for the active Node architecture. */
import { homedir } from 'node:os'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { LEGACY_MAC_APP } from '../src/local-mac.ts'
import { MAC_COMMAND_DESTINATION } from '../src/command-installation.ts'
import { desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { installStagedMacOSBuild } from './macos-local-build.ts'
import { repairMovedCommand } from './macos-local-command.ts'
import { packagingErrorDetails } from './packaging-step.mjs'

try {
  if (process.platform !== 'darwin') throw new Error('Local Desktop installation requires macOS')
  if (process.argv.slice(2).some(argument => argument !== '--')) throw new Error('The local installer takes no arguments')
  const { root } = desktopTargetBuildPaths(resolveDesktopBuildTarget({}))
  const applications = join(homedir(), 'Applications')
  const migrating = lstatSync(join(applications, LEGACY_MAC_APP), { throwIfNoEntry: false })?.isDirectory()
  const installed = await installStagedMacOSBuild(root, applications)
  if (migrating) await repairMovedCommand(applications, MAC_COMMAND_DESTINATION)
  console.log(`APP: ${installed}`)
} catch (error) {
  process.stderr.write(`desktop install: ${packagingErrorDetails(error, [])}\n`)
  process.exitCode = 1
}
