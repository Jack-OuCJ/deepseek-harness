/** Run only the generated continuation with a harmless entry and isolated home. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createDeploymentCommand } from '../scripts/macos-deployment-command.ts'

it.skipIf(process.platform !== 'darwin')('passes the one-use grant privately, not in the command or the log', ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-grant-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const grant = { operation: 'restart', token: 'a'.repeat(64) }
  const directory = mkdtempSync(join(root, 'deployment-'))
  const entry = join(root, 'probe.mjs')
  writeFileSync(entry, 'process.exitCode = 23')
  const { record, script } = createDeploymentCommand(root, process.cwd(), entry, [], { ...grant, record: directory })
  expect(record).toBe(directory)
  const file = join(record, 'grant.json')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(grant)
  expect(readFileSync(script, 'utf8')).not.toContain(grant.token)
  expect(readFileSync(script, 'utf8')).toContain('--automatic')
  expect(spawnSync('/bin/bash', [script], { timeout: 10_000 }).status).toBe(23)
  expect(readFileSync(join(record, 'done'), 'utf8').trim()).toBe('23')
})

it.skipIf(process.platform !== 'darwin')('runs the pinned interpreter once, preserving a failure through tee', ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "dsh's deployment-"))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const entry = join(root, 'probe.mjs')
  // Core Foundation can initialize its own encoding variable even under env -i.
  writeFileSync(entry, `const keys = Object.keys(process.env).filter(key => key !== '__CF_USER_TEXT_ENCODING')
console.log(JSON.stringify([keys.sort(), ...process.argv.slice(2)])); process.exitCode = 23`)
  const database = join(root, "DB's $(echo wrong).db")
  const { record, script } = createDeploymentCommand(root, process.cwd(), entry, [database])
  expect(statSync(record).mode & 0o777).toBe(0o700)
  const run = () => spawnSync('/bin/bash', [script], { encoding: 'utf8', timeout: 10_000, env: {
    ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--invalid-test-option', GIT_DIR: root,
    API_KEY: 'fake', ACCESS_TOKEN: 'fake', PASSWORD: 'fake', SECRET: 'fake',
  } })
  const first = run()
  expect(first.status, first.stderr).toBe(23)
  expect(JSON.parse(first.stdout)).toEqual([['HOME', 'PATH'], record, database])
  expect(run().status).not.toBe(23)
  expect(readFileSync(join(record, 'deployment.log'), 'utf8')).toBe(first.stdout)
})
