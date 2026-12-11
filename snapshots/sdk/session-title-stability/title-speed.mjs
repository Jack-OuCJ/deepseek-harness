/** Select a speed preference for the fixture's automatic title requests. */
export const name = 'session-title-stability-speed'

/**
 * Set the saved speed before the first conversation turn.
 * @param {import('@deepseek-ai/cordis').Context} ctx - snapshot profile context.
 */
export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    agent.model.select({ provider: 'deepseek-official', model: 'deepseek-v4-flash', speed: 'ultrafast' })
  })
}
