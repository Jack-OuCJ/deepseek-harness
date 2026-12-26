/** Exercise Darwin bundle checks and swaps only on synthetic apps in per-test directories. */
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { backupDeployment, inspectBundle, publishDeployment } from '../scripts/macos-deployment-bundle.ts'
import { executable, writeApp } from './fixtures/local-bundle.ts'
import * as install from '../scripts/macos-local-install.ts'

function setup(cleanup: (fn: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), 'dsh deployment-'))
  cleanup(() => { rmSync(root, { recursive: true, force: true }) })
  const record = join(root, 'record')
  mkdirSync(record, { mode: 0o700 })
  return { root, app: join(root, 'olumi.app'), source: join(root, 'Pending.app'), record, db: join(root, 'data.sqlite') }
}

const oldCommit = 'a'.repeat(40)
const newCommit = 'b'.repeat(40)

async function prepare(cleanup: (fn: () => void) => void) {
  const paths = setup(cleanup)
  const { app, source, db, record } = paths
  await writeApp(app, oldCommit)
  await writeApp(source, newCommit, { version: '1.2.4-beta.1', description: 'different ASAR header' })
  const writer = new DatabaseSync(db)
  try {
    writer.exec('CREATE TABLE items (n INTEGER); INSERT INTO items VALUES (1)')
  } finally {
    writer.close()
  }
  const previous = inspectBundle(app)
  const target = inspectBundle(source)
  await backupDeployment(app, [db], record)
  return { ...paths, previous, target, requireCheckout: vi.fn<() => void>(), requireStopped: vi.fn<(path: string) => void>() }
}

describe.skipIf(process.platform !== 'darwin')('macOS Local Dev deployment', () => {
  it('binds approval to bundle contents, file modes and symlinks, independent of the app path', async ({ onTestFinished }) => {
    const { app, source } = setup(onTestFinished)
    await writeApp(app, oldCommit)
    await writeApp(source, oldCommit)
    const before = inspectBundle(app)
    expect(before).toMatchObject({ version: '1.2.3', commit: oldCommit })
    expect(before.digest).toMatch(/^[a-f0-9]{64}$/u)
    expect(inspectBundle(source)).toEqual(before)
    writeFileSync(executable(app), newCommit)
    const modified = inspectBundle(app)
    expect(modified.digest).not.toBe(before.digest)
    chmodSync(executable(source), 0o500)
    expect(inspectBundle(source).digest).not.toBe(before.digest)
    symlinkSync('MacOS/DeepSeek Harness', join(app, 'Contents', 'current'))
    expect(inspectBundle(app).digest).not.toBe(modified.digest)
  })

  it('rejects a missing executable or a link to content outside the approved app', async ({ onTestFinished }) => {
    const { app, source } = setup(onTestFinished)
    await writeApp(app, oldCommit)
    await writeApp(source, oldCommit)
    symlinkSync('../Pending.app', join(app, 'other'))
    expect(() => inspectBundle(app)).toThrow(/link/iu)
    chmodSync(executable(source), 0o600)
    expect(() => inspectBundle(source)).toThrow(/executable/iu)
  })

  it('keeps an independent app and the committed WAL snapshot, excluding later and uncommitted writes', async ({ onTestFinished }) => {
    const { app, db, record } = setup(onTestFinished)
    await writeApp(app, oldCommit)
    symlinkSync('MacOS/DeepSeek Harness', join(app, 'Contents', 'current'))
    const previous = inspectBundle(app)
    const writer = new DatabaseSync(db)
    try {
      writer.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE items (value TEXT); INSERT INTO items VALUES ('saved');
        BEGIN; INSERT INTO items VALUES ('pending')`)
      const copying = backupDeployment(app, [db], record)
      try {
        writer.exec("COMMIT; INSERT INTO items VALUES ('later')")
        // The pinned read transaction lets writers commit but prevents discarding the WAL it still needs.
        expect(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy).toBe(1)
      } finally {
        await copying
      }
      expect(writer.prepare('SELECT count(*) AS n FROM items').get()).toEqual({ n: 3 })
    } finally {
      writer.close()
    }
    writeFileSync(executable(app), newCommit)
    expect(inspectBundle(join(record, 'backup', 'previous.app'))).toEqual(previous)
    const snapshot = new DatabaseSync(join(record, 'backup', '0.sqlite'), { readOnly: true })
    try {
      expect(snapshot.prepare('SELECT * FROM items').all()).toEqual([{ value: 'saved' }])
      expect(snapshot.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }])
    } finally {
      snapshot.close()
    }
  })

  it('aborts an active backup on the shared deadline and releases both SQLite locks', async ({ onTestFinished }) => {
    const { app, db, record, root } = setup(onTestFinished)
    await writeApp(app, oldCommit)
    const first = join(root, 'first.sqlite')
    const small = new DatabaseSync(first)
    try {
      small.exec('CREATE TABLE items (n INTEGER)')
    } finally {
      small.close()
    }
    const directory = join(record, 'backup')
    const partial = join(directory, '1.sqlite')
    const writer = new DatabaseSync(db)
    try {
      writer.exec(`PRAGMA page_size = 1024; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE items (data BLOB); INSERT INTO items VALUES (zeroblob(1048576))`)
      const clock = vi.spyOn(performance, 'now')
      try {
        // Each database fits on its own. The second one exceeds the total during the first batch.
        clock.mockImplementation(() => {
          if (existsSync(partial)) return 260_000
          if (existsSync(join(directory, '0.sqlite'))) return 130_000
          return 0
        })
        await expect(backupDeployment(app, [first, db], record)).rejects.toThrow('Deployment backup timed out')
      } finally {
        clock.mockRestore()
      }
      expect(existsSync(join(directory, 'manifest.json'))).toBe(false)
      expect(readFileSync(partial)).toHaveLength(0)
      writer.exec('INSERT INTO items VALUES (1)')
      expect(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy).toBe(0)
      const destination = new DatabaseSync(partial)
      try {
        destination.exec('BEGIN EXCLUSIVE; ROLLBACK')
      } finally {
        destination.close()
      }
    } finally {
      writer.close()
    }
  })

  it('does not copy the old app if fingerprinting exhausted the backup budget', async ({ onTestFinished }) => {
    const { app, record } = setup(onTestFinished)
    await writeApp(app, oldCommit)
    const directory = join(record, 'backup')
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => existsSync(directory) ? 260_000 : 0)
    try {
      await expect(backupDeployment(app, [], record)).rejects.toThrow('Deployment backup timed out')
    } finally {
      clock.mockRestore()
    }
    expect(readdirSync(directory)).toEqual([])
  })

  it.for(['expired', 'inconsistent'] as const)(
    'rejects an %s single-batch copy without overwriting the source or reusing the record', async (failure, { onTestFinished }) => {
      const { app, db, record } = setup(onTestFinished)
      await writeApp(app, oldCommit)
      const writer = new DatabaseSync(db)
      try {
        writer.exec('CREATE TABLE items (n INTEGER CHECK (n > 0)); PRAGMA ignore_check_constraints = ON; INSERT INTO items VALUES (-1)')
      } finally {
        writer.close()
      }
      const original = readFileSync(db)
      const directory = join(record, 'backup')
      // SQLite skips progress callbacks for a single batch. Expiration must still stop the integrity check.
      const clock = vi.spyOn(performance, 'now')
      try {
        if (failure === 'expired') clock.mockImplementation(() => existsSync(join(directory, '0.sqlite')) ? 260_000 : 0)
        const reason = failure === 'expired' ? 'Deployment backup timed out' : 'Invalid SQLite backup'
        await expect(backupDeployment(app, [db], record)).rejects.toThrow(reason)
      } finally {
        clock.mockRestore()
      }
      expect(existsSync(join(directory, 'manifest.json'))).toBe(false)
      await expect(backupDeployment(app, [], record)).rejects.toMatchObject({ code: 'EEXIST' })
      expect(readFileSync(db)).toEqual(original)
    },
  )

  it('fails closed when the system SQLite cannot check the copied schema', async ({ onTestFinished }) => {
    const { app, db, record } = setup(onTestFinished)
    await writeApp(app, oldCommit)
    const writer = new DatabaseSync(db)
    try {
      // Only the source connection knows this function. The standalone verifier cannot run the constraint.
      writer.function('source_only', n => n)
      writer.exec('CREATE TABLE items (n INTEGER CHECK (source_only(n))); INSERT INTO items VALUES (1)')
    } finally {
      writer.close()
    }
    const original = readFileSync(db)
    await expect(backupDeployment(app, [db], record)).rejects.toThrow('Cannot verify SQLite backup')
    expect(existsSync(join(record, 'backup', 'manifest.json'))).toBe(false)
    expect(readFileSync(db)).toEqual(original)
  })

  it('refuses a symlink or non-private record before copying user data', async ({ onTestFinished }) => {
    const { root, app, record } = setup(onTestFinished)
    await writeApp(app, oldCommit)
    const link = join(root, 'linked-record')
    symlinkSync(record, link)
    await expect(backupDeployment(app, [], link)).rejects.toThrow('private directory')
    chmodSync(record, 0o755)
    await expect(backupDeployment(app, [], record)).rejects.toThrow('private directory')
    expect(readdirSync(record)).toEqual([])
  })

  it('publishes the approved build and retains the backup, pending app and current database', async ({ onTestFinished }) => {
    const input = await prepare(onTestFinished)
    const { app, source, db, record, target, previous } = input
    const writer = new DatabaseSync(db)
    try {
      writer.exec('INSERT INTO items VALUES (2)')
    } finally {
      writer.close()
    }
    const live = readFileSync(db)
    await publishDeployment(input)
    expect(input.requireStopped).toHaveBeenCalled()
    expect(inspectBundle(app)).toEqual(target)
    expect(inspectBundle(source)).toEqual(target)
    expect(inspectBundle(join(record, 'backup', 'previous.app'))).toEqual(previous)
    expect(readFileSync(db)).toEqual(live)
    expect(readdirSync(input.root).filter(path => path.startsWith('.dsh-'))).toEqual([])
  })

  it.for(['candidate', 'installation', 'app backup', 'database backup', 'manifest', 'running app'] as const)(
    'does not replace the destination after a change to the %s', async (changed, { onTestFinished }) => {
      const input = await prepare(onTestFinished)
      const { app, source, record, db } = input
      const directory = join(record, 'backup')
      const live = readFileSync(db)
      if (changed === 'candidate') writeFileSync(executable(source), 'changed')
      if (changed === 'installation') writeFileSync(executable(app), 'changed')
      if (changed === 'app backup') writeFileSync(executable(join(directory, 'previous.app')), 'changed')
      if (changed === 'database backup') writeFileSync(join(directory, '0.sqlite'), 'changed')
      if (changed === 'manifest') writeFileSync(join(directory, 'manifest.json'), '[]')
      if (changed === 'running app') input.requireStopped.mockImplementation(() => { throw new Error('Another instance started') })
      const before = inspectBundle(app)
      await expect(publishDeployment(input)).rejects.toThrow('before replacement')
      expect(inspectBundle(app)).toEqual(before)
      expect(readFileSync(db)).toEqual(live)
    },
  )

  it.for(['native loader', 'linked parent', 'changed app'] as const)(
    'rechecks the installed app and reports skipped steps on setup failure: %s', async (failure, { onTestFinished }) => {
      const input = await prepare(onTestFinished)
      if (failure === 'linked parent') {
        const link = join(input.root, 'alias')
        symlinkSync(input.root, link)
        input.app = join(link, 'olumi.app')
      } else {
        const loader = vi.spyOn(install, 'loadMacOSRename')
        onTestFinished(() => { loader.mockRestore() })
        loader.mockRejectedValue(new Error('Native loader unavailable'))
        if (failure === 'changed app') writeFileSync(executable(input.app), 'changed')
      }
      const before = inspectBundle(input.app)
      const result = failure === 'changed app' ? 'unconfirmed' : 'verified in place'
      const reason = failure === 'linked parent' ? 'Not a real directory' : 'Native loader unavailable'
      await expect(publishDeployment(input)).rejects.toThrow(new RegExp(`${reason}.*previous app ${result}.*not installed or reopened`, 'u'))
      expect(input.requireStopped).not.toHaveBeenCalled()
      expect(inspectBundle(input.app)).toEqual(before)
    },
  )

  it.skipIf(process.getuid?.() === 0)('rechecks the installed app when the parent denies staging creation', async ({ onTestFinished }) => {
    const input = await prepare(onTestFinished)
    chmodSync(input.root, 0o500)
    try {
      await expect(publishDeployment(input)).rejects.toThrow(/mkdtemp.*previous app verified in place.*not installed or reopened/u)
      expect(input.requireStopped).not.toHaveBeenCalled()
      expect(inspectBundle(input.app)).toEqual(input.previous)
    } finally {
      chmodSync(input.root, 0o700)
    }
  })

  it('checks that the original remains installed if Darwin refuses the exchange', async ({ onTestFinished }) => {
    const input = await prepare(onTestFinished)
    const loader = vi.spyOn(install, 'loadMacOSRename')
    onTestFinished(() => { loader.mockRestore() })
    loader.mockResolvedValue(() => { throw new Error('Swap denied') })
    await expect(publishDeployment(input)).rejects.toThrow(/Swap denied.*previous app verified in place/u)
    expect(inspectBundle(input.app)).toEqual(input.previous)
  })

  it('detects a different destination during the last process check', async ({ onTestFinished }) => {
    const input = await prepare(onTestFinished)
    const other = join(input.root, 'Other.app')
    await writeApp(other, 'c'.repeat(40))
    const rename = await install.loadMacOSRename()
    input.requireStopped.mockImplementationOnce(() => { rename(other, input.app, true) })
    await expect(publishDeployment(input)).rejects.toThrow(/before replacement.*previous app unconfirmed/u)
    expect(inspectBundle(input.app).commit).toBe('c'.repeat(40))
    expect(inspectBundle(other)).toEqual(input.previous)
  })

  it('restores and verifies the original on a failed post-swap read without restoring stale data', async ({ onTestFinished }) => {
    const input = await prepare(onTestFinished)
    const { app, record, db, previous } = input
    const live = readFileSync(db)
    const rename = await install.loadMacOSRename()
    const loader = vi.spyOn(install, 'loadMacOSRename')
    onTestFinished(() => { loader.mockRestore() })
    let swaps = 0
    loader.mockResolvedValue((source, destination, replacing) => {
      rename(source, destination, replacing)
      if (++swaps === 1) writeFileSync(executable(destination), 'damaged')
    })
    await expect(publishDeployment(input)).rejects.toThrow('previous app restored and verified')
    expect(swaps).toBe(2)
    expect(input.requireStopped).toHaveBeenCalledTimes(2)
    expect(inspectBundle(app)).toEqual(previous)
    expect(inspectBundle(join(record, 'backup', 'previous.app'))).toEqual(previous)
    expect(readFileSync(db)).toEqual(live)
  })

  it.for(['destination occupied', 'damaged candidate'])(
    'restores the legacy path after a failed migration: %s', async (failure, { onTestFinished }) => {
      const input = await prepare(onTestFinished)
      const destination = input.app
      const legacy = join(input.root, 'DeepSeek Harness Local Dev.app')
      const rename = await install.loadMacOSRename()
      rename(destination, legacy, false)
      input.app = legacy
      const loader = vi.spyOn(install, 'loadMacOSRename')
      onTestFinished(() => { loader.mockRestore() })
      loader.mockResolvedValue((source, path, replacing) => {
        if (path === destination && failure === 'destination occupied') mkdirSync(destination)
        rename(source, path, replacing)
        if (path === destination) writeFileSync(executable(path), 'damaged')
      })
      await expect(publishDeployment(input)).rejects.toThrow('previous app restored and verified')
      expect(inspectBundle(legacy)).toEqual(input.previous)
      expect(inspectBundle(input.source)).toEqual(input.target)
      expect(inspectBundle(join(input.record, 'backup', 'previous.app'))).toEqual(input.previous)
      if (failure === 'destination occupied') expect(readdirSync(destination)).toEqual([])
      else {
        expect(existsSync(destination)).toBe(false)
        expect(input.requireStopped).toHaveBeenLastCalledWith(destination)
      }
    },
  )

  it.for(['new process', 'different app', 'rejected rollback', 'damaged restoration'] as const)(
    'reports unconfirmed recovery and preserves both paths after a %s', async (failure, { onTestFinished }) => {
      const input = await prepare(onTestFinished)
      const { app, db, record, previous, root } = input
      const other = join(root, 'Other.app')
      await writeApp(other, 'c'.repeat(40))
      const live = readFileSync(db)
      const rename = await install.loadMacOSRename()
      const loader = vi.spyOn(install, 'loadMacOSRename')
      onTestFinished(() => { loader.mockRestore() })
      let swaps = 0
      let staged = ''
      loader.mockResolvedValue((source, destination, replacing) => {
        staged = source
        if (++swaps === 2 && failure === 'rejected rollback') throw new Error('Swap rejected')
        rename(source, destination, replacing)
        if (failure === 'different app' && swaps === 1) rename(other, destination, true)
        else writeFileSync(executable(destination), 'damaged')
        if (failure === 'new process') input.requireStopped.mockImplementation(() => { throw new Error('App running') })
      })
      await expect(publishDeployment(input)).rejects.toThrow(/rollback unconfirmed: .*Do not reopen/u)
      if (failure === 'new process' || failure === 'different app') expect(swaps).toBe(1)
      if (failure === 'different app') expect(inspectBundle(app).commit).toBe('c'.repeat(40))
      expect(existsSync(staged)).toBe(true)
      expect(inspectBundle(join(record, 'backup', 'previous.app'))).toEqual(previous)
      expect(readFileSync(db)).toEqual(live)
    },
  )

  it.for([{ dshLocalDeployment: false }, { dshBuildDirty: true }, { dshBuildCommit: '1234567' }, { version: '' }])(
    'refuses an unmarked or ambiguous build: %j', async (metadata, { onTestFinished }) => {
      const { app } = setup(onTestFinished)
      await writeApp(app, oldCommit, metadata)
      expect(() => inspectBundle(app)).toThrow()
    },
  )
})
