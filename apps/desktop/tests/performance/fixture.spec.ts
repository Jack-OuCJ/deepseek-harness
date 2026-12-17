/** Check the Desktop history through a new persistence reader, outside the seeding Context. */
import { mkdtemp, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { expect, it, onTestFinished } from 'vitest'
import { seedFixture, verifyFixture } from './fixture.ts'

async function temporaryRoot(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'dsh-desktop-history-'))
  onTestFinished(() => rm(path, { recursive: true, force: true }))
  return realpath(path)
}

it('refuses to reuse an existing home without changing its Session', async () => {
  const root = await temporaryRoot()
  const fixture = await seedFixture(root)
  await expect(seedFixture(root)).rejects.toMatchObject({ code: 'EEXIST' })
  await verifyFixture(fixture)
})

it('rejects a truncated Zstandard body even if the reader can recover a prefix', async () => {
  const fixture = await seedFixture(await temporaryRoot())
  const bytes = await readFile(fixture.logPath)
  await truncate(fixture.logPath, Math.floor(bytes.length / 2))
  await expect(verifyFixture(fixture)).rejects.toThrow(/Session/)
})

it('persists the workspace index and rejects an entry pointing at a different Session', async () => {
  const fixture = await seedFixture(await temporaryRoot())
  const index = join(fixture.home, 'storages', 'workspace.json')
  const stored = await readFile(index, 'utf8')
  expect(stored).toContain(fixture.sessionId)
  await writeFile(index, stored.replace(fixture.sessionId, 'missing-session'))
  await expect(verifyFixture(fixture)).rejects.toThrow(/workspace index/)
})

it('rejects a bad Zstandard checksum without relying on a change in file size', async () => {
  const fixture = await seedFixture(await temporaryRoot())
  const bytes = await readFile(fixture.logPath)
  bytes[bytes.length - 1] = bytes.at(-1)! ^ 1
  await writeFile(fixture.logPath, bytes)
  await expect(verifyFixture(fixture)).rejects.toThrow(/corrupt/i)
})

it('opens 100 completed turns with Markdown, code and paired read cards from a private current-generation log', async () => {
  const root = await temporaryRoot()
  const fixture = await seedFixture(root)
  expect(fixture.home).toBe(join(root, 'dsh'))
  expect(fixture.workspace).toBe(join(root, 'workspace'))
  const ctx = new Context()
  try {
    await ctx.plugin(Jsonl, { root: join(fixture.home, 'sessions'), compression: 'zstd' })
    const [log] = await ctx.sessionPersistence.list()
    expect(log?.formatStatus).toBe('current')
    expect(log?.location?.path).toBe(fixture.logPath)
    expect(basename(fixture.logPath)).toBe(`session.v${SESSION_FORMAT_VERSION}.jsonl.zstd`)
    await using reader = await ctx.sessionPersistence.open(fixture.sessionId, 'read')
    expect(reader.header.cwd).toBe(fixture.workspace)
    const { events } = await reader.read()
    expect(events.find(event => event.type === 'session/title')?.data.title).toBe(fixture.title)
    expect(events.filter(event => event.type === 'user/message')).toHaveLength(100)
    const turns = events.filter(event => event.type === 'turn/end')
    expect(turns).toHaveLength(100)
    expect(turns.every(({ data }, i) => data.turn === i + 1 && data.reason.kind === 'completed')).toBe(true)
    const calls = events.filter(event => event.type === 'tool/call')
    const results = events.filter(event => event.type === 'tool/result')
    expect(calls).toHaveLength(100)
    expect(results.map(event => event.data.message.toolCallId)).toEqual(calls.map(event => event.data.callId))
    const replies = events.filter(event => event.type === 'assistant/message').filter(event => event.data.step === 2)
    expect(replies).toHaveLength(100)
    for (const { data } of replies) {
      const [block] = data.message.content
      expect(data.message.content).toHaveLength(1)
      expect(block?.type === 'text' && block.text).toMatch(/^## .+\n[\s\S]*```ts\n/)
    }
  } finally {
    await ctx.fiber.dispose()
  }
})
