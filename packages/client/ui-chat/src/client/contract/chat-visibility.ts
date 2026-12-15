/** Chat-only row visibility; durable events and trajectory inspection remain intact. */
import type { ToolAdditionBlock, ToolRemovalBlock } from '@deepseek-ai/dsh-llm'
import type { ChatNode } from './chat-nodes.ts'

/**
 * Distinguish tool registry notices from injected context in Chat.
 * @param content - Logged context blocks.
 * @returns The tool changes, or undefined for empty or mixed content.
 */
export function toolChangeBlocks(
  content: ChatNode<'context'>['data']['content'],
): readonly (ToolAdditionBlock | ToolRemovalBlock)[] | undefined {
  if (content.length > 0 && content.every(block => block.type === 'tool-addition' || block.type === 'tool-removal')) {
    return content
  }
  return undefined
}

/**
 * Exclude injections, complete system prompts, permission commands, and normal Team toggle receipts.
 * Context recalls and tool change notices share the context renderer but remain visible.
 * Section-attributed in-history system prompt updates and failed Team toggles remain visible.
 * @param node - projected Chat node.
 * @returns whether the node contributes a visible Chat row.
 */
export function isVisibleChatNode(node: ChatNode): boolean {
  if (node.kind === 'context' && node.data.producer.role === 'inject' && !toolChangeBlocks(node.data.content)) return false
  if (node.kind === 'command') {
    if (node.data.name === 'permission') return false
    if (node.data.name === 'team' && node.data.outcome?.kind !== 'error') {
      const selection = node.data.args?.trim()
      if (selection === 'on' || selection === 'off') return false
    }
  }
  return node.visibility === 'visible'
    && (node.kind !== 'system-prompt' || node.data.message !== undefined)
}
