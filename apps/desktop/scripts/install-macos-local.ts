/** Install the pending macOS build for the active Node architecture. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { installStagedMacOSBuild } from './macos-local-build.ts'
import { packagingErrorDetails } from './packaging-step.mjs'

try {
  if (process.platform !== 'darwin') throw new Error('Local Desktop installation requires macOS')
  if (process.argv.slice(2).some(argument => argument !== '--')) throw new Error('The local installer takes no arguments')
  const { root } = desktopTargetBuildPaths(resolveDesktopBuildTarget({}))
  const installed = await installStagedMacOSBuild(root, join(homedir(), 'Applications'))
  console.log(`APP: ${installed}`)
} catch (error) {
  process.stderr.write(`desktop install: ${packagingErrorDetails(error, [])}\n`)
  process.exitCode = 1
}
