/** Reject one scheduler preparation to exercise the terminal internal-failure path. */
export const inject = ['tools', 'loader']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Scenario-owned runtime. */
export async function apply(ctx) {
  // Resolve through the running profile so packaged runs share the bundled pipeline class that ctx.tools runs.
  const { ToolExecutionPipeline } = await ctx.loader.import('@deepseek-ai/dsh-tools/pipeline')
  const { createUserMessage } = await ctx.loader.import('@deepseek-ai/dsh-llm')
  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    if (turn !== 2) return
    const sessionId = agent.id
    ctx.on('workspace/session-guard', header => header.id === sessionId ? true : undefined)
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Keep this follow-up queued.' }], source: { kind: 'user' },
    }))
  })
  const stages = ToolExecutionPipeline.prototype
  const prepare = stages.prepare
  ctx.effect(() => {
    stages.prepare = async function (input) {
      if (input.callId === 'scheduler-fail') {
        stages.prepare = prepare
        throw new Error('Snapshot scheduler preparation failed')
      }
      return prepare.call(this, input)
    }
    return () => { stages.prepare = prepare }
  }, 'snapshot scheduler failure')
}
