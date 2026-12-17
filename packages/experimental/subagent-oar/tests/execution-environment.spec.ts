/** OAR owns process creation, so observe the executable reached by the real runtime registry. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { externalEnvironment } from '../../../../scripts/test-support/external-environment.ts'
import * as oar from '../src/index.ts'

// The fixture command runs in Pi's POSIX bash tool.
it.skipIf(process.platform === 'win32')('applies the execution environment to the embedded Pi bash tool', async (test) => {
  const { ctx, root, env, start, probe, check } = await externalEnvironment()
  const home = join(root, 'pi')
  await mkdir(home)
  vi.stubEnv('HOME', root)
  vi.stubEnv('OAR_PI_AGENT_DIR', home)
  vi.stubEnv('NO_PROXY', '127.0.0.1')
  let calls = 0
  const server = createServer((request, response) => {
    request.resume()
    const first = ++calls === 1
    const tool = {
      index: 0, id: 'call_probe', type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: '"$FIXTURE_NODE" "$FIXTURE_PROBE"' }) },
    }
    const delta = first ? { tool_calls: [tool] } : { content: 'Done' }
    const event = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture-model' }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const choice of [
      { index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' },
    ]) response.write(`data: ${JSON.stringify({ ...event, choices: [choice] })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  test.onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  await writeFile(join(home, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'fixture-key',
    models: [{ id: 'fixture-model', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 16000, maxTokens: 2000 }],
  } } }))
  await ctx.plugin(oar, {
    runtime: 'pi', model: 'fixture/fixture-model',
    env: { ...env, FIXTURE_NODE: process.execPath, FIXTURE_PROBE: probe },
  })
  const run = await start('oar')
  await expect(run.result).resolves.toMatchObject({ stopReason: 'completed' })
  expect(calls).toBe(2)
  await check()
})

// The native executable shims use POSIX shell parameter expansion.
it.skipIf(process.platform === 'win32').each(['antigravity', 'claude', 'codex', 'grok', 'kimi', 'opencode'])(
  'uses the execution environment for %s installation and native launch', async (runtime) => {
    const { ctx, root, env, start } = await externalEnvironment()
    const executable = join(root, 'native')
    const capture = join(root, 'identity.log')
    const claudeProtocol = fileURLToPath(new URL('./fixtures/claude-protocol.mjs', import.meta.url))
    await writeFile(executable, [
      '#!/bin/sh',
      'set -eu',
      'case "$*" in *--version*|*--help*) kind=probe;; *) kind=session;; esac',
      'test -z "${FIXTURE_REMOVED+x}" && test -z "${FIXTURE_TOKEN+x}" && test "${FIXTURE_EMPTY-missing}" = "" && test "$FIXTURE_KEEP" = ambient || exit 2',
      'echo "$kind:$(fixture-identity)" >> "$FIXTURE_CAPTURE"',
      'if [ "$kind" = probe ]; then echo 1.0.0; exit 0; fi',
      'if [ "$FIXTURE_RUNTIME" = claude ]; then exec "$FIXTURE_NODE" "$FIXTURE_PROTOCOL" "$@"; fi',
    ].join('\n') + '\n', { mode: 0o700 })
    vi.stubEnv(`OAR_${runtime.toUpperCase()}_BIN`, executable)
    await ctx.plugin(oar, {
      runtime,
      env: {
        ...env, FIXTURE_CAPTURE: capture, FIXTURE_RUNTIME: runtime,
        FIXTURE_NODE: process.execPath, FIXTURE_PROTOCOL: claudeProtocol,
        OAR_ARGV_FILE: join(root, 'args.json'), CODEX_HOME: root,
      },
      launchArgs: runtime === 'claude' ? ['--permission-mode', 'dontAsk', '--permission-prompts', 'none'] : [],
    })
    if (runtime === 'claude') {
      const run = await start('oar')
      await expect(run.result).resolves.toMatchObject({ stopReason: 'completed' })
    } else {
      // The other stand-ins exit after observation instead of opening a session.
      await expect(start('oar')).rejects.toMatchObject({ code: 'OAR_START_FAILED' })
    }
    const observations = (await readFile(capture, 'utf8')).trim().split('\n')
    expect(observations.slice(0, -1)).toContain('probe:managed')
    expect(observations.at(-1)).toBe('session:managed')
    expect(observations).not.toContain('probe:ordinary')
  },
)
