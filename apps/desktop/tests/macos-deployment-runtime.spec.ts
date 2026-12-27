/** Synthetic application and process observations; never launch or terminate a desktop app. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as runtime from '../scripts/macos-deployment-runtime.ts'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.resetAllMocks()
})

function fixture() {
  const app = realpathSync(mkdtempSync(join(tmpdir(), 'Desktop fixture ')))
  onTestFinished(() => { rmSync(app, { recursive: true }) })
  const exe = join(app, 'Contents', 'MacOS', 'DeepSeek Harness')
  const main = { pid: 123, finished: true }
  const state = {
    app, exe, main, matches: [main],
    processes: `  123 1 ${exe}\n  124 123 ${exe}\n  333 1 /copy/${exe}\n`,
  }
  vi.mocked(execFileSync).mockImplementation((file, args) => {
    if (file === '/usr/bin/osascript' && Array.isArray(args) && args.at(-1) === app) {
      return JSON.stringify({ exe, matches: state.matches })
    }
    if (file === '/bin/ps') return state.processes
    throw new Error(`Unexpected command: ${file}`)
  })
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => true)
  return Object.assign(state, { probe })
}

it('matches one main process with its own Electron child but refuses duplicates and orphans', () => {
  const state = fixture()
  expect(runtime.runningPid(state.app)).toBe(123)
  state.matches.push({ pid: 125, finished: true })
  expect(() => runtime.runningPid(state.app)).toThrow(/multiple/i)
  state.matches = []
  expect(() => runtime.runningPid(state.app)).toThrow(/process/i)
  state.processes = `333 1 /copy/${state.exe}\n`
  expect(runtime.runningPid(state.app)).toBeUndefined()
  state.matches = [state.main]
  expect(() => runtime.runningPid(state.app)).toThrow(/executable/i)
})

it('rejects a renamed executable even when Launch Services and ps agree', () => {
  const state = fixture()
  const exe = join(state.app, 'Contents', 'MacOS', 'olumi')
  vi.mocked(execFileSync).mockImplementation(file => file === '/usr/bin/osascript'
    ? JSON.stringify({ exe, matches: state.matches })
    : `123 1 ${exe}\n`)
  expect(() => runtime.runningPid(state.app)).toThrow(/executable/i)
})

it('waits for ESRCH and rejects a new instance instead of signalling it', async () => {
  const state = fixture()
  vi.useFakeTimers()
  state.probe.mockImplementationOnce(() => true).mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: 'ESRCH' })
  })
  const result = expect(runtime.waitForExit(state.app, 122)).rejects.toThrow(/running/i)
  await vi.advanceTimersByTimeAsync(2000)
  await result
  expect(state.probe.mock.calls).toEqual([[122, 0], [122, 0], [123, 0]])
})

it('does not treat permission denial or a surviving PID as exit', async () => {
  const { app, probe } = fixture()
  vi.useFakeTimers()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  probe.mockImplementationOnce(() => {
    throw Object.assign(new Error(), { code: 'EPERM' })
  })
  await expect(runtime.waitForExit(app, 123)).rejects.toMatchObject({ code: 'EPERM' })
  const timeout = expect(runtime.waitForExit(app, 123)).rejects.toThrow(/timed out/i)
  await vi.advanceTimersByTimeAsync(180_000)
  await timeout
  expect(execFileSync).not.toHaveBeenCalled()
})

function stopped() {
  const state = fixture()
  const processes = state.processes
  state.matches = []
  state.processes = '1 0 launchd\n'
  const launch = vi.fn(() => {
    state.processes = processes
    state.matches = [state.main]
    return ''
  })
  const inspect = vi.mocked(execFileSync).getMockImplementation()!
  vi.mocked(execFileSync).mockImplementation((file, args, options) => {
    if (file === '/usr/bin/env') return launch()
    return inspect(file, args, options)
  })
  return { state, launch }
}

it('opens once in the background without Node mode and waits for the new PID to finish launching', async () => {
  const { state, launch } = stopped()
  vi.useFakeTimers()
  state.main.finished = false
  const pid = runtime.reopen(state.app, 122)
  expect(execFileSync).toHaveBeenCalledWith('/usr/bin/env', ['-u', 'ELECTRON_RUN_AS_NODE', '/usr/bin/open', '-g', state.app], expect.anything())
  expect(vi.getTimerCount()).toBe(1)
  state.main.finished = true
  await vi.advanceTimersByTimeAsync(1000)
  await expect(pid).resolves.toBe(123)
  expect(launch).toHaveBeenCalledTimes(1)
})

it('rejects PID reuse and never reopens an already running app', async () => {
  const { state, launch } = stopped()
  await expect(runtime.reopen(state.app, 123)).rejects.toThrow(/PID/)
  await expect(runtime.reopen(state.app, 122)).rejects.toThrow(/running/)
  expect(launch).toHaveBeenCalledTimes(1)
})

async function endpoint({ app, exe } = fixture()) {
  const response = { status: 200, text: '__DSH_BOOT__', requests: 0 }
  const server = createServer((request, reply) => {
    if (request.method === 'GET' && request.url === '/') response.requests++
    reply.writeHead(response.status, { location: '/' }).end(response.text)
  })
  onTestFinished(async () => { await server[Symbol.asyncDispose]() })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  const ready = { pid: 123, hostPid: 124, port: address.port }
  const entry = join(app, 'Contents', 'Resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
  const host = {
    command: ` 123 ${exe} --expose-internals ${entry} runtime project`,
    listener: `p124\nf12\nn127.0.0.1:${address.port}\n`,
  }
  const inspect = vi.mocked(execFileSync).getMockImplementation()!
  vi.mocked(execFileSync).mockImplementation((file, args, options) => {
    if (file === '/bin/ps' && Array.isArray(args) && args.includes('124')) return host.command
    if (file === '/usr/sbin/lsof') return host.listener
    return inspect(file, args, options)
  })
  return { app, ready, host, response }
}

it.each([[200, '__DSH_BOOT__'], [401, '/pairing/client.js']] as const)('checks the Host root over HTTP (%i)', async (status, text) => {
  const { app, ready, response } = await endpoint()
  Object.assign(response, { status, text })
  await runtime.verifyHost(app, ready)
  expect(response.requests).toBe(1)
})

it('rejects redirects and status/marker mismatches', async () => {
  const { app, ready, response } = await endpoint()
  for (const status of [302, 401]) {
    response.status = status
    await expect(runtime.verifyHost(app, ready)).rejects.toThrow(`HTTP ${status}`)
  }
  expect(response.requests).toBe(2)
})

it('does not probe a different parent, copy, or listener', async () => {
  const { app, ready, host, response } = await endpoint()
  const { command, listener } = host
  for (const wrong of [command.replace('123', '456'), command.replace(' --expose-internals ', ' --expose-internals /copy/')]) {
    host.command = wrong
    await expect(runtime.verifyHost(app, ready)).rejects.toThrow(/Host process/)
  }
  host.command = command
  for (const wrong of [listener.replace('p124', 'p125'), listener.replace('127.0.0.1', '*'), listener.trim() + '0\n']) {
    host.listener = wrong
    await expect(runtime.verifyHost(app, ready)).rejects.toThrow(/listener/)
  }
  expect(response.requests).toBe(0)
})

it('rejects a listener lost during the request', async () => {
  const { app, ready, host, response } = await endpoint()
  const { listener } = host
  Object.defineProperty(host, 'listener', { get: () => response.requests ? '' : listener })
  await expect(runtime.verifyHost(app, ready)).rejects.toThrow(/listener/)
  expect(response.requests).toBe(1)
})

it('waits if the executable appears before Launch Services registers the app', async () => {
  const { state, launch } = stopped()
  vi.useFakeTimers()
  launch.mockImplementationOnce(() => {
    state.processes = `123 1 ${state.exe}\n`
    return ''
  })
  const result = expect(runtime.reopen(state.app, 122)).resolves.toBe(123)
  state.matches = [state.main]
  await vi.advanceTimersByTimeAsync(1000)
  await result
  expect(launch).toHaveBeenCalledTimes(1)
})

it('rejects exit observed only after a delayed wakeup beyond the deadline', async () => {
  const { state } = stopped()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  const pending = runtime.waitForExit(state.app, 123)
  state.probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  clock.mockReturnValue(180_001)
  vi.advanceTimersByTime(2000)
  await expect(pending).rejects.toThrow(/timed out/i)
  expect(execFileSync).not.toHaveBeenCalled()
})

it.each([179_999, 180_000])('checks the exit deadline after the final process scan at %i ms', async (elapsed) => {
  const { state } = stopped()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  state.probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  const inspect = vi.mocked(execFileSync).getMockImplementation()!
  vi.mocked(execFileSync).mockImplementation((file, args, options) => {
    if (file === '/bin/ps') clock.mockReturnValue(elapsed)
    return inspect(file, args, options)
  })
  const result = runtime.waitForExit(state.app, 123)
  if (elapsed === 179_999) await expect(result).resolves.toBeUndefined()
  else await expect(result).rejects.toThrow(/timed out/i)
})

it('rejects a launch observation that finishes at the deadline without retrying open', async () => {
  const { state, launch } = stopped()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  state.probe.mockImplementation(() => {
    clock.mockReturnValue(90_000)
    return true
  })
  await expect(runtime.reopen(state.app, 122)).rejects.toThrow(/timed out/i)
  expect(launch).toHaveBeenCalledTimes(1)
})

it('rejects an HTTP response read beyond its budget even before the abort timer fires', async () => {
  const { app, ready, response } = await endpoint()
  vi.spyOn(performance, 'now').mockImplementation(() => response.requests ? 5001 : 0)
  await expect(runtime.verifyHost(app, ready)).rejects.toThrow(/timed out/i)
  expect(response.requests).toBe(1)
})

it('isolates launch and inspection commands from terminal credentials and search paths', async () => {
  const { state } = stopped()
  const { app, ready } = await endpoint(state)
  try {
    vi.stubEnv('DSH_TEST_PASSWORD', 'fake-password')
    vi.stubEnv('DSH_TEST_TOKEN', 'fake-token')
    vi.stubEnv('PATH', 'not-the-system-path')
    await runtime.reopen(app, 122)
    await runtime.verifyHost(app, ready)
    for (const [, , options] of vi.mocked(execFileSync).mock.calls) {
      const env = options?.env ?? process.env
      expect(env.DSH_TEST_PASSWORD).toBeUndefined()
      expect(env.DSH_TEST_TOKEN).toBeUndefined()
      expect(env.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin')
    }
  } finally {
    vi.unstubAllEnvs()
  }
})
