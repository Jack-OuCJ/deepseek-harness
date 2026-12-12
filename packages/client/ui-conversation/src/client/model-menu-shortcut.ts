/** Keyboard routing to the model menu already rendered in a composer. */
import type { ShortcutCommand, ShortcutContext } from '@deepseek-ai/dsh-client-shortcuts/client'

/**
 * Find the model menu in the focused Conversation occurrence, or in the main Conversation.
 * @param context - foreground input owner and original focus target.
 * @returns the existing model button's action when its menu can be opened.
 */
export function resolveModelMenuShortcut(context: ShortcutContext): ReturnType<ShortcutCommand['resolve']> {
  if (context.modal !== null || context.region === 'terminal') return { status: 'pass' }
  const document = context.target?.ownerDocument ?? window.document
  const conversation = context.target?.closest('[data-conversation-content]')
    ?? document.querySelector('[data-slot="main.conversation"] [data-conversation-content]')
  if (conversation === null) return { status: 'pass' }

  // A replacement picker can hide the built-in button and render its own in the same slot.
  const buttons = conversation.querySelectorAll<HTMLButtonElement>(
    '[data-slot="conversation.input.model"] button[aria-haspopup="menu"]',
  )
  const trigger = Array.from(buttons).find(button => button.closest('[data-conversation-content]') === conversation
    && button.closest('[inert], [hidden]') === null && button.checkVisibility({ visibilityProperty: true }))
  if (trigger === undefined || trigger.matches(':disabled, [aria-disabled="true"], [aria-expanded="true"]')) {
    return { status: 'pass' }
  }
  return {
    status: 'handled',
    run: () => {
      trigger.focus({ preventScroll: true })
      trigger.click()
    },
  }
}
