/** Options and isolated launch settings for the local Electron rendering diagnostic. */
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { z } from 'zod'

/** Available transcript, panel and window combinations. */
export const scenarioName = z.enum(['long', 'long-right', 'long-wide', 'long-right-wide',
  'empty', 'empty-right', 'empty-wide', 'empty-right-wide'])

/**
 * @param scenario - Validated run name.
 * @returns The requested UI state for setup and measurement.
 */
export function scenarioState(scenario: z.infer<typeof scenarioName>) {
  return { long: scenario.startsWith('long'), right: scenario.includes('-right'), wide: scenario.endsWith('-wide') }
}

/**
 * @param page - macOS Desktop page.
 * @returns The available left sidebar controls, excluding hidden copies.
 */
export function sidebar(page: Page) {
  return { open: page.locator('[data-sidebar-opener]'), close: page.locator('[data-sidebar-toggle]:visible:not([inert] *)') }
}

/**
 * Parse the run before allocating an Electron profile.
 * @param args - Mode, optional scenario and optional repetitions per direction.
 * @returns A bounded sample plan for one fresh Desktop instance.
 */
export function samplingPlan(args: string[]): { mode: 'quick' | 'formal'; scenario: z.infer<typeof scenarioName>; repeats: number } {
  const [mode, scenario = 'long', count] = args
  if ((mode !== 'quick' && mode !== 'formal') || args.length > 3) {
    throw new Error('Expected quick|formal [long|empty[-right][-wide]] [repetitions]')
  }
  const repeats = Number(count ?? (mode === 'quick' ? 3 : 10))
  if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 100) throw new Error('Expected 1–100 repetitions per direction')
  return { mode, scenario: scenarioName.parse(scenario), repeats }
}

/**
 * Keep the synthetic provider offline and isolate both the Host and the login shell.
 * @param root - Private temporary root for this run.
 * @param home - Seeded Harness home under root.
 * @param runtime - Prepared Desktop primary runtime.
 * @param parent - Source of the executable search path only.
 * @returns Environment for the unpackaged macOS application.
 */
export function desktopEnvironment(root: string, home: string, runtime: string, parent: NodeJS.ProcessEnv): Record<string, string> {
  return {
    PATH: parent.PATH ?? '/usr/bin:/bin', HOME: root, CFFIXED_USER_HOME: root, ZDOTDIR: root, TMPDIR: root,
    DSH_HOME: home, DSH_AGENTS_HOME: join(root, 'agents'), DSH_DESKTOP_DSH_DIR: join(root, 'project'),
    DSH_DESKTOP_PRIMARY_RUNTIME_DIR: runtime, DSH_TELEMETRY_MODE: 'DISABLED', DSH_DESKTOP_OPEN_DEVTOOLS: '0',
    DEEPSEEK_API_KEY: 'desktop-fixture-only', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1',
  }
}

/**
 * Shut down the owned Desktop child before the profile can be removed.
 * @param child - Process handle retained at launch.
 * @param close - Playwright graceful shutdown request.
 */
export async function shutdown(child: ChildProcess, close: () => Promise<void>) {
  const running = () => child.exitCode === null && child.signalCode === null
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => { deadline.reject(new Error('Desktop shutdown timed out')) }, 15_000)
  try {
    await Promise.race([close(), deadline.promise])
    if (running()) await Promise.race([once(child, 'exit'), deadline.promise])
    if (child.exitCode !== 0) throw new Error(`Electron exit: code=${child.exitCode}, signal=${child.signalCode}`)
  } catch (error) {
    if (running()) {
      try {
        child.kill('SIGKILL')
        if (running()) await once(child, 'exit', { signal: AbortSignal.timeout(5000) })
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Could not confirm Desktop exit')
      }
    }
    throw error
  } finally { clearTimeout(timer) }
}
