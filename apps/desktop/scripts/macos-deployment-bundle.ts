/** Verify and exchange local Desktop bundles while the caller owns the pending build lock. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { valid } from 'semver'
import { z } from 'zod'
import { cleanInstallStaging, loadMacOSRename, requireLocalBundle } from './macos-local-install.ts'

const require = createRequire(import.meta.url)
const builder = createRequire(require.resolve('app-builder-lib/package.json'))
const asar = builder('@electron/asar') as {
  uncache(path: string): void
  extractFile(path: string, name: string, followLinks: boolean): Buffer
}
const manifest = z.object({
  version: z.string().refine(value => valid(value) === value),
  dshBuildCommit: z.string().regex(/^[0-9a-f]{40}$/u),
  dshBuildDirty: z.literal(false),
  dshLocalDeployment: z.literal(true),
})

/** Installed or pending Local Dev identity, including the files outside the ASAR. */
export interface Bundle {
  readonly version: string
  readonly commit: string
  readonly digest: string
}

function fileDigest(path: string, buffer: Buffer, deadline = Infinity): string {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      remaining(deadline)
      const count = readSync(fd, buffer)
      if (count === 0) return hash.digest('hex')
      hash.update(buffer.subarray(0, count))
    }
  } finally {
    closeSync(fd)
  }
}

function bundleDigest(root: string, deadline: number): string {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  function visit(name: string): void {
    remaining(deadline)
    const path = join(root, name)
    const entry = lstatSync(path)
    // The mode includes the file type. JSON frames names and link targets without delimiter ambiguity.
    hash.update(JSON.stringify([name, entry.mode]))
    if (entry.isDirectory()) {
      for (const child of readdirSync(path).sort()) visit(join(name, child))
    } else if (entry.isSymbolicLink()) {
      const target = readlinkSync(path)
      if (isAbsolute(target) || !realpathSync(path).startsWith(`${root}/`)) throw new Error(`External bundle link: ${path}`)
      hash.update(JSON.stringify(target))
    } else if (entry.isFile()) {
      hash.update(fileDigest(path, buffer, deadline))
    } else {
      throw new Error(`Unsupported bundle entry: ${path}`)
    }
  }
  visit('')
  return hash.digest('hex')
}

/**
 * Read the on-disk package rather than any cached index for an earlier app at this path.
 * @param path - Local Dev application directory.
 * @returns Its validated build identity and SHA-256 fingerprint.
 */
export function inspectBundle(path: string): Bundle {
  return readBundle(path, Infinity)
}

function readBundle(path: string, deadline: number): Bundle {
  if (!lstatSync(path).isDirectory()) throw new Error(`Expected an application directory: ${path}`)
  const root = realpathSync(path)
  const digest = bundleDigest(root, deadline)
  remaining(deadline)
  requireLocalBundle(root)
  const contents = join(root, 'Contents')
  const name = execFileSync('/usr/bin/plutil', [
    '-extract', 'CFBundleExecutable', 'raw', '-expect', 'string', '-o', '-', join(contents, 'Info.plist'),
  ], { encoding: 'utf8', timeout: Math.min(5000, remaining(deadline)), env: {} }).trim()
  const executable = lstatSync(join(contents, 'MacOS', 'DeepSeek Harness'))
  if (name !== 'DeepSeek Harness' || !executable.isFile() || (executable.mode & 0o100) === 0) {
    throw new Error(`Invalid Desktop executable in ${path}`)
  }
  const archive = join(contents, 'Resources', 'app.asar')
  asar.uncache(archive)
  const metadata = manifest.parse(JSON.parse(asar.extractFile(archive, 'package.json', false).toString('utf8')))
  return { version: metadata.version, commit: metadata.dshBuildCommit, digest }
}

function verifyBundle(path: string, expected: Bundle, deadline = Infinity): void {
  const actual = readBundle(path, deadline)
  if (actual.digest !== expected.digest || actual.version !== expected.version || actual.commit !== expected.commit) {
    throw new Error(`Bundle no longer matches the expected build: ${path}`)
  }
}

function copyBundle(source: string, destination: string, expected: Bundle, deadline = Infinity): void {
  execFileSync('/usr/bin/ditto', [source, destination], { timeout: Math.min(120_000, remaining(deadline)), env: {} })
  verifyBundle(destination, expected, deadline)
}

function remaining(deadline: number): number {
  if (deadline === Infinity) return Infinity
  const ms = Math.floor(deadline - performance.now())
  if (ms <= 0) throw new Error('Deployment backup timed out; no quit requested')
  return ms
}

async function snapshot(source: string, destination: string, deadline: number): Promise<string> {
  remaining(deadline)
  const file = lstatSync(source)
  if (!file.isFile() || !file.size) throw new Error(`Expected a nonempty SQLite database: ${source}`)
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    // Pin a read snapshot so ongoing writes cannot keep restarting the online backup.
    db.exec('BEGIN; SELECT count(*) FROM sqlite_schema')
    closeSync(openSync(destination, 'wx', 0o600))
    // Throwing between batches stops SQLite itself. Await its cleanup before closing the source.
    await backup(db, destination, { progress: () => { remaining(deadline) } })
  } finally {
    db.close()
  }
  verifySnapshot(destination, remaining(deadline))
  return fileDigest(destination, Buffer.allocUnsafe(1024 * 1024), deadline)
}

// DatabaseSync cannot interrupt an integrity check. Limit the verifier to the remaining budget
// and require a standalone copy without WAL. The system CLI never opens the live database.
function verifySnapshot(destination: string, timeout: number): void {
  let result: string
  try {
    result = execFileSync('/usr/bin/sqlite3', [
      '-batch', '-bail', '-init', '/dev/null', destination, 'PRAGMA journal_mode = DELETE; PRAGMA integrity_check;',
    ], { encoding: 'utf8', env: {}, stdio: 'pipe', timeout })
  } catch (cause) {
    throw new Error(`Cannot verify SQLite backup with the system sqlite3: ${destination}`, { cause })
  }
  if (result.trim() !== 'delete\nok') throw new Error(`Invalid SQLite backup: ${destination}`)
}

function requirePrivateDirectory(path: string): void {
  const dir = lstatSync(path)
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
    throw new Error(`Expected a private directory owned by the current user: ${path}`)
  }
}

/**
 * Retain independent verified copies under one four-minute budget. Expiration stops the online
 * backup between batches and releases its read transaction before rejection. An interrupted
 * backup has no completed manifest.
 * @param app - Current local installation.
 * @param databases - Each SQLite source gets its own consistent read snapshot.
 * @param record - Fresh private directory owned by this deployment.
 * @returns Resolves only after all copies pass verification.
 */
export async function backupDeployment(app: string, databases: readonly string[], record: string): Promise<void> {
  // Reserve the last minute of the five-minute approval window for the pre-quit checks.
  const deadline = performance.now() + 240_000
  requirePrivateDirectory(record)
  const directory = join(record, 'backup')
  mkdirSync(directory, { mode: 0o700 })
  copyBundle(app, join(directory, 'previous.app'), readBundle(app, deadline), deadline)
  const copies = []
  for (const [index, source] of databases.entries()) {
    const digest = await snapshot(source, join(directory, `${index}.sqlite`), deadline)
    copies.push({ source, digest })
  }
  remaining(deadline)
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(copies), { flag: 'wx', mode: 0o600 })
}

function verifyBackup(record: string, previous: Bundle): void {
  requirePrivateDirectory(record)
  const directory = join(record, 'backup')
  requirePrivateDirectory(directory)
  const indexPath = join(directory, 'manifest.json')
  if (!lstatSync(indexPath).isFile()) throw new Error('Missing deployment backup manifest')
  const copies = z.array(z.object({ source: z.string(), digest: z.string() })).parse(JSON.parse(readFileSync(indexPath, 'utf8')))
  if (readdirSync(directory).length !== copies.length + 2) throw new Error('Unexpected deployment backup contents')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  for (const [index, copy] of copies.entries()) {
    const path = join(directory, `${index}.sqlite`)
    if (!lstatSync(path).isFile() || fileDigest(path, buffer) !== copy.digest) throw new Error(`Changed SQLite backup: ${path}`)
  }
  verifyBundle(join(directory, 'previous.app'), previous)
}

function directoryId(path: string): string {
  const directory = lstatSync(path, { bigint: true })
  if (!directory.isDirectory()) throw new Error(`Expected an application directory: ${path}`)
  return `${directory.dev}:${directory.ino}`
}

interface Publication {
  app: string
  source: string
  previous: Bundle
  target: Bundle
  record: string
  requireCheckout: (target: Bundle) => void
  requireStopped: () => void
}

/**
 * Publish only the approved build under the caller's lock. The pending app and backups are retained.
 * @param input - Installation, locked candidate, their approved identities, deployment record, checkout and stop checks.
 * @returns Resolves after re-reading the installed build. A failed verification triggers one exchange back only
 * if the old bundle is intact and the stop check still succeeds. Unconfirmed recovery retains both paths.
 */
export async function publishDeployment(input: Publication): Promise<void> {
  const { app, source, previous, target, requireStopped } = input
  let rename: Awaited<ReturnType<typeof loadMacOSRename>>
  let staging: string | undefined
  let staged: string
  function requirePaths(installed: string, sibling: string): void {
    if (directoryId(app) !== installed || directoryId(staged) !== sibling) throw new Error('Unexpected app directory replacement')
  }
  let original: string
  let candidate: string
  try {
    input.requireCheckout(target)
    rename = await loadMacOSRename()
    const applications = dirname(app)
    if (!lstatSync(applications).isDirectory()) throw new Error(`Not a real directory: ${applications}`)
    staging = mkdtempSync(join(applications, '.dsh-local-install-'))
    staged = join(staging, basename(app))
    verifyBackup(input.record, previous)
    verifyBundle(source, target)
    copyBundle(source, staged, target)
    candidate = directoryId(staged)
    original = directoryId(app)
    verifyBundle(app, previous)
    requireStopped()
    requirePaths(original, candidate)
    rename(staged, app, true)
  } catch (cause) {
    const message = `Installation stopped before replacement: ${cause}`
    try {
      verifyBundle(app, previous)
    } catch (verification) {
      const paths = [app, staging, input.record].filter(Boolean).join(', ')
      throw new AggregateError([cause, verification], `${message}; previous app unconfirmed: ${verification}. `
        + `Candidate not installed or reopened. Do not reopen. Inspect ${paths}.`)
    }
    if (staging !== undefined) cleanInstallStaging(staging)
    throw new Error(`${message}; previous app verified in place. Candidate not installed or reopened.`, { cause })
  }
  try {
    verifyBundle(app, target)
    requirePaths(candidate, original)
  } catch (cause) {
    try {
      verifyBundle(staged, previous)
      requireStopped()
      requirePaths(candidate, original)
      rename(staged, app, true)
      verifyBundle(app, previous)
      requirePaths(original, candidate)
    } catch (recovery) {
      throw new AggregateError([cause, recovery], `Installation failed: ${cause}; rollback unconfirmed: ${recovery}. `
        + `Do not reopen. Inspect ${app}, ${staging} and backups in ${input.record}.`)
    }
    cleanInstallStaging(staging)
    throw new Error(`Installation failed: ${cause}; previous app restored and verified`, { cause })
  }
  cleanInstallStaging(staging)
}
