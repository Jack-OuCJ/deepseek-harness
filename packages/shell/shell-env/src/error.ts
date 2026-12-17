/** Machine-routable shell environment failures. @module */

import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * Every {@link ShellEnvError} code:
 * - `SHELL_ENV_CONTRIBUTION_INVALID` — malformed or conflicting variables. Fix the contributing plugins.
 * - `SHELL_ENV_POLICY_UNAVAILABLE` — a required policy is absent, failed or cannot apply to the target.
 * Neither failure permits a launch with a partial environment.
 */
export const SHELL_ENV_ERROR_CODES = ['SHELL_ENV_CONTRIBUTION_INVALID', 'SHELL_ENV_POLICY_UNAVAILABLE'] as const

/** One code from {@link SHELL_ENV_ERROR_CODES}. */
export type ShellEnvErrorCode = typeof SHELL_ENV_ERROR_CODES[number]

/** Shell environment failure carrying a stable {@link ShellEnvErrorCode}. */
export class ShellEnvError extends HarnessError {
  override readonly code: ShellEnvErrorCode

  /**
   * @param message - public diagnostic without environment values.
   * @param code - the failure class consumers route on.
   */
  constructor(message: string, code: ShellEnvErrorCode) {
    super(message, code)
    this.name = 'ShellEnvError'
    this.code = code
  }
}
