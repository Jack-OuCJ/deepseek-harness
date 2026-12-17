/** Local CLI substitute: record command identity and presence flags, never environment values. */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const identity = (process.platform === 'win32'
  ? execFileSync('cmd.exe', ['/d', '/c', 'fixture-identity.cmd'])
  : execFileSync('fixture-identity')).toString().trim()
if (identity !== 'ordinary' && identity !== 'managed') throw new Error('Unexpected fixture identity')
writeFileSync(`${identity}.json`, JSON.stringify({
  identity,
  removed: !Object.hasOwn(process.env, 'FIXTURE_REMOVED'),
  empty: process.env.FIXTURE_EMPTY === '',
  scrubbed: !Object.hasOwn(process.env, 'FIXTURE_TOKEN'),
  kept: process.env.FIXTURE_KEEP === 'ambient',
}), { flag: 'wx', mode: 0o600 })
