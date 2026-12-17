/** Manual macOS Desktop diagnostic. Run against a stable build; no result is uploaded. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { globSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import { capture } from './capture.ts'
import { compare } from './compare.ts'
import { samplingPlan, scenarioState, shutdown, sidebar } from './desktop.ts'
import { clientFingerprint, evidenceCommand, writeEvidence } from './evidence.ts'
import { openFixture, seedFixture } from './fixture.ts'
import { launchDesktop } from './launch.ts'
import { measure } from './measure.ts'

const repo = resolve(import.meta.dirname, '../../../..')

function revision() {
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repo, maxBuffer: 64 * 1024 * 1024, timeout: 15_000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  if (git('ls-files', '--others', '--exclude-standard').length) throw new Error('Stage or move untracked files before recording')
  const head = git('rev-parse', 'HEAD').toString().trim()
  const patch = git('diff', '--no-ext-diff', '--binary', 'HEAD')
  // Include tracked modes, paths, blob ids and unstaged edits. Only test specs may differ for reuse.
  const paths = ['--', '.', ':(exclude)*.spec.ts', ':(exclude)*.spec.tsx']
  const inputs = createHash('sha256').update(git('ls-files', '--stage', '-z', ...paths))
    .update(git('diff', '--no-ext-diff', '--binary', ...paths)).digest('hex')
  const id = patch.length ? `${head}+${createHash('sha256').update(patch).digest('hex')}` : head
  return { revision: id, inputs }
}

function builds() {
  const clients = globSync('packages/*/*/lib/client.js', { cwd: repo }).sort()
  if (!clients.includes('packages/client/ui-sidebar/lib/client.js')) throw new Error('Build the client plugins first')
  return ['apps/desktop/lib', 'apps/web/dist', ...clients.map(dirname)].map(dir => join(repo, dir))
}

async function prepare(app: ElectronApplication, page: Page, scenario: ReturnType<typeof samplingPlan>['scenario']) {
  const { wide, long, right } = scenarioState(scenario)
  const width = wide ? 1780 : 1280
  const height = wide ? 960 : 820
  await using window = await app.browserWindow(page)
  await window.evaluate((win: Electron.BrowserWindow, size) => { win.setContentSize(size.width, size.height) }, { width, height })
  await page.waitForFunction(size => innerWidth === size.width && innerHeight === size.height, { width, height })
  if (!long) {
    await page.locator('button[aria-keyshortcuts="Meta+N"]').first().click()
    await page.locator('[data-chat-flow-key]:visible').first().waitFor({ state: 'hidden' })
    await page.locator('[data-composer-input]:visible').first().waitFor()
  }
  const { open, close } = sidebar(page)
  await close.click()
  await open.waitFor()
  if (right) {
    await page.locator('[data-sidebar-right-expand]:visible').click()
    await page.locator('[data-sidebar-right-open]:visible').waitFor()
  }
}

function readReport(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8'))
}

async function main(args: string[]) {
  const [action, first, second, ...rest] = args
  if (action === 'compare' && first && second && !rest.length) {
    console.log(JSON.stringify(compare(readReport(first), readReport(second))))
    return
  }
  if (action === 'upload' || action === 'readback') {
    evidenceCommand(args)
    return
  }
  if (action === 'verify' && first && second) {
    const target = revision()
    evidenceCommand(['verify', first, target.revision, second, ...builds(), ...rest], target.inputs)
    return
  }
  const plan = samplingPlan(args)
  const version = revision()
  const fingerprint = clientFingerprint(builds())
  const directory = mkdtempSync(join(tmpdir(), 'desktop-evidence-'))
  const start = performance.now()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-profile-')))
  let stage = 'seed'
  try {
    using profile = {
      child: undefined as ReturnType<ElectronApplication['process']> | undefined,
      [Symbol.dispose]() {
        const { child } = this
        if (child && child.exitCode === null && child.signalCode === null) {
          throw new Error('Electron has not exited; retained the isolated profile')
        }
        rmSync(root, { recursive: true, force: true })
      },
    }
    const fixture = await seedFixture(root)
    stage = 'launch'
    const app = await launchDesktop(root, fixture.home)
    const child = app.process()
    profile.child = child
    await using _shutdown = { [Symbol.asyncDispose]: () => shutdown(child, () => app.close()) }
    const page = await app.firstWindow({ timeout: 30_000 })
    page.setDefaultTimeout(10_000)
    stage = 'load'
    const loaded = await openFixture(page)
    const ready = { readyMs: Math.round(performance.now() - start), turns: fixture.turns, events: fixture.events,
      format: fixture.version, compression: 'zstd', loaded }
    console.log(JSON.stringify({ stage: 'ready', directory, ...ready }))
    stage = 'scenario'
    await prepare(app, page, plan.scenario)
    stage = 'measurement'
    const source = createHash('sha256').update(readFileSync(join(import.meta.dirname, 'fixture.ts'))).digest('hex')
    const report = await measure(page, { ...plan, directory, fixture: {
      turns: ready.turns, events: ready.events, format: ready.format, compression: ready.compression, source,
    } })
    stage = 'capture'
    await capture(page, directory)
    stage = 'evidence'
    const scenario = JSON.stringify({ ...plan, ...report.environment })
    const clientDir = builds()
    if (revision().revision !== version.revision || clientFingerprint(clientDir) !== fingerprint) throw new Error('Checkout or build changed during capture')
    writeFileSync(join(directory, 'report.json'), JSON.stringify({ ...version, ...ready, ...report }, null, 2), { flag: 'wx', mode: 0o600 })
    writeEvidence(join(directory, 'manifest.json'), {
      ...version, scenario, clientDir, checks: { loaded: true, presentation: true, unclipped: !report.clipped },
      files: ['closed.png', 'open.png', 'states.gif', report.trace, 'report.json'].map(file => join(directory, file)),
    })
    stage = 'cleanup'
    return { stage: 'captured', directory, scenario, clipped: report.clipped, summary: report.summary }
  } catch (error) {
    console.error(JSON.stringify({ stage, directory, status: 'failed' }))
    throw error
  }
}

function failures(error: unknown): object[] {
  if (error instanceof AggregateError) return error.errors.flatMap(failures)
  if (!(error instanceof Error)) return [{ message: String(error) }]
  if (error.name === 'SuppressedError' && 'suppressed' in error && 'error' in error) {
    return [...failures(error.suppressed), ...failures(error.error)]
  }
  return [{ name: error.name, code: 'code' in error ? error.code : undefined, message: error.message }]
}

void main(process.argv.slice(2)).then((result) => {
  if (!result) return
  console.log(JSON.stringify(result))
  if (result.clipped) process.exitCode = 2
}).catch((error: unknown) => {
  console.error(JSON.stringify({ errors: failures(error) }))
  process.exitCode = 1
})
