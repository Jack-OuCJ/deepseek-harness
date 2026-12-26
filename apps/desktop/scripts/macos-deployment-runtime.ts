/** Cross-check Launch Services, kernel process observations and the packaged Desktop Host. */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { get, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { LOCAL_MAC_EXECUTABLE } from '../src/local-mac.ts'

const APPLICATIONS = `
ObjC.import('AppKit');
function run(args) {
  const path = url => ObjC.unwrap(url.URLByResolvingSymlinksInPath.path);
  // Foundation can abbreviate /private/tmp and /private/var even for a canonical path.
  const bundle = path($.NSURL.fileURLWithPath(args[0]));
  const exe = path($.NSBundle.bundleWithPath(args[0]).executableURL);
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  const matches = [];
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i);
    const url = app.bundleURL;
    if (url.isNil() || path(url) !== bundle) continue;
    if (app.executableURL.isNil() || path(app.executableURL) !== exe) throw Error('Unexpected application executable');
    matches.push({ pid: app.processIdentifier, finished: app.isFinishedLaunching });
  }
  if (!exe.startsWith(bundle + '/')) throw Error('Executable outside the application');
  return JSON.stringify({ exe: args[0] + exe.slice(bundle.length), matches });
}`

function run(file: string, args: string[]): string {
  return execFileSync(file, args, {
    encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_CTYPE: 'UTF-8' },
  })
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

function application(main: unknown) {
  if (main === undefined) return undefined
  if (!main || typeof main !== 'object' || !('pid' in main) || typeof main.pid !== 'number'
    || !Number.isSafeInteger(main.pid) || main.pid <= 0 || !('finished' in main) || typeof main.finished !== 'boolean') {
    throw new Error('Invalid Desktop process information')
  }
  return { pid: main.pid, finished: main.finished }
}

function observe(app: string, mode: 'strict' | 'launch') {
  const path = realpathSync(app)
  const data: unknown = JSON.parse(run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', APPLICATIONS, path]))
  if (!data || typeof data !== 'object' || !('exe' in data) || typeof data.exe !== 'string'
    || data.exe !== join(path, 'Contents', 'MacOS', LOCAL_MAC_EXECUTABLE) || !('matches' in data) || !Array.isArray(data.matches)) {
    throw new Error('Cannot identify Desktop executable')
  }
  if (data.matches.length > 1) throw new Error('Multiple running instances of the target Desktop app')
  const main = application(data.matches[0])
  const processes = run('/bin/ps', ['-Aww', '-o', 'pid=,ppid=,comm='])
  const parents = new Map<number, number>()
  const matching = new Set<number>()
  for (const line of processes.trimEnd().split('\n')) {
    const fields = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!fields) throw new Error('Cannot read process list')
    const pid = Number(fields[1])
    parents.set(pid, Number(fields[2]))
    if (fields[3] === data.exe) matching.add(pid)
  }
  // Launch Services can register the new PID after it becomes visible to ps.
  if (mode === 'launch' && !main && matching.size === 1) {
    for (const pid of matching) return { pid, finished: false, exe: data.exe }
  }
  // Electron also runs the Host and its Node descendants with the main executable.
  for (const pid of matching) {
    let ancestor = pid
    const seen = new Set<number>()
    while (ancestor !== main?.pid) {
      if (!ancestor || seen.has(ancestor)) throw new Error(`Unexpected Desktop process ${pid}`)
      seen.add(ancestor)
      ancestor = parents.get(ancestor) ?? 0
    }
  }
  if (!main) return undefined
  if (!matching.has(main.pid) || !alive(main.pid)) throw new Error('Desktop executable does not match the running process')
  return { pid: main.pid, finished: main.finished, exe: data.exe }
}

/**
 * Reject ambiguous process observations and surviving children.
 * @param app - Installed Local Dev bundle.
 * @returns Its unique main PID, or undefined only when both checks show it stopped.
 */
export function runningPid(app: string): number | undefined {
  return observe(app, 'strict')?.pid
}

function requireStopped(app: string): void {
  if (runningPid(app) !== undefined) throw new Error('Desktop is running again; stop deployment')
}

/**
 * Wait up to three minutes after the cleanup receipt. Only ESRCH establishes exit.
 * @param app - Installed Local Dev bundle to recheck for replacements.
 * @param pid - Original main process.
 * @returns Resolves only when the original PID and target app are both absent.
 */
export async function waitForExit(app: string, pid: number): Promise<void> {
  const start = performance.now()
  const deadline = start + 180_000
  while (performance.now() < deadline) {
    const running = alive(pid)
    const now = performance.now()
    if (now >= deadline) break
    if (!running) {
      requireStopped(app)
      if (performance.now() < deadline) return
      break
    }
    console.log(`Waiting for Desktop PID ${pid} to exit (${Math.floor((now - start) / 1000)}s)`)
    await new Promise(resolve => setTimeout(resolve, Math.min(2000, deadline - now)))
  }
  throw new Error(`Timed out waiting for Desktop PID ${pid} to exit`)
}

/**
 * Open the stopped bundle once in the background and wait up to 90 seconds.
 * @param app - Verified installed Local Dev bundle.
 * @param oldPid - Original PID, which must not be reused.
 * @returns The new main PID after macOS reports launch completion, not service readiness.
 */
export async function reopen(app: string, oldPid: number): Promise<number> {
  requireStopped(app)
  const start = performance.now()
  run('/usr/bin/env', ['-u', 'ELECTRON_RUN_AS_NODE', '/usr/bin/open', '-g', app])
  let pid: number | undefined
  while (performance.now() - start < 90_000) {
    const current = observe(app, 'launch')
    if (current?.pid === oldPid || (pid !== undefined && current?.pid !== pid)) {
      throw new Error('Desktop PID reused or changed during launch')
    }
    pid = current?.pid
    const elapsed = performance.now() - start
    if (elapsed >= 90_000) break
    if (current?.finished) return current.pid
    console.log(`Waiting for Desktop launch (${Math.floor(elapsed / 1000)}s)`)
    await new Promise(resolve => setTimeout(resolve, Math.min(1000, 90_000 - elapsed)))
  }
  throw new Error('Timed out waiting for Desktop launch')
}

interface Ready {
  pid: number
  hostPid: number
  port: number
}

function requireHost(app: string, { pid, hostPid, port }: Ready): void {
  const main = observe(app, 'strict')
  if (!main?.finished || main.pid !== pid) throw new Error('Desktop main process changed or is not ready')
  const entry = join(realpathSync(app), 'Contents', 'Resources', 'app.asar', 'dsh', 'node_modules',
    '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
  const command = run('/bin/ps', ['-ww', '-p', String(hostPid), '-o', 'ppid=,command=']).trimStart()
  if (!command.startsWith(`${pid} ${main.exe} --expose-internals ${entry} `) || !alive(hostPid)) {
    throw new Error('Desktop Host process is not the expected direct child')
  }
  const fields = run('/usr/sbin/lsof', ['-nP', '-a', '-p', String(hostPid), '-iTCP', '-sTCP:LISTEN', '-Fpn']).split('\n')
  if (fields[0] !== `p${hostPid}` || !fields.includes(`n127.0.0.1:${port}`)) {
    throw new Error(`Desktop Host does not own the loopback listener on port ${port}`)
  }
}

/**
 * Verify the direct Host child and its loopback listener before and after a bounded HTTP request.
 * @param app - Installed Local Dev bundle.
 * @param ready - Live process and endpoint reported by the main process.
 * @returns Resolves only for a Desktop bootstrap or pairing page on that listener.
 */
export async function verifyHost(app: string, ready: Ready): Promise<void> {
  requireHost(app, ready)
  const timeout = 5000
  const deadline = performance.now() + timeout
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get({ host: '127.0.0.1', port: ready.port, agent: false, signal: AbortSignal.timeout(timeout) }, resolve)
      .on('error', reject)
  })
  let body = ''
  for await (const chunk of response.setEncoding('utf8')) {
    body += chunk
    if (body.length > 8 * 1024 * 1024) throw new Error('Desktop Host response exceeded the size limit')
  }
  if (performance.now() >= deadline) throw new Error('Timed out reading Desktop Host response')
  if (!(response.statusCode === 200 && body.includes('__DSH_BOOT__'))
    && !(response.statusCode === 401 && body.includes('/pairing/client.js'))) {
    throw new Error(`Unexpected Desktop Host response (HTTP ${response.statusCode})`)
  }
  requireHost(app, ready)
}
