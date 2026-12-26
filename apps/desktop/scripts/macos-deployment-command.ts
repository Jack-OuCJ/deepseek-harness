/** Run the deployment outside the Host whose shutdown it must observe. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Prepare a single-use Terminal script without starting the deployment.
 * @param parent - Existing directory outside the application and checkout.
 * @param root - Packaging checkout with locked dependencies.
 * @param entry - Absolute path to the continuation.
 * @param databases - Additional SQLite files identified during the pre-install review.
 * @returns Private run directory and syntax-checked command path.
 */
export function createDeploymentCommand(parent: string, root: string, entry: string, databases: readonly string[]) {
  const record = mkdtempSync(join(parent, 'deployment-'))
  const script = join(record, 'deploy.command')
  const command = [process.execPath, '--import', 'tsx/esm', entry, record, ...databases].map(quote).join(' ')
  const clean = `/usr/bin/env -i HOME=${quote(homedir())} PATH=/usr/bin:/bin:/usr/sbin:/sbin`
  writeFileSync(script, [
    '#!/bin/bash', 'set -Eeuo pipefail', 'umask 077',
    `cd ${quote(root)}`, `${clean} /bin/mkdir ${quote(join(record, 'started'))}`,
    `${clean} ${command} 2>&1 | ${clean} /usr/bin/tee ${quote(join(record, 'deployment.log'))}`, '',
  ].join('\n'), { flag: 'wx', mode: 0o700 })
  execFileSync('/bin/bash', ['-n', script], { env: {}, timeout: 5000 })
  return { record, script }
}

if (import.meta.main) {
  if (process.platform !== 'darwin') throw new Error('Local Desktop deployment requires macOS')
  const databases = process.argv.slice(2).filter(arg => arg !== '--')
  if (!databases.every(path => isAbsolute(path))) throw new Error('Pass only absolute SQLite database paths')
  const parent = join(homedir(), 'Library', 'Application Support', 'DSH Local Deployments')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const { record, script } = createDeploymentCommand(parent, resolve(import.meta.dirname, '../../..'),
    join(import.meta.dirname, 'deploy-macos-local.ts'), databases)
  console.log(`Deployment record: ${record}`)
  execFileSync('/usr/bin/open', ['-g', '-a', 'Terminal', script], { env: { HOME: homedir() }, timeout: 15_000 })
}
