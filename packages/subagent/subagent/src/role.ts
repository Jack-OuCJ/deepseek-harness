/** Child-scoped system instructions and executor admission for trusted role overlays. @module */
import type { Context } from '@deepseek-ai/cordis'
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import { RUN_CODE_NAME, ToolCompositionError } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import { SubagentError } from './error.ts'
import type { SubagentRoleOverlay } from './types.ts'

const ROLE_SECTION = 'subagent:role'

function roleText(role: SubagentRoleOverlay): string {
  return `## Role instructions\n\n${role.instructions}`
}

function assertRolePrompt(prompt: PromptPresentation, text: string): void {
  if (prompt.sections.some(section => section.complete === true)) {
    throw new SubagentError('A complete system prompt cannot be combined with a subagent role. Choose a preset with an additive system prompt.', 'ROLE_PROMPT_UNAVAILABLE')
  }
  if (!prompt.sections.some(section => section.name === ROLE_SECTION && section.text === text
    && section.interpolate === false && section.retire !== true)) {
    throw new SubagentError('The active system prompt removed the subagent role instructions. Choose a preset that preserves them.', 'ROLE_PROMPT_UNAVAILABLE')
  }
}

/**
 * Refuse an incompatible prompt during setup, before a child can accept input.
 * @param child - unpublished Agent with its complete prompt composition.
 * @param role - expected role instructions.
 * @param signal - admission cancellation.
 */
export async function validateChildRolePrompt(child: Agent, role: SubagentRoleOverlay, signal: AbortSignal): Promise<void> {
  const modelSelection = child.model.current()
  /* v8 ignore next -- Fresh activation appends the initial model; cold activation requires a recorded or recovered route. */
  if (modelSelection === undefined) throw new SubagentError('The subagent role has no effective model.', 'ROLE_PROMPT_UNAVAILABLE')
  const assembled = await child.ctx.systemPrompt.assemble({ ...assembleContextFor(child, signal), modelSelection })
  assertRolePrompt(assembled, roleText(role))
}

/** Missing metadata (including a same-name replacement) does not confer access. */
function permitsReadOnly(tool: ToolDefinition | undefined): tool is ToolDefinition {
  return tool?.readOnly === true && tool.name !== RUN_CODE_NAME
}

/** Only live, scoped registrations admitted by this role are direct entries. */
function readOnlyRoot(): ToolRegistry {
  let registrations: Pick<ToolRegistry, 'get' | 'getAll'> | undefined
  return {
    inheritRegistrationFilter: true,
    admitsRegistration: permitsReadOnly,
    /* v8 ignore next 3 -- ToolsService registers on its scoped registration source, never on this root. */
    register() {
      throw new ToolCompositionError('Register read-only tools through ctx.tools')
    },
    include(registry) {
      /* v8 ignore next -- ToolsService includes its source at most once per root. */
      if (registrations !== undefined) throw new ToolCompositionError('The read-only root already has a registration source')
      registrations = registry
      return () => { registrations = undefined }
    },
    get(name, scope) {
      const tool = registrations?.get(name, scope)
      return permitsReadOnly(tool) ? tool : undefined
    },
    getAll(scope) {
      /* v8 ignore next -- ToolsService includes the source before serving reads and removes the root if installation fails. */
      if (registrations === undefined) return []
      return registrations.getAll(scope).filter(permitsReadOnly)
    },
  }
}

/**
 * Install one role for the child's full residency. Read-only children expose
 * audited calls directly, including when the inherited preset uses programs.
 * @param ctx - the child's scoped setup context.
 * @param role - the snapshotted role from the start descriptor.
 */
export function applyChildRole(ctx: Context, role: SubagentRoleOverlay): void {
  const text = roleText(role)
  ctx.systemPrompt.section({
    name: ROLE_SECTION,
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    interpolate: false,
    text,
  })
  ctx.on('system-prompt/assemble', async (prompt, _context, next) => {
    assertRolePrompt(prompt, text)
    const assembled = await next()
    assertRolePrompt(assembled, text)
    return assembled
  }, { prepend: true })
  if (role.permission === 'read-only') {
    ctx.tools.setRoot(readOnlyRoot())
    ctx.tools.guard((exec) => {
      const tool = exec.definition
      // Host registries wrap the admitted registration; an alternate pipeline must not bypass the wrapper.
      if (permitsReadOnly(tool) && ctx.tools.admitsRegistration(tool.origin ?? tool, exec.agent)
        && ctx.tools.get(exec.name, exec.agent) === tool) return undefined
      return {
        reason: `Tool "${exec.name}" is not available to this read-only subagent.`,
        info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
      }
    })
  }
}
