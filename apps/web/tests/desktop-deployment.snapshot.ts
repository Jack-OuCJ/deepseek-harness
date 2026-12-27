/** Replay the verified Terminal result in the originating Session without running a deployment. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { normalizeSessionSnapshot, redactSessionSnapshotIds } from '@deepseek-ai/dsh-session-snapshot'
import { deploymentRecords } from '../../desktop-host/src/deployment-result.ts'
import {
  launchWebScaffold, rawSessionLog, readPersistedEvents, recordedSessionFixturePath, selectedSessionFixture, webSnapshotMode,
} from './scaffold.ts'

it.skipIf(webSnapshotMode() === 'record' || process.platform === 'win32')('queues the verified restart result for the next turn', async () => {
  const path = await selectedSessionFixture(join(import.meta.dirname, '../../../snapshots/web/desktop-deployment/session.v4.jsonl'))
  const expected = await readFile(path, 'utf8')
  const scaffold = await launchWebScaffold({ replayFixture: path, replayProvidersOnly: true })
  try {
    const { ctx, workspaceCwd } = scaffold
    const { sessionId } = await ctx.sessionController.create({ cwd: workspaceCwd })
    const agent = ctx.agents.get(sessionId)!
    const session = agent.session
    const record = join(workspaceCwd, 'deployment-sample')
    await mkdir(record, { mode: 0o700 })
    await writeFile(join(record, 'pending.json'), JSON.stringify({ session: sessionId, operation: 'restart', at: Date.now() }), { mode: 0o600 })
    await writeFile(join(record, 'success.json'), JSON.stringify({
      operation: 'restart', type: 'ready', app: '/Applications/olumi.app', pid: 11, hostPid: 12, port: 1234, version: '1.2.3', commit: 'a'.repeat(40),
    }), { mode: 0o600 })
    await agent.runMaintenance(async () => {
      await writeFile(join(record, 'done'), '0')
      deploymentRecords(ctx, workspaceCwd)
      await vi.waitFor(() => { expect(agent.inbox.nextTurn[0]?.source.kind).toBe('desktop-deployment') })
      agent.inbox.clear()
    })
    expect(await ctx.sessions.flush(session)).toBe(true)
    expect(await readPersistedEvents(scaffold, sessionId)).toEqual(session.snapshotEvents())
    const [raw] = redactSessionSnapshotIds([rawSessionLog(session)])
    const actual = normalizeSessionSnapshot(raw!, { cwd: workspaceCwd, sessionIds: [] }, { identityMode: 'preserve' })
    if (scaffold.mode === 'refresh') await writeFile(recordedSessionFixturePath(path, session.header.version), actual)
    else expect(actual).toBe(expected)
  } finally { await scaffold.close() }
})
