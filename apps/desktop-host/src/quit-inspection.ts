/** Quit-time inspection and live Local Dev deployment consent for the Electron shell. */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-schedule'
import { desktopActiveWork } from './update-tasks.ts'

/**
 * Observe chat admission before a queued message waits for its turn or a model fails to start.
 * @param ctx - Booted Desktop profile.
 * @param phrase - Main's one-use challenge for the requesting connection.
 * @param approve - Report a match once, without forwarding chat content.
 * @returns Cancel the pending listener.
 */
export function watchDeploymentConsent(ctx: Context, phrase: string, approve: () => void): () => void {
  // Queue edits and steering retain the original sender. Only a new, authenticated
  // session/prompt request may authorize, and concurrent prompts have separate admissions.
  const prompt = new AsyncLocalStorage<{ pending: boolean }>()
  const disable = ctx.effect(() => () => { prompt.disable() })
  const offRequest = ctx.on('connection/request', async (request, _response, next) => {
    if (request.method !== 'POST' || request.url !== '/api/session/prompt') return next()
    const admission = { pending: true }
    try { await prompt.run(admission, next) }
    finally { admission.pending = false }
  }, { global: true })
  const offInbox = ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const admission = prompt.getStore()
    const { source } = message
    // Cold recovery precedes Agent publication. Plugin input can precede a browser
    // prompt, but only SessionController adds rpcId to a direct chat submission.
    if (!admission?.pending || agent.session.header.origin === 'subagent'
      || source.kind !== 'user' || !('rpcId' in source) || ctx.get('agents')?.get(agent.id) !== agent) return
    // SessionController omits principal for the owner. Even a guest or a non-match
    // may wake a turn that reinserts older claims in this request.
    admission.pending = false
    if (typeof source.rpcId !== 'string' || !source.rpcId || 'principal' in source || message.content.length !== 1) return
    const block = message.content[0]
    if (block?.type !== 'text' || block.text !== phrase) return
    cancel()
    approve()
  }, { global: true })
  function cancel(): void {
    offInbox()
    offRequest()
    void disable()
  }
  return cancel
}

/** What quitting the Host now would affect. */
export interface DesktopQuitInspection {
  /** Work the shared update-restart check also counts: running agents, queued messages, live jobs. */
  readonly activeTasks: boolean
  /** A loaded session holds a scheduled reminder whose timer is armed in this process. */
  readonly scheduledTasks: boolean
}

/**
 * Register the quit inspector on the owning Host context.
 * @param ctx - Booted Desktop profile context; disposal makes the inspector reject.
 * @returns Inspector reporting active tasks together with armed reminders of the loaded sessions
 *   (the `schedule` family of `workspace/session-activity`); reminders in sessions that were never
 *   loaded during this run cannot fire and are not counted.
 */
export function installDesktopQuitInspection(ctx: Context): () => Promise<DesktopQuitInspection> {
  let stopped = false
  ctx.effect(() => () => { stopped = true })
  return async () => {
    if (stopped) throw new Error('desktop quit: Host is stopping')
    const agents = ctx.get('agents')
    const jobs = ctx.get('jobs')
    if (agents === undefined || jobs === undefined) throw new Error('desktop quit: task services are unavailable')
    const liveAgents = agents.list()
    const activeTasks = desktopActiveWork(liveAgents, jobs) !== null
    let scheduledTasks = false
    for (const agent of liveAgents) {
      const activity = await ctx.waterfall('workspace/session-activity', { sessionId: agent.id }, () => Promise.resolve([]))
      if (activity.some(entry => entry.kind === 'schedule')) { scheduledTasks = true; break }
    }
    return { activeTasks, scheduledTasks }
  }
}
