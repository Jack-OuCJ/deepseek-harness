/**
 * Model-facing delegation through one configured `ctx.subagents` provider.
 * Provider lifecycle controls tool registration and context-sensitive schema
 * wording. Every delegation starts a managed activation and returns its child
 * id; the subagent runtime owns result delivery and resource cleanup.
 * @module @deepseek-ai/dsh-tool-subagent
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { defineTool, ToolArgsError, ToolContextUnavailableError, ToolRegistryUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  assertSubagentMaxDepth,
  delegationDepthOf,
  parentAgentOptionsForDelegation,
  SubagentError,
} from '@deepseek-ai/dsh-subagent'
import type { SubagentProvider, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import {
  delegationModelRequest,
  hasConfiguredLlmSelection,
  hasDelegationModelRequest,
  preflightChildLlmRoute,
  requestedAgentOptions,
} from './model-selection.ts'
import type { AllowedModelRoute, DelegationModelRequest } from './model-selection.ts'
import { registerListSubagentModels } from './list-models.ts'
import { SubagentPresetSelection, type PresetSelectionConfig, type PresetSelectionRequest } from './preset-selection.ts'
import { resolveSubagentRoleModel, roleModelAllowed } from './role-selection.ts'
import type { SubagentRole } from './role-selection.ts'
// Retains the released Session event declaration in emitted declarations.
import './model-selection-state.ts'
import type {} from './model-selection-settings.ts'

export const name = 'tool-subagent'
export const inject = ['tools', 'subagents', 'systemPrompt']

/**
 * Guidance section every delegation tool shares. Whichever registration the
 * system prompt renders lists the delegation tools the viewing scope's
 * registrations resolve.
 */
const DELEGATION_SECTION = 'tool:subagent'

/** Compare the execution-relevant fields from two detached settings reads. */
function sameRoleExecution(before: SubagentRole, current: SubagentRole): boolean {
  return before.instructions === current.instructions && before.permission === current.permission
    && before.model?.provider === current.model?.provider && before.model?.model === current.model?.model
    && before.model?.reasoningEffort === current.model?.reasoningEffort
}

/** Config: which registered provider this tool delegates to, plus child defaults. */
export interface Config extends PresetSelectionConfig {
  /** The `ctx.subagents` provider name to start runs on (e.g. `spawn`, `acp`). */
  provider: string
  /**
   * Model-facing tool name (default `subagent`). Each loaded instance must use
   * a distinct name.
   */
  toolName?: string
  /**
   * Expose optional child `provider`, `model`, and `reasoning_effort` fields.
   * Requires provider `agentOptions` support. Each call enforces the current
   * Host setting, or restricts explicit selection to the current parent route.
   */
  modelSelection?: boolean
  /**
   * Register the shared `list_subagent_models` tool for this scope.
   * Enable on only one instance per scope; defaults to false and does not
   * enable model selection. Discovery is removed when this instance unloads.
   */
  modelDiscovery?: boolean
  /**
   * Agent options applied to every child; omitted fields use child-loop defaults.
   */
  agentOptions?: AgentOptions
  /**
   * Maximum child depth: a non-negative safe integer (`0` forbids delegation),
   * or `'provider-managed'` to send no cap. A numeric cap
   * requires the provider's `depthLimit` capability (mount fails loud
   * otherwise). The provider checks the calling agent's current depth at every
   * start; the tool remains model-visible so runtime policy owns rejection.
   * `'provider-managed'` is for an out-of-process provider whose recursion
   * budget belongs to the child runtime or its own deployment. Omission reads
   * the current Host subagent depth setting (default `1`) at each delegation.
   */
  maxDepth?: number | 'provider-managed'
}

export const Config: z<Config> = z.object({
  provider: z.string().required(),
  toolName: z.string().default('subagent'),
  modelSelection: z.boolean().default(false),
  modelDiscovery: z.boolean().default(false),
  // Prevent Schemastery from materializing omitted agentOptions as `{}`.
  agentOptions: z.object({
    provider: z.string(),
    model: z.string(),
    reasoningEffort: z.string().min(1) as z<ReasoningEffortId | undefined>,
    maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  }).default(undefined as unknown as {
    provider: string
    model: string
    reasoningEffort: ReasoningEffortId
    maxTokens: number
  }),
  agentPreset: z.string().min(1),
  allowedAgentPresets: (z.array(z.string().min(1)).min(1) as z<string[] | undefined>).default(undefined),
  maxDepth: z.union([z.natural().max(Number.MAX_SAFE_INTEGER), z.const('provider-managed' as const)]),
})

/**
 * Model-facing wording from the provider's conversation-history descriptor
 * ({@link SubagentProvider.inheritsParentContext}).
 * A fresh child needs a standalone prompt; a forked child already sees the
 * conversation's completed turns — telling the model to restate everything
 * (or, worse, that the child "does not see this conversation") would be false
 * for a fork.
 * @param inheritsConversation - whether the child's conversation is seeded
 *   with the parent's completed turns; this says nothing about tool, service,
 *   scope, or authority inheritance.
 * @returns the tool `description` and the `prompt` parameter description.
 */
function providerWording(inheritsConversation: boolean): { description: string; promptDescription: string } {
  if (inheritsConversation) {
    return {
      description:
        'Delegate a task to a subagent that inherits this conversation: a child agent seeded with all '
        + 'completed turns so far (it does not see the current in-flight turn). Use this when the subtask '
        + 'builds on this conversation\'s context — a follow-up analysis, '
        + 'a review, a continuation — without consuming this conversation\'s context for the work itself. '
        + 'You receive its result, not its intermediate steps.',
      promptDescription:
        'The task for the subagent. It already sees this conversation\'s completed turns, so build on them '
        + 'freely and state only what is new.',
    }
  }
  return {
    description:
      'Delegate a self-contained task to a subagent (a separate agent that works in its own context) '
      + 'to offload focused, independent work — research, a scoped '
      + 'implementation, an analysis — so it does not consume this conversation\'s context. The subagent '
      + 'returns its result, not its intermediate steps.',
    promptDescription:
      'The complete, self-contained task for the subagent. It does not share this '
      + 'conversation\'s context, so include everything it needs.',
  }
}

/**
 * Install one delegation-tool composition.
 * The owning composition shares its registrations across Agents; child startup resolves the selected preset.
 * @param ctx - Context that owns the registrations.
 * @param config - delegation-tool configuration.
 */
export function apply(ctx: Context, config: Config): void {
  for (const field of ['persona', 'toolFilter']) {
    if (Object.hasOwn(config, field)) {
      throw new Error(`tool-subagent: ${field} is no longer supported; configure persona and tool plugins in an Agent Preset and select it with agentPreset (spawn only)`)
    }
  }
  const presets = new SubagentPresetSelection(config)
  if (presets.configured && ctx.get('agentPresets') === undefined) {
    throw new Error('tool-subagent: agent preset selection requires the agent-presets service')
  }
  // Direct apply() bypasses Schemastery's numeric constraints. A direct-apply
  // omission stays capless (the schema default only runs through the loader).
  if (config.maxDepth !== 'provider-managed') assertSubagentMaxDepth(config.maxDepth)
  const toolName = config.toolName ?? 'subagent'

  const modelSelectionEnabled = config.modelSelection === true

  const assertSubagentProviderConfiguration = (subagentProvider: SubagentProvider): void => {
    presets.assertProvider(subagentProvider)
    if (ctx.subagents.resolveMaxDepth(config.maxDepth) !== undefined && !subagentProvider.capabilities.depthLimit) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" cannot enforce maxDepth (no depthLimit capability) — `
        + 'set maxDepth: \'provider-managed\' to leave the recursion budget to the provider',
      )
    }
    if (config.agentOptions !== undefined && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child agentOptions`,
      )
    }
    if (modelSelectionEnabled && !subagentProvider.capabilities.agentOptions) {
      throw new Error(
        `tool-subagent: provider "${subagentProvider.name}" does not support child model selection`,
      )
    }
  }

  // Validate provider-owned config outside the optional LLM binding so an
  // invalid provider always rejects its registration or this plugin's load.
  ctx.on('subagent/provider-added', (subagentProvider) => {
    if (subagentProvider.name === config.provider) assertSubagentProviderConfiguration(subagentProvider)
  })
  const initialProvider = ctx.subagents.getProvider(config.provider)
  if (initialProvider !== undefined) assertSubagentProviderConfiguration(initialProvider)

  if (config.modelDiscovery === true) registerListSubagentModels(ctx)

  /**
   * Read the Host default child route for a call without route fields. It
   * replaces only parent inheritance: tool or provider route defaults win.
   */
  const settingsDefaultRoute = (subagentProvider: SubagentProvider): AllowedModelRoute | undefined => (
    modelSelectionEnabled && subagentProvider.agentRouteDefaults === undefined
      && config.agentOptions?.provider === undefined && config.agentOptions?.model === undefined
      ? ctx.get('subagentModelSelection')?.defaultRoute()
      : undefined
  )

  // Load order and HMR replacement can change provider availability while
  // this fiber remains active.
  let mounted: { roleSelectionEnabled: boolean; definition: ToolDefinition; disposeTool: () => void } | undefined
  const mount = (subagentProvider: SubagentProvider): void => {
    assertSubagentProviderConfiguration(subagentProvider)
    const wording = providerWording(subagentProvider.inheritsParentContext)
    const providerRouteDefaults = subagentProvider.agentRouteDefaults
    const freshLocal = subagentProvider.continuable === true && !subagentProvider.inheritsParentContext
    const roleSelectionEnabled = freshLocal && modelSelectionEnabled && subagentProvider.capabilities.role === true
    const providerSource = config.modelDiscovery === true ? ' Use a provider id listed by `list_subagent_models`.' : ''
    const definition = defineTool({
      name: toolName,
      host: 'independent',
      guidance: {
        section: DELEGATION_SECTION,
        order: 'TOOL_SUBAGENT',
        retirement: 'The subagent delegation tools are no longer available. Their instructions no longer apply.',
        text: available => `Start independent delegations with ${available.map(name => `\`${name}\``).join(' or ')} together in one assistant message and continue useful work while they run. The concurrency limit of all the subagents is ${ctx.subagents.maxActiveSubagents}. When only waiting for their results remains, end your turn instead of sleeping or polling; the next result starts a new turn. Collect the subagent results required to complete the task before giving the user a final answer.\n\nBash, formatters, code generators, and scripts can overwrite concurrent edits without conflict detection; coordinate their changes explicitly. The agent integrating the work must review the final diff and run relevant tests.`,
      },
      description: wording.description
        + ' This tool starts an independently managed subagent and immediately returns its name. If you are still online when it finishes, the runtime automatically delivers its completion notice. The notice includes the final answer unless the child sent you a message just before finishing.'
        + (subagentProvider.continuable === true
          ? ' Use `send_message` to steer it while running or continue its conversation after it finishes.'
          : ' This backend does not accept follow-up messages.')
        + (modelSelectionEnabled && subagentProvider.inheritsParentContext
          ? ' Changing the route can prevent provider-side reuse of the inherited conversation prefix.'
          : ''),
      parameters: {
        description: {
          type: 'string',
          required: true,
          description: 'A short (3-5 word) description of the delegated task, for display. '
            + "Use the language of the user's current request.",
        },
        name: {
          type: 'string',
          description: 'Optional short name for the subagent, unique among the subagents you create: lower-case letters, '
            + 'digits, and hyphens, starting with a letter, at most 32 characters; lead is reserved for the root agent. Omitted names default to agent-1, agent-2, and so on.',
        },
        prompt: {
          type: 'string',
          required: true,
          description: wording.promptDescription,
        },
        ...freshLocal && subagentProvider.capabilities.cwd === true ? {
          cwd: {
            type: 'string' as const,
            description: 'The child’s initial working directory. Use an existing directory, absolute or relative to the current working directory. Omit to inherit the current working directory. Without Full access, select the current directory or one inside it.',
          },
        } : {},
        ...presets.choices === undefined ? {} : {
          agent_preset: {
            type: 'string' as const,
            enum: [...presets.choices],
            description: presets.description,
          },
        },
        ...roleSelectionEnabled ? {
          role: {
            type: 'string' as const,
            description: 'Prefer a configured role that fits the task. Use its role id without provider, model, reasoning_effort, or agent_preset. Omit if no role fits.',
          },
        } : {},
        ...modelSelectionEnabled ? {
          provider: {
            type: 'string' as const,
            description: 'LLM provider id for the subagent. Set it with `model` only when the task requires a specific model.'
              + providerSource,
          },
          model: {
            type: 'string' as const,
            description: 'Model id within that provider; requires `provider`.',
          },
          reasoning_effort: {
            type: 'string' as const,
            description: 'Reasoning effort id; requires `provider` and `model`. Omit to use that model\'s default effort.',
          },
        } : {},
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'activation' },
            name: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
        presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (!parent) {
          // Non-agent callers provide no parent for delegation ownership.
          throw new ToolContextUnavailableError('subagent tool requires a calling agent (exec.agent was undefined)')
        }

        const presetRequest = args as PresetSelectionRequest
        const modelRequest = delegationModelRequest(args as DelegationModelRequest)
        const roleId = (args as { role?: string }).role
        const settings = ctx.get('subagentModelSelection')
        const startChild = async (options: AgentOptions | undefined, preset: string | undefined, role?: SubagentStartRequest['role']) => {
          exec.signal.throwIfAborted()
          const maxDepth = ctx.subagents.resolveMaxDepth(config.maxDepth)
          const started = await ctx.subagents.startActivation({
            provider: config.provider,
            label: args.description,
            ...args.name === undefined ? {} : { name: args.name },
            ...args.cwd === undefined ? {} : { modelCwd: args.cwd },
            prompt: [{ type: 'text', text: args.prompt }] as ContentBlock[],
            parent,
            ...preset === undefined ? {} : { agentPreset: preset },
            ...options === undefined ? {} : { agentOptions: options },
            ...role === undefined ? {} : { role },
            ...maxDepth === undefined ? {} : { maxDepth },
            signal: exec.signal,
            delivery: 'parent',
          })
          return { kind: 'activation' as const, name: started.name }
        }
        if (roleId !== undefined && roleId !== '') {
          const role = roleSelectionEnabled ? settings?.roles().find(candidate => candidate.enabled && candidate.id === roleId) : undefined
          if (role === undefined) {
            throw new ToolArgsError(['Select an enabled subagent role or omit `role`.'])
          }
          if (hasDelegationModelRequest(modelRequest) || presetRequest.agent_preset !== undefined) {
            throw new ToolArgsError(['Use `role` without `provider`, `model`, `reasoning_effort`, or `agent_preset`.'])
          }
          const resolved = role.model === undefined
            ? undefined
            : await resolveSubagentRoleModel(role, settings?.allowedRoutes(), ctx.get('llm'), exec.signal)
          exec.signal.throwIfAborted()
          if (ctx.subagents.getProvider(config.provider) !== subagentProvider) {
            throw new SubagentError(`subagent provider "${config.provider}" changed while resolving the child role; retry the delegation`, 'PROVIDER_CHANGED')
          }
          // Do not start with a role or model authorization withdrawn during adapter discovery.
          const currentSettings = ctx.get('subagentModelSelection')
          const current = currentSettings?.roles().find(candidate => candidate.enabled && candidate.id === roleId)
          if (current === undefined || !sameRoleExecution(role, current)) {
            throw new ToolArgsError(['The selected role changed while starting. Select a currently enabled role and try again.'])
          }
          const route = resolved !== undefined && roleModelAllowed(resolved, currentSettings?.allowedRoutes()) ? resolved : undefined
          const options = config.agentOptions?.maxTokens === undefined ? route : { ...route, maxTokens: config.agentOptions.maxTokens }
          return startChild(options, presets.resolve({}), { instructions: role.instructions, permission: role.permission })
        }

        const agentPreset = presets.resolve(presetRequest)
        const settingsRoute = hasDelegationModelRequest(modelRequest) ? undefined : settingsDefaultRoute(subagentProvider)
        const routes = modelSelectionEnabled && hasDelegationModelRequest(modelRequest)
          ? ctx.get('subagentModelSelection')?.allowedRoutes()
          : undefined
        const modelSelectionPolicy = routes === undefined ? undefined : { routes }
        const parentOptions = parentAgentOptionsForDelegation(parent)
        const requiresRoutePreflight = hasDelegationModelRequest(modelRequest)
          || hasConfiguredLlmSelection(config.agentOptions)
          || settingsRoute !== undefined
        // Like an explicit route, the settings route clears configured and inherited effort so the model's default applies.
        const configuredChildAgentOptions = settingsRoute !== undefined
          ? { ...config.agentOptions, ...settingsRoute, reasoningEffort: undefined }
          : requiresRoutePreflight && providerRouteDefaults !== undefined
            ? { ...providerRouteDefaults, ...config.agentOptions }
            : config.agentOptions
        const requestedChildAgentOptions = requestedAgentOptions(
          configuredChildAgentOptions,
          modelRequest,
          modelSelectionEnabled,
          modelSelectionPolicy,
          parentOptions,
        )
        if (subagentProvider.continuable !== true && requiresRoutePreflight) {
          const llm = ctx.get('llm')
          if (llm === undefined) {
            throw new ToolContextUnavailableError('cannot resolve the selected child LLM route because the `llm` service is unavailable')
          }
          const inheritParentReasoningEffort = providerRouteDefaults === undefined && !hasDelegationModelRequest(modelRequest)
            && settingsRoute === undefined
          await preflightChildLlmRoute(
            llm,
            parentOptions,
            requestedChildAgentOptions,
            exec.signal,
            inheritParentReasoningEffort,
          )
          if (ctx.subagents.getProvider(config.provider) !== subagentProvider) {
            throw new SubagentError(
              `subagent provider "${config.provider}" changed while resolving the child LLM route; retry the delegation`,
              'PROVIDER_CHANGED',
            )
          }
        }
        return startChild(requestedChildAgentOptions, agentPreset)
      },
    })
    const disposeTool = ctx.effect(() => ctx.tools.register(definition))
    // oxlint-disable-next-line typescript/no-misused-promises -- Tool and guidance disposal are synchronous.
    mounted = { roleSelectionEnabled, definition, disposeTool }
  }

  // Register listeners before checking presence so no synchronous change is missed.
  ctx.on('subagent/provider-added', (subagentProvider) => {
    if (subagentProvider.name === config.provider && mounted === undefined) mount(subagentProvider)
  })
  ctx.on('subagent/provider-removed', (name) => {
    if (name !== config.provider || mounted === undefined) return
    mounted.disposeTool()
    mounted = undefined
  })
  const present = ctx.subagents.getProvider(config.provider)
  if (present !== undefined) {
    mount(present)
  } else {
    // A backend fiber may activate later; a misspelled provider remains visible in this log.
    ctx.logger.info(`subagent provider "${config.provider}" not registered yet; the "${config.toolName ?? 'subagent'}" tool will register when it appears`)
  }
  ctx.systemPrompt.context({
    name: `tool:${toolName}:roles`,
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    interpolate: false,
    required: true,
    text: ({ agent }) => {
      if (agent === undefined || !mounted?.roleSelectionEnabled) return ''
      if (!ctx.tools.admitsRegistration(mounted.definition, agent)) {
        // A scoped proxy can forward the same delegation contract. A same-name shadow cannot.
        let proxy: ToolDefinition | undefined
        try {
          proxy = ctx.tools.get(toolName, agent)
        } catch (error) {
          if (error instanceof ToolRegistryUnavailableError) return ''
          throw error
        }
        if (proxy?.origin !== mounted.definition || !ctx.tools.admitsRegistration(proxy, agent)) return ''
      }
      const maxDepth = ctx.subagents.resolveMaxDepth(config.maxDepth)
      if (maxDepth !== undefined && delegationDepthOf(agent) >= maxDepth) return ''
      const roles = ctx.get('subagentModelSelection')?.roles().filter(role => role.enabled) ?? []
      if (roles.length === 0) return ''
      const choices = roles.map(({ id, description, permission, model }) =>
        JSON.stringify({ id, description, permission, model: model ?? 'inherit parent' }))
      return `Prefer a suitable role when calling \`${toolName}\`, or omit \`role\` if none fits. `
        + 'A role uses its configured instructions and permissions; do not also select a model or a preset. '
        + 'An unavailable role model is replaced by the parent model.\n' + choices.join('\n')
    },
  })
  ctx.systemPrompt.context({
    name: `tool:${toolName}:depth`,
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    text: (context) => {
      if (context.agent === undefined || mounted === undefined) return ''
      const maxDepth = ctx.subagents.resolveMaxDepth(config.maxDepth)
      if (maxDepth === undefined) return ''
      const depth = delegationDepthOf(context.agent)
      if (depth < maxDepth) return ''
      return `Delegation depth for \`${toolName}\`: current ${depth}, maximum ${maxDepth}, remaining levels 0.`
        + ` Do not call \`${toolName}\` at this depth; carry out the work directly.`
    },
  })
}
