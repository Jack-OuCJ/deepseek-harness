/**
 * The `turn` family of the Workspace registry's archive admission: whether a
 * Session's own Agent is inside a turn, and its cancel when the Session's
 * work is stopped. Installed by the registry's constructor, so it
 * answers for every Agent the registry publishes.
 *
 * @module @deepseek-ai/dsh-agent
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace'
import type { AgentRegistry } from './index.ts'

/**
 * Answer `workspace/session-activity` with the `turn` family while the
 * Session's Agent is running (a turn waiting for an approval or an answer
 * included), and `workspace/session-stop` by cancelling the running turn of
 * each stopped Session with `agent.cancel({ kind: 'user' })`, without the stop
 * button's `keepInbox`, so queued input is discarded with a logged inbox
 * splice instead of waking the Session later. Nothing is awaited to
 * settlement. Cancellation errors propagate after all attempts.
 * Batch archival reserves idle Agents through maintenance so
 * that a failed write automatically releases pending wakes.
 * @param ctx - the registry's registration context.
 * @param agents - the registry's live Agents.
 */
export function installTurnArchiveAdmission(ctx: Context, agents: Pick<AgentRegistry, 'get' | 'list'>): void {
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    const running = agents.get(sessionId)?.status === 'running'
    const rest = await next()
    if (!running) return rest
    const own: SessionActivity = { kind: 'turn' }
    return [own, ...rest]
  })
  ctx.on('workspace/reserve-idle-sessions', async (reservation, next) => {
    const hold = Promise.withResolvers<undefined>()
    const pending: Promise<void>[] = []
    // Creation already owns maintenance. Keep its wake behind the same write.
    const off = ctx.on('agent/created', async ({ agent }) => {
      if (reservation.includes(agent.session.header)) await hold.promise
    }, { global: true })
    try {
      for (const agent of agents.list()) {
        const { header } = agent.session
        if (!reservation.includes(header)) continue
        try {
          pending.push(agent.runMaintenance(() => hold.promise))
        } catch (_busy) {
          // Running turns and existing maintenance both refuse the reservation.
          reservation.exclude(header)
        }
      }
      return await next()
    } finally {
      off()
      hold.resolve(undefined)
      await Promise.all(pending)
    }
  })
  ctx.on('workspace/session-stop', ({ sessionIds }) => {
    const failures: unknown[] = []
    for (const sessionId of sessionIds) {
      const agent = agents.get(sessionId)
      if (agent?.status !== 'running') continue
      try {
        agent.cancel({ kind: 'user' })
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw /* plain-error: The registry logs every stop failure in the group. */ new AggregateError(failures, 'Failed to cancel turns')
    }
  })
}
