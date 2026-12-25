/**
 * Default model selection for an Agent without a session-specific selection.
 *
 * @module @deepseek-ai/dsh-agent-default-model
 */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile } from '@deepseek-ai/cordis'

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ModelSpeed, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-config-editor'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Default model selection for Agents created without an explicit model. */
    agentDefaultModel: AgentDefaultModelConfig
  }
}

/** Default model selection supplied by plugin configuration. */
export interface Config {
  /** Registered provider route. */
  provider: Volatile<string>
  /** Provider-owned model id. */
  model: Volatile<string>
  /** Adapter-owned reasoning effort; omission follows the provider default. */
  reasoningEffort: Volatile<string | undefined>
  /** Accelerated preferences by exact provider and model. Missing routes use Standard. */
  modelSpeeds: Volatile<Array<{
    /** Registered provider route. */
    provider: string
    /** Provider-owned model id. */
    model: string
    /** Last accelerated tier selected for this route. */
    speed: Exclude<ModelSpeed, 'standard'>
  }>>
}

/** Project stored settings onto the Agent-facing selection type. */
function selection(settings: { provider: string; model: string; reasoningEffort?: string }): ModelSelection {
  return {
    provider: settings.provider,
    model: settings.model,
    ...settings.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: brandString<ReasoningEffortId>(settings.reasoningEffort) },
  }
}

/**
 * Owns the default model selection independently of any Host or transport.
 * Each operation reads the owning Config references.
 */
export class AgentDefaultModelConfig extends Service {
  private saves: Promise<void> = Promise.resolve()

  static Config = z.object({
    provider: z.string().required().volatile(),
    model: z.string().required().volatile(),
    reasoningEffort: z.string().volatile(),
    modelSpeeds: z.array(z.object({
      provider: z.string().required(),
      model: z.string().required(),
      speed: z.union(['fast', 'ultrafast'] as const).required(),
    })).default([]).volatile(),
  })

  constructor(private readonly ownerContext: Context, private config: Config) {
    super(ownerContext, 'agentDefaultModel')

    ownerContext.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ownerContext.fiber)) })
  }

  /**
   * Read the current default model selection.
   * @returns a detached provider, model, and optional reasoning selection.
   */
  currentSelection(): ModelSelection {
    const reasoningEffort = this.config.reasoningEffort.get()
    return selection({
      provider: this.config.provider.get(), model: this.config.model.get(),
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    })
  }

  /**
   * Read a model’s speed preference independently of the default route.
   * @param route - provider and provider-owned model id.
   * @returns the saved acceleration tier, or undefined for Standard.
   */
  speedFor(route: Pick<ModelSelection, 'provider' | 'model'>): ModelSpeed | undefined {
    return this.config.modelSpeeds.get().findLast(item => item.provider === route.provider && item.model === route.model)?.speed
  }

  /**
   * Save a speed without changing the default model or effort. Standard removes the override.
   * @param route - provider and provider-owned model id.
   * @param speed - validated user selection.
   * @returns fulfillment after the optional profile write settles.
   */
  saveSpeed(route: Pick<ModelSelection, 'provider' | 'model'>, speed: ModelSpeed): Promise<void> {
    const { provider, model } = route
    return this.save((current) => {
      const modelSpeeds = this.config.modelSpeeds.get().filter(item => item.provider !== provider || item.model !== model)
      if (speed !== 'standard') modelSpeeds.push({ provider, model, speed })
      return { ...current, modelSpeeds }
    })
  }

  /**
   * Save the default route and effort without replacing speed preferences. A deployment without a configuration
   * editor keeps its composition entry. Saves commit in submission order; a failed
   * save rejects its caller without blocking later saves.
   * @param next - resolved selection accepted by an entry point.
   * @returns fulfillment after the optional profile write settles.
   */
  saveSelection(next: ModelSelection): Promise<void> {
    const config = {
      provider: next.provider, model: next.model,
      ...next.reasoningEffort === undefined ? {} : { reasoningEffort: String(next.reasoningEffort) },
    }
    return this.save(({ reasoningEffort: _previous, ...current }) => ({ ...current, ...config }))
  }

  private async save(change: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
    const entry = this.ownerContext.fiber.entry
    if (entry === undefined) return
    const editor = this.ctx.get('configEditor')
    if (editor === undefined) return
    const saved = this.saves.then(() => editor.edit(entry, change))
    this.saves = saved.catch(() => {})
    await saved
  }
}

export default AgentDefaultModelConfig
