/** Select a speed through the public Agent API when an SDK restores a recorded Session. */

export const name = 'session-speed-resume'

/**
 * Change the speed of an existing Session after the restored Agent is published.
 * @param {import('@deepseek-ai/cordis').Context} ctx - fixture context.
 */
export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.requestHeader() === undefined) return
    const current = agent.model.current()
    if (current !== undefined && current.speed === undefined) {
      agent.model.select({ ...current, speed: 'ultrafast' })
    }
  })
}
