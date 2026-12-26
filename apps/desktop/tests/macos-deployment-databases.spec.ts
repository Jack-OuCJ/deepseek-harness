/** Find open Host stores even when their paths are absent from the default profile. */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { deploymentDatabases } from '../scripts/macos-deployment-databases.ts'

it.skipIf(process.platform !== 'darwin')('includes open and explicitly configured databases once, but not WAL sidecars', ({ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-databases-')))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const paths = ['live session.sqlite', 'other.db', 'closed.store'].map(name => join(root, name))
  const databases = paths.map(path => new DatabaseSync(path))
  try {
    for (const db of databases) db.exec('PRAGMA journal_mode=WAL; CREATE TABLE value (id INTEGER)')
    databases.pop()!.close()
    const actual = deploymentDatabases(process.pid, paths.slice(1))
    expect(actual.filter(path => path.startsWith(root)).sort()).toEqual(paths.sort())
    expect(() => deploymentDatabases(process.pid, [join(root, 'missing')])).toThrow()
  } finally {
    for (const db of databases) db.close()
  }
})
