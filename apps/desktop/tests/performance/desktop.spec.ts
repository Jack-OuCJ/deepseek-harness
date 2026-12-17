/** The opt-in Desktop diagnostic keeps sampling decisions separate from product settings. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { desktopEnvironment, samplingPlan, shutdown } from './desktop.ts'

it('uses a short feasibility run unless the operator selects formal sampling', () => {
  expect(samplingPlan(['quick'])).toEqual({ mode: 'quick', scenario: 'long', repeats: 3 })
  expect(samplingPlan(['formal', 'empty-right'])).toEqual({ mode: 'formal', scenario: 'empty-right', repeats: 10 })
  expect(samplingPlan(['formal', 'long-wide', '12']).repeats).toBe(12)
  for (const args of [['auto'], ['quick', 'other'], ['formal', 'long', '0'], ['formal', 'empty', '2.5']]) {
    expect(() => samplingPlan(args)).toThrow()
  }
})

it('isolates application state and ignores ambient credentials and launch overrides', () => {
  const root = join(process.cwd(), 'scratch')
  const env = desktopEnvironment(root, join(root, 'dsh'), 'runtime', {
    PATH: 'bin', HOME: 'personal', DSH_AGENTS_HOME: 'personal', ELECTRON_RUN_AS_NODE: '1',
    DEEPSEEK_API_KEY: 'personal', GH_TOKEN: 'personal', NODE_OPTIONS: 'personal',
  })
  expect(env).toMatchObject({ HOME: root, DSH_HOME: join(root, 'dsh'), DSH_AGENTS_HOME: join(root, 'agents'), PATH: 'bin' })
  expect(Object.values(env)).not.toContain('personal')
  expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE')
})

it('waits for the owned process to exit even when graceful shutdown rejects', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: {}, stdio: 'ignore' })
  await once(child, 'spawn')
  const failure = new Error('Desktop close failed')
  try {
    await expect(shutdown(child, () => Promise.reject(failure))).rejects.toBe(failure)
    expect(child.signalCode !== null || child.exitCode !== null).toBe(true)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await once(child, 'exit')
    }
  }
})
