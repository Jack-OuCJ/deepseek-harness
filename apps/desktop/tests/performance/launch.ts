/** Launch the built, unpackaged macOS Desktop with a disposable project and no personal profile. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { _electron, type ElectronApplication } from 'playwright'
import { developmentRuntimeDirectory, resolveDesktopBuildTarget } from '../../scripts/desktop-build-paths.mjs'
import { prepareDevelopmentProject } from '../../scripts/development-project.ts'
import { DESKTOP_HOST_PROTOCOL_VERSION } from '../../src/host-protocol.ts'
import { desktopEnvironment } from './desktop.ts'

const desktop = resolve(import.meta.dirname, '../..')
const repo = resolve(desktop, '../..')

function version(file: string): string {
  return z.object({ version: z.string().trim().min(1) }).parse(JSON.parse(readFileSync(join(desktop, file, 'package.json'), 'utf8'))).version
}

/**
 * Start a dedicated Electron child on Playwright-assigned inspector ports.
 * @param root - Private temporary directory owned by the caller until the child exits.
 * @param home - Fixture home under root.
 * @returns The owned application. Close it before removing the temporary directory.
 */
export async function launchDesktop(root: string, home: string): Promise<ElectronApplication> {
  if (process.platform !== 'darwin') throw new Error('This diagnostic uses the macOS sidebar controls')
  const runtime = process.env.DSH_DESKTOP_PRIMARY_RUNTIME_DIR ?? developmentRuntimeDirectory()
  if (!existsSync(join(runtime, 'runtime.json'))) throw new Error('Run pnpm --dir apps/desktop run prepare:primary-runtime first')
  const env = desktopEnvironment(root, home, resolve(runtime), process.env)
  const executablePath = createRequire(import.meta.url)('electron') as string
  const nodeVersion = execFileSync(executablePath, ['-p', 'process.versions.node'], {
    encoding: 'utf8', timeout: 10_000, env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
  }).trim()
  prepareDevelopmentProject({
    projectDir: env.DSH_DESKTOP_DSH_DIR!, cliDir: join(repo, 'apps/cli'), hostDir: join(repo, 'apps/desktop-host'),
    dependencyDir: join(repo, 'node_modules/.pnpm/node_modules'), target: resolveDesktopBuildTarget(),
    release: { schemaVersion: 1, version: version('.'), pnpmVersion: version('node_modules/pnpm'),
      nodeVersion, hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION },
  })
  return _electron.launch({ executablePath, cwd: desktop, env, timeout: 30_000,
    args: [`--user-data-dir=${join(root, 'browser')}`, desktop] })
}
