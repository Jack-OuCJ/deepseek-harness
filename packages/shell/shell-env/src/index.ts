/**
 * Host policies for ordinary child-process variables and managed `DSH_*` shell facts.
 * Shell tools collect both per execution; external subagent providers receive only the ordinary overlay.
 *
 * @module @deepseek-ai/dsh-shell-env
 */

import { dirname } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { DSH_ENV_PREFIX, SENSITIVE_ENV_PATTERN } from '@deepseek-ai/dsh-subprocess'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { DshEnvironment, DshEnvironmentKey } from '@deepseek-ai/dsh-shell'
import { DSH_HOME_ENV, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { ShellEnvError } from './error.ts'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
// Declares `Context.profileContext`, the launcher-provided profile the built-ins read.
import type {} from '@deepseek-ai/dsh-app-boot'

export { ShellEnvError, type ShellEnvErrorCode } from './error.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    shellEnv: ShellEnvRegistry
  }
}

export const name = 'shell-env'
export const inject: string[] = []

/** Plugin config (all optional — the built-in facts resolve without defaults). */
export interface Config {
  /** DeepSeek Harness home directory exposed as `DSH_HOME`; defaults to `$DSH_HOME` or `~/.dsh`. */
  dshHome?: string
}

/** Runtime configuration schema for the shell-env plugin. */
export const Config: z<Config> = z.object({
  dshHome: z.string(),
})

/** Model-visible metadata for one managed `DSH_*` environment variable. */
export interface BashEnvVariable {
  /** Concise description of the environment fact represented by the variable. */
  description: string
}

/**
 * A plugin contribution to the managed environment of each model shell call.
 * Declared keys make ownership conflicts detectable before the first command;
 * `resolve` computes only the values available for the current execution.
 */
export interface BashEnvContributor {
  /** Stable contributor name used in diagnostics and duplicate detection. */
  name: string
  /** Complete set of `DSH_*` keys this contributor may return. */
  variables: Readonly<Record<DshEnvironmentKey, BashEnvVariable>>
  /**
   * Resolve this contributor's available values for one tool execution.
   * @param execution - the shell tool execution and its optional calling agent.
   * @returns a partial map containing only keys declared in {@link variables}.
   */
  resolve(execution: ToolExecution): Readonly<Partial<Record<DshEnvironmentKey, string>>>
}

/** A local shell, a remote or unverified target, or a local external subagent process. */
export type ExecutionEnvTarget = 'local' | 'remote' | 'subagent'

/** Ordinary variables only. An undefined entry removes the name; an empty string sets it. */
export type ExecutionEnv = Readonly<Record<string, string | undefined>>

/** Host-only policy for child processes. No resolver or overlay is accepted from tool arguments. */
export interface ExecutionEnvContributor {
  /** Stable identity across plugin reloads. */
  readonly name: string
  /**
   * Resolve one launch synchronously. Throw to deny the launch without exposing private diagnostics.
   * @param agent - initiating Agent, absent for calls outside an Agent.
   * @param target - execution target selected by the Host.
   * @returns ordinary overrides and removals, or undefined to leave this launch alone.
   */
  resolve(agent: ToolExecution['agent'], target: ExecutionEnvTarget): ExecutionEnv | undefined
}

/** An enumerable declaration returned by {@link ShellEnvRegistry.list}. */
export interface BashEnvVariableInfo extends BashEnvVariable {
  /** Contributor that owns the variable. */
  contributor: string
  /** Declared `DSH_*` environment variable name. */
  key: DshEnvironmentKey
}

const DSH_SHELL_KEY = `${DSH_ENV_PREFIX}SHELL` as const
const DSH_SESSION_ID_KEY = `${DSH_ENV_PREFIX}SESSION_ID` as const
const DSH_PROFILE_KEY = `${DSH_ENV_PREFIX}PROFILE` as const
const DSH_PROFILE_DIR_KEY = `${DSH_ENV_PREFIX}PROFILE_DIR` as const
const DSH_INSTALL_DIR_KEY = `${DSH_ENV_PREFIX}INSTALL_DIR` as const
const DSH_NODE_EXECUTABLE_KEY = `${DSH_ENV_PREFIX}NODE_EXECUTABLE` as const
const RESERVED_BASH_ENV_KEYS = new Set<DshEnvironmentKey>([
  DSH_HOME_ENV,
  DSH_SHELL_KEY,
  DSH_SESSION_ID_KEY,
  DSH_PROFILE_KEY,
  DSH_PROFILE_DIR_KEY,
  DSH_INSTALL_DIR_KEY,
  DSH_NODE_EXECUTABLE_KEY,
])
const BASH_ENV_KEY_SUFFIX = /^[A-Z][A-Z0-9_]*$/

/**
 * Registry (`ctx.shellEnv`) for trusted execution policies and managed shell facts.
 * Consumers apply ordinary overrides and removals after the credential scrub and ordinary options.
 * Shell tools inject the current `DSH_*` facts last, never inheriting that namespace from the Host.
 */
export class ShellEnvRegistry extends Service {
  private readonly policies = new Map<string, ExecutionEnvContributor>()
  private readonly lifetime = new AbortController()
  private readonly lookups = new Set<Promise<void>>()
  private readonly ancestors = new WeakMap<Agent, ReadonlySet<SessionId>>()
  private readonly required = new Map<SessionId, Set<string>>()
  private readonly contributors = new Map<string, BashEnvContributor>()
  private readonly keyOwners = new Map<DshEnvironmentKey, string>()
  private readonly dshHome: string

  /**
   * Create and install the `ctx.shellEnv` service.
   * @param ctx - Cordis context that owns the service and registrations.
   * @param config - home-directory configuration for the built-in variables.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'shellEnv')
    this.dshHome = resolveDshHome(config.dshHome)
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled(this.lookups)
    })
    ctx.on('agent/created', async ({ agent, signal }) => {
      if (this.required.size) await this.identify(agent, signal)
      return undefined
    })
  }

  /**
   * Prevent a managed Session and its subagents from falling back to the default environment.
   * This requirement survives contributor disposal for the registry lifetime; it retains no plugin code or variables.
   * @param name - policy that must supply an overlay for each launch.
   * @param sessionId - Session to protect, including across Agent recreation.
   */
  requireExecutionEnv(name: string, sessionId: SessionId): void {
    const first = this.required.size === 0
    const names = this.required.get(sessionId)
    if (names) names.add(name)
    else this.required.set(sessionId, new Set([name]))
    if (first) {
      for (const agent of this.ctx.get('agents')?.list() ?? []) void this.identify(agent)
    }
  }

  private parent(header: SessionHeader): SessionId | undefined {
    return header.origin === undefined || header.origin === 'subagent' ? header.parentSession : undefined
  }

  private identify(agent: Agent, signal?: AbortSignal): Promise<void> {
    const owner = this.lifetime.signal
    const lookup = this.trace(agent, signal ? AbortSignal.any([owner, signal]) : owner)
      .finally(() => { this.lookups.delete(lookup) })
    this.lookups.add(lookup)
    return lookup
  }

  // Keep the immutable chain on this exact Agent. A failed read blocks only this activation;
  // resuming it starts a new check. The Host also performs this check while a policy is unloaded.
  private async trace(agent: Agent, signal: AbortSignal): Promise<void> {
    const header = agent.session.header
    let id = this.parent(header)
    const chain = new Set<SessionId>()
    while (id !== undefined) {
      if (signal.aborted || chain.has(id) || id === header.id) return
      chain.add(id)
      const live = this.ctx.get('agents')?.get(id)
      let parent = live?.session.header
      if (!parent) {
        try {
          parent = (await this.ctx.get('sessionPersistence')?.stat(id, { signal }))?.header
        } catch (_unreadableParent) {
          // Storage messages may contain private data. executionEnv reports the unavailable chain.
          return
        }
      }
      if (parent?.id !== id) return
      id = this.parent(parent)
    }
    this.ancestors.set(agent, chain)
  }

  /**
   * Register trusted Host code, scoped to the registering plugin. Names must be unique.
   * @param contributor - policy evaluated synchronously for each launch.
   * @returns the disposer that unregisters this policy.
   */
  registerExecutionEnv(contributor: ExecutionEnvContributor): () => void {
    const { name } = contributor
    const dispose = this.ctx.effect(() => {
      if (!name.trim() || this.policies.has(name)) {
        throw new ShellEnvError('Execution policies require unique, non-empty names.', 'SHELL_ENV_CONTRIBUTION_INVALID')
      }
      this.policies.set(name, contributor)
      return () => { this.policies.delete(name) }
    }, 'shellEnv.registerExecutionEnv()')
    return () => void dispose()
  }

  /**
   * Resolve ordinary variables before applying managed shell facts. Never pass a local snapshot to a remote target.
   * @param agent - caller with its Session, or undefined for an agentless launch.
   * @param target - execution location selected by the Host.
   * @returns a frozen overlay with explicit removals, or undefined if no policy applies.
   */
  executionEnv(agent: ToolExecution['agent'], target: ExecutionEnvTarget): ExecutionEnv | undefined {
    const required = new Set<string>()
    if (agent && this.required.size) {
      const header = agent.session.header
      for (const name of this.required.get(header.id) ?? []) required.add(name)
      const parent = this.parent(header)
      if (parent !== undefined) {
        const chain = this.ancestors.get(agent)
        if (!chain) {
          throw new ShellEnvError('Execution policy identification is pending or failed. Retry Session recovery.', 'SHELL_ENV_POLICY_UNAVAILABLE')
        }
        for (const id of chain) {
          for (const name of this.required.get(id) ?? []) required.add(name)
        }
      }
    }
    if (!this.policies.size && !required.size) return undefined
    const entries = new Map<string, string | undefined>()
    for (const [name, policy] of this.policies) {
      let delta: [string, string | undefined][]
      try {
        const result = policy.resolve(agent, target)
        if (result === undefined) continue
        delta = Object.entries(result)
      } catch (_policyFailure) {
        // A resolver can throw credentials. Neither its message nor its cause may enter a tool result.
        throw new ShellEnvError(`Cannot apply execution policy "${name}" to ${target}. Check the Host configuration.`,
          'SHELL_ENV_POLICY_UNAVAILABLE')
      }
      if (target === 'remote') {
        throw new ShellEnvError('This target cannot apply a local execution policy.', 'SHELL_ENV_POLICY_UNAVAILABLE')
      }
      if (delta.length) required.delete(name)
      for (const [key, value] of delta) {
        if (!key || key.includes('=') || key.includes('\0') || key.toUpperCase().startsWith(DSH_ENV_PREFIX)
          || (value !== undefined && (SENSITIVE_ENV_PATTERN.test(key) || value.includes('\0')))) {
          throw new ShellEnvError(`Execution policy "${name}" returned a forbidden environment entry.`, 'SHELL_ENV_CONTRIBUTION_INVALID')
        }
        const normalized = process.platform === 'win32' ? key.toUpperCase() : key
        if (entries.has(normalized)) {
          throw new ShellEnvError(`Execution policies conflict on "${normalized}". Assign a single owner.`, 'SHELL_ENV_CONTRIBUTION_INVALID')
        }
        entries.set(normalized, value)
      }
    }
    if (required.size) {
      throw new ShellEnvError('A required execution policy is missing. Check the Host plugins.', 'SHELL_ENV_POLICY_UNAVAILABLE')
    }
    return entries.size ? Object.freeze(Object.fromEntries(entries)) : undefined
  }

  /**
   * Register one environment contributor. Names and keys are unique; built-in
   * keys are reserved. Registration is disposed with the calling plugin fiber.
   * @param contributor - declared key ownership and per-execution resolver.
   * @returns the disposer that unregisters the contribution.
   */
  register(contributor: BashEnvContributor): () => void {
    const dispose = this.ctx.effect(function* (this: ShellEnvRegistry) {
      if (contributor.name.trim().length === 0) {
        throw new Error('bash env contributor name must be non-empty')
      }
      if (this.contributors.has(contributor.name)) {
        throw new Error(`bash env contributor "${contributor.name}" is already registered`)
      }

      const variables = Object.entries(contributor.variables) as [DshEnvironmentKey, BashEnvVariable][]
      for (const [key, variable] of variables) {
        if (!key.startsWith(DSH_ENV_PREFIX)
          || !BASH_ENV_KEY_SUFFIX.test(key.slice(DSH_ENV_PREFIX.length))) {
          throw new Error(`bash env contributor "${contributor.name}" declared invalid key "${key}"`)
        }
        if (RESERVED_BASH_ENV_KEYS.has(key)) {
          throw new Error(`bash env contributor "${contributor.name}" cannot own reserved key "${key}"`)
        }
        if (variable.description.trim().length === 0) {
          throw new Error(`bash env contributor "${contributor.name}" must describe "${key}"`)
        }
        const owner = this.keyOwners.get(key)
        if (owner !== undefined) {
          throw new Error(`bash env key "${key}" is already owned by contributor "${owner}"; contributor "${contributor.name}" cannot also own it`)
        }
      }

      this.contributors.set(contributor.name, contributor)
      for (const [key] of variables) this.keyOwners.set(key, contributor.name)
      yield () => {
        this.contributors.delete(contributor.name)
        for (const [key] of variables) this.keyOwners.delete(key)
      }
    }.bind(this), 'bashEnv.register()')
    return () => void dispose()
  }

  /**
   * Build the trusted `DSH_*` snapshot for one shell tool execution.
   * @param execution - the current tool execution.
   * @returns an immutable environment overlay containing built-ins and current contributions.
   */
  collect(execution: ToolExecution): DshEnvironment {
    const values: Record<DshEnvironmentKey, string> = {
      [DSH_HOME_ENV]: this.dshHome,
      [DSH_SHELL_KEY]: '1',
    }
    // A single-executable application runs its embedded entry instead of a script argument. The
    // browser worker image answers no `node:sea`, so the module is looked up at run time.
    const sea = process.getBuiltinModule('node:sea') as typeof import('node:sea') | undefined
    if (sea === undefined || !sea.isSea()) values[DSH_NODE_EXECUTABLE_KEY] = process.execPath
    if (execution.agent !== undefined) {
      values[DSH_SESSION_ID_KEY] = execution.agent.session.header.id
    }
    const profile = this.ctx.get('profileContext')
    if (profile !== undefined) {
      values[DSH_PROFILE_KEY] = profile.name
      values[DSH_PROFILE_DIR_KEY] = profile.dir
      values[DSH_INSTALL_DIR_KEY] = dirname(profile.installAnchor)
    }

    for (const contributor of [...this.contributors.values()].sort((left, right) => left.name.localeCompare(right.name))) {
      const resolved = contributor.resolve(execution)
      for (const [rawKey, value] of Object.entries(resolved)) {
        const key = rawKey as DshEnvironmentKey
        if (!Object.hasOwn(contributor.variables, key)) {
          throw new ShellEnvError(`bash env contributor "${contributor.name}" returned undeclared key "${key}"`, 'SHELL_ENV_CONTRIBUTION_INVALID')
        }
        if (typeof value !== 'string') {
          throw new ShellEnvError(
            `bash env contributor "${contributor.name}" returned a non-string value for "${key}"`,
            'SHELL_ENV_CONTRIBUTION_INVALID',
          )
        }
        values[key] = value
      }
    }

    return Object.freeze(Object.fromEntries(Object.entries(values).sort(([left], [right]) => left.localeCompare(right))))
  }

  // TODO(bash-env-list-builtins): Include registry-owned built-ins before diagnostics,
  // prompt, or UI code treats list() as an exhaustive environment catalog.
  /**
   * Enumerate plugin-contributed variables without executing their resolvers.
   * @returns declarations sorted by environment variable name.
   */
  list(): BashEnvVariableInfo[] {
    return [...this.contributors.values()]
      .flatMap(contributor => Object.entries(contributor.variables).map(([key, variable]) => ({
        contributor: contributor.name,
        description: variable.description,
        key: key as DshEnvironmentKey,
      })))
      .sort((left, right) => left.key.localeCompare(right.key))
  }
}

/**
 * Load the shell-env plugin: register the `ctx.shellEnv` registry service.
 * @param ctx - Cordis context that owns the service and registrations.
 * @param config - home-directory configuration for the built-in variables.
 */
export function apply(ctx: Context, config: Config = {}): void {
  new ShellEnvRegistry(ctx, config)
}
