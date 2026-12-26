/** Combine the reviewed database list with SQLite files open in this Desktop Host. */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

/**
 * @param hostPid - Verified direct child of the running Local Dev application.
 * @param configured - Additional absolute paths, including stores not held open by this Host.
 * @returns Unique database paths. A failed process inspection or missing path stops deployment.
 */
export function deploymentDatabases(hostPid: number, configured: readonly string[]): string[] {
  const fields = execFileSync('/usr/sbin/lsof', ['-nP', '-p', String(hostPid), '-Fn0'], {
    encoding: 'utf8', env: {}, timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
  }).split('\0')
  if (fields[0] !== `p${hostPid}`) throw new Error('Cannot identify the Host database files')
  const paths = fields.filter(field => /^n\/.*\.(?:sqlite3?|db3?)$/isu.test(field)).map(field => field.slice(1))
  return [...new Set([...paths, ...configured].map(path => realpathSync(path)))].sort()
}
