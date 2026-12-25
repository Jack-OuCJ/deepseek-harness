/** Isolated long Session for Desktop diagnostics. No Agent, model or tool runs during seeding. */
import { createHash } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm/assistant-stream'
import { SESSION_FORMAT_VERSION, SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import type {} from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import type { Page } from 'playwright'

const SESSION_ID = SessionId('desktop-layout-sample')
const TITLE = 'Layout review'
const TURNS = 100
const START = 1_700_000_000_000
const FILE = 'columns.ts'

function answer(turn: number): string {
  const rows = Array.from({ length: 8 }, (_, index) => `  { column: ${turn}, row: ${index}, width: ${turn + index} },`)
  return [
    `## Column ${turn}`,
    'Keep the **heading** and `width` label aligned across narrow and wide views. '
      + 'Long labels wrap within their column while the code sample scrolls horizontally.',
    ['```ts', 'const cells = [', ...rows, ']', '```'].join('\n'),
    '- Check the first and last rows.\n- Compare the text and code margins.',
    `Layout sample ${turn} complete.`,
  ].join('\n\n')
}

function appendTurn(session: Session, turn: number): void {
  const source = { provider: 'fixture', model: 'fixture-model' }
  const callId = brandString<ToolCallId>(`columns-${turn}`)
  const args = JSON.stringify({ file_path: FILE, offset: turn, limit: 1 })
  const line = `export const column${turn} = ${turn}`
  const tool = { type: 'tool-call' as const, id: callId, name: 'read', arguments: args }
  const reply = { type: 'text' as const, text: answer(turn) }
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  if (turn === 1) session.append('system/message', {
    turn, step: 1, message: createSystemMessage('Review the sample grid.'),
  }, { surfaceOp: 'append' })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Show the layout for column ${turn} and its eight rows.` }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  if (turn === 1) session.append('session/title', { title: TITLE, messageSeqs: [user.seq], source: { kind: 'fallback' } })

  function assistant(step: number, block: typeof tool | typeof reply): void {
    const stream = new AssistantStreamAccumulator()
    const time = START + session.seq * 100
    stream.push({ time: time - 30, chunk: { type: 'block-start', index: 0, blockType: block.type } })
    if (block.type === 'tool-call') {
      stream.push({ time: time - 20, chunk: { type: 'tool-call-delta', index: 0, id: callId, name: 'read', argumentsDelta: args } })
    } else {
      stream.push({ time: time - 20, chunk: { type: 'text-delta', index: 0, text: block.text } })
    }
    stream.push({ time: time - 10, chunk: { type: 'block-end', index: 0, block } })
    stream.push({ time, chunk: { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } } })
    session.append('assistant/message', {
      turn, step, stream: [...stream.snapshot()], message: createAssistantMessage({ source, content: [block] }),
    }, { surfaceOp: 'append' })
  }

  assistant(1, tool)
  const call = session.append('tool/call', { turn, step: 1, callId, name: 'read', arguments: args })
  session.append('tool/result', {
    turn, step: 1,
    meta: { path: FILE, offset: turn, lines: [{ number: turn, text: line }], totalLines: TURNS, lang: 'ts' },
    message: createToolResultMessage({
      callId, isError: false,
      content: [{ type: 'text', text: `<path>${FILE}</path>\n<type>file</type>\n<content>\n${turn}: ${line}\n</content>` }],
    }),
  }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  session.append('step/end', { turn, step: 1 })
  session.append('step/start', { turn, step: 2 })
  assistant(2, reply)
  session.append('step/end', { turn, step: 2 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function digest(events: readonly SessionEvent[]): string {
  return createHash('sha256').update(JSON.stringify(events)).digest('hex')
}

async function loadWorkspaceIndex(ctx: Context, home: string, workspace: string) {
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(home, 'storages') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(WorkspaceRegistry)
  const entries = ctx.workspaceRegistry.list()
  const [entry] = entries
  if (entries.length !== 1 || entry?.path !== workspace || !(await stat(entry.path)).isDirectory()
    || entry.sessionIds.length !== 1 || entry.sessionIds[0] !== SESSION_ID) {
    throw new Error('Desktop fixture: workspace index does not own the sample Session')
  }
  return entry.id
}

async function writeFixture(root: string) {
  const home = join(root, 'dsh')
  await mkdir(home)
  const path = join(root, 'workspace')
  await mkdir(path)
  const workspace = await realpath(path)
  const ctx = new Context()
  try {
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(Jsonl, { root: join(home, 'sessions'), compression: 'zstd' })
    const session = await createUnpublishedSession(ctx, { id: SESSION_ID, meta: { cwd: workspace, createdAt: START } })
    for (let turn = 1; turn <= TURNS; turn++) appendTurn(session, turn)
    const events = (await session.readEvents()).map(event => ({ ...event, time: START + event.seq * 100 }))
    {
      await using writer = await ctx.sessionPersistence.create(session.header)
      await writer.append(events)
      await writer.flush()
    }
    const stored = await ctx.sessionPersistence.stat(SESSION_ID)
    if (stored?.location === undefined) throw new Error('Desktop fixture: missing Session log after flush')
    return {
      home, workspace, workspaceId: await loadWorkspaceIndex(ctx, home, workspace),
      title: TITLE, sessionId: SESSION_ID, turns: TURNS, version: SESSION_FORMAT_VERSION,
      logPath: stored.location.path, bytes: stored.sizeBytes, events: events.length, eventDigest: digest(events),
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

/**
 * Reopen the seed without reusing writer caches. A torn but recoverable tail is not a complete fixture.
 * @param fixture - Expected private Session and its original event digest, before Desktop starts.
 */
export async function verifyFixture(fixture: Awaited<ReturnType<typeof writeFixture>>): Promise<void> {
  const ctx = new Context()
  try {
    await ctx.plugin(Jsonl, { root: join(fixture.home, 'sessions'), compression: 'zstd' })
    const stored = await ctx.sessionPersistence.stat(SESSION_ID)
    if (stored?.formatStatus !== 'current' || stored.header.cwd !== fixture.workspace
      || stored.location?.path !== fixture.logPath || stored.sizeBytes !== fixture.bytes) {
      throw new Error('Desktop fixture: missing or changed current Session log')
    }
    await using reader = await ctx.sessionPersistence.open(SESSION_ID, 'read')
    const { events } = await reader.read()
    if (digest(events) !== fixture.eventDigest) throw new Error('Desktop fixture: Session events differ after readback')
    const workspaceId = await loadWorkspaceIndex(ctx, fixture.home, fixture.workspace)
    if (workspaceId !== fixture.workspaceId) throw new Error('Desktop fixture: workspace index identity changed')
  } finally {
    await ctx.fiber.dispose()
  }
}

/**
 * Materialize and read back a current-generation Session with a separately compressed header.
 * @param root - Fresh private directory owned and removed by the caller, including on failure.
 * @returns The Harness home, canonical workspace, Session identity and verified log metadata.
 */
export async function seedFixture(root: string) {
  const fixture = await writeFixture(root)
  await verifyFixture(fixture)
  return fixture
}

/**
 * Select the seed in the Desktop sidebar and inspect the last rendered reply and read result.
 * Leaves the work details folded and the scrollport at the end for sampling.
 * @param page - Fresh Desktop workspace page with the project sidebar open.
 * @returns The loaded turn and scrollport dimensions. Rejects at the first unmet readiness check.
 */
export async function openFixture(page: Page) {
  const wait = { timeout: 30_000 }
  const projects = page.locator('[data-sidebar-section="projects"]')
  const workspace = projects.locator('[role="treeitem"][data-row-key^="workspace:"]').filter({ hasText: 'workspace' })
  // The workspace can expand during startup. Do not toggle it closed between observation and dispatch.
  await workspace.evaluate((row) => {
    if (row instanceof HTMLElement && row.getAttribute('aria-expanded') === 'false') row.click()
  }, undefined, wait)
  // Cold sidebar rows can show an untitled placeholder until the Session projections load.
  await projects.locator(`[data-row-key="session:${SESSION_ID}"]`).click(wait)
  const scroll = page.locator('[data-conversation-scroll]:visible')
  const tail = scroll.locator(`[data-chat-turn="${TURNS}"]`)
  await tail.getByText(`Layout sample ${TURNS} complete.`, { exact: true }).waitFor(wait)
  await tail.locator('[data-code-block-content]').filter({ hasText: `column: ${TURNS}` }).waitFor(wait)

  const details = scroll.locator(`[data-turn-process="${TURNS}"]`)
  if (await details.getAttribute('aria-expanded', wait) === 'false') await details.click(wait)
  const group = tail.locator('[data-process-activity]')
  if (await group.count() && await group.getAttribute('aria-expanded', wait) === 'false') await group.click(wait)
  const card = tail.locator(`[data-chat-call-id="columns-${TURNS}"] [data-variant="read"][data-state="ok"]`)
  await card.locator('[data-expandable]').click(wait)
  await card.locator('[data-read]').filter({ hasText: `export const column${TURNS}` }).waitFor(wait)
  await details.click(wait)
  await card.waitFor({ ...wait, state: 'hidden' })

  const metrics = await scroll.evaluate((host) => {
    host.scrollTop = host.scrollHeight
    const bottom = host.scrollTop
    host.scrollTop -= 100
    const delta = bottom - host.scrollTop
    host.scrollTop = bottom
    return { delta, scrollTop: host.scrollTop, scrollHeight: host.scrollHeight, clientHeight: host.clientHeight }
  }, undefined, wait)
  if (metrics.clientHeight <= 0 || metrics.delta <= 0) throw new Error('Desktop fixture: transcript did not scroll')
  return { turn: TURNS, ...metrics }
}
