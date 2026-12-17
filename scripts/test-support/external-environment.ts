/** Local child executable and two identities for the external provider integration tests. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as shellEnv from '@deepseek-ai/dsh-shell-env'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Create a registered parent and a policy that does not apply to other Agents. */
export async function externalEnvironment() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-external-env-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(shellEnv)
  const harness = await mountAgentLoopTestHarness(ctx)
  const createParent = (id: string) => harness.create(brandString<SessionId>(id), {}, { cwd: root })
  const parent = await createParent('managed-parent')
  const commandPath = async (identity: string) => {
    const dir = join(root, identity)
    await mkdir(dir)
    if (process.platform === 'win32') {
      await writeFile(join(dir, 'fixture-identity.cmd'), `@echo ${identity}\r\n`)
    } else {
      await writeFile(join(dir, 'fixture-identity'), `#!/bin/sh\necho ${identity}\n`, { mode: 0o700 })
    }
    return dir + delimiter + (process.env.PATH ?? '')
  }
  const path = await commandPath('managed')
  const env = { PATH: await commandPath('ordinary'), FIXTURE_REMOVED: 'config', FIXTURE_EMPTY: 'config' }
  onTestFinished(() => { vi.unstubAllEnvs() })
  vi.stubEnv('FIXTURE_REMOVED', 'ambient')
  vi.stubEnv('FIXTURE_TOKEN', 'ambient')
  vi.stubEnv('FIXTURE_KEEP', 'ambient')
  ctx.shellEnv.registerExecutionEnv({
    name: 'test-policy',
    resolve: (agent, target) => {
      if (agent !== parent || target !== 'subagent') return undefined
      return { PATH: path, FIXTURE_REMOVED: undefined, FIXTURE_EMPTY: '' }
    },
  })
  const probe = fileURLToPath(new URL('./identity-probe.mjs', import.meta.url))
  const start = (provider: string, caller = parent) => ctx.subagents.startActivation({
    provider, parent: caller, delivery: 'caller', label: 'Identity probe',
    prompt: [{ type: 'text', text: 'Check identity' }], signal: new AbortController().signal,
  })
  async function check(identity = 'managed') {
    const managed = identity === 'managed'
    const observed = await readFile(join(root, `${identity}.json`), 'utf8')
    expect(JSON.parse(observed)).toEqual({ identity, removed: managed, empty: managed, scrubbed: true, kept: true })
    expect(process.env.FIXTURE_REMOVED).toBe('ambient')
  }
  return { ctx, root, env, start, probe, check, createParent }
}
