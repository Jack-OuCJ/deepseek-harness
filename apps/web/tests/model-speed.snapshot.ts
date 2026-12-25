/** Replay the Web Host's first request and subsequent model switches with a keyless adapter. */
import { fileURLToPath } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { expect, it } from 'vitest'
import { launchWebScaffold, webSnapshotMode } from './scaffold.ts'

it.skipIf(webSnapshotMode() === 'record')('restores each model’s speed in the Web Session log', async () => {
  const fixture = fileURLToPath(new URL('../../../snapshots/web/model-speed/session.v4.jsonl', import.meta.url))
  const provider = 'openai-codex'
  const first = { provider, model: 'gpt-6.3-astra' }
  const second = { provider, model: 'gpt-6.2-sol' }
  const scaffold = await launchWebScaffold({
    replayFixture: fixture,
    compareReplaySession: true,
    replayProviders: [{ id: provider, name: 'OpenAI Codex', models: [first, second].map(({ model }) => ({
      id: model, name: model, speeds: ['standard', 'fast', 'ultrafast'] as const,
    })) }],
  })
  try {
    const { agentDefaultModel, sessionController, agents } = scaffold.ctx
    await agentDefaultModel.saveSelection(first)
    await agentDefaultModel.saveSpeed(first, 'fast')
    const { sessionId } = await sessionController.create({ cwd: scaffold.workspaceCwd })
    const agent = agents.get(sessionId)!
    expect(agent.model.current()).toEqual({ ...first, speed: 'fast' })
    const settled = scaffold.whenTurnSettled()
    await sessionController.prompt({
      sessionId, requestId: brandString<SessionRequestId>('speed-check'), mode: 'queue',
      content: [{ type: 'text', text: 'Reply with OK.' }],
    }, new AbortController().signal)
    expect(await settled).toBe(sessionId)
    const events = agent.session.snapshotEvents()
    expect(events.find(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    expect(events.find(event => event.type === 'request/header')?.data.header.config.speed).toBe('fast')
    expect(agent.model.current()?.speed).toBe('fast')
    await sessionController.selectModel({ sessionId, ...second })
    expect(agent.model.current()).toEqual({ ...second, speed: 'standard' })
    await sessionController.selectModel({ sessionId, ...second, speed: 'ultrafast' })
    await sessionController.selectModel({ sessionId, ...first })
    expect(agent.model.current()).toEqual({ ...first, speed: 'fast' })
    await sessionController.selectModel({ sessionId, ...second })
    expect(agent.model.current()).toEqual({ ...second, speed: 'ultrafast' })
    await sessionController.selectModel({ sessionId, ...second, speed: 'standard' })
    expect(agentDefaultModel.speedFor(second)).toBeUndefined()
  } finally {
    await scaffold.close()
  }
})
