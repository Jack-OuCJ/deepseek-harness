/**
 * Plain-text line-break normalization for the composer editor: raw `\r\n`,
 * `\r`, and `\n` must live as Lexical `LineBreakNode`s (or paragraph splits),
 * never inside a `TextNode`. A literal trailing `\n` inside a `TextNode`
 * collapses under `white-space: pre-wrap` at rest, then expands by a full
 * empty line when Lexical appends `COMPOSITION_SUFFIX` (`\u200B`) during IME
 * composition.
 */
import type { LexicalEditor, LexicalNode, NodeKey, PointType, RangeSelection } from 'lexical'
import {
  $createLineBreakNode, $createTextNode, $getEditor, $getSelection,
  $isRangeSelection, $setCompositionKey, TextNode,
} from 'lexical'
import { mergeRegister } from '@lexical/utils'
import { TextRefNode } from './text-ref.ts'

/** Matches every line-break form that becomes a line break in the composer. */
const LINE_BREAK_RE = /\r\n|\r|\n/
/** Global form for normalizing or scanning every line break in one pass. */
const LINE_BREAK_GLOBAL_RE = /\r\n|\r|\n/g

/**
 * Normalize `\r\n` and standalone `\r` to `\n`.
 * @param text - plain text input.
 * @returns text with LF line breaks only.
 */
export function normalizeLineBreaks(text: string): string {
  return text.replace(LINE_BREAK_GLOBAL_RE, '\n')
}

/**
 * Split `text` on every `\r\n`, `\r`, or `\n` line break.
 * @param text - plain text input.
 * @returns the ordered line slices.
 */
export function splitPlainLines(text: string): string[] {
  return text.split(LINE_BREAK_RE)
}

/**
 * Insert plain text over `selection`, converting `\r\n`, `\r`, and `\n` into
 * `LineBreakNode`s instead of leaving raw line breaks inside a `TextNode`.
 * Single-line text keeps `selection.insertText` directly. Must run inside an
 * editor update.
 * @param selection - live range selection to replace.
 * @param text - plain text to insert.
 */
export function $insertPlainText(selection: RangeSelection, text: string): void {
  const lines = splitPlainLines(text)
  if (lines.length === 1) {
    selection.insertText(text)
    return
  }
  const compositionKey = $getEditor()._compositionKey
  if (
    compositionKey !== null
    && (
      selection.anchor.key === compositionKey
      || selection.focus.key === compositionKey
      || selection.getNodes().some(node => node.getKey() === compositionKey)
    )
  ) {
    $setCompositionKey(null)
  }
  const nodes: LexicalNode[] = []
  for (const [index, line] of lines.entries()) {
    if (index > 0) nodes.push($createLineBreakNode())
    if (line !== '') nodes.push($createTextNode(line))
  }
  selection.insertNodes(nodes)
}

interface MappedPoint {
  readonly key: NodeKey
  readonly offset: number
  readonly type: 'text' | 'element'
}

type SplitSegment =
  | { readonly kind: 'text'; readonly start: number; readonly end: number; readonly key: NodeKey }
  | { readonly kind: 'break'; readonly start: number; readonly end: number; readonly childOffset: number }

function mapPointAfterSplit(
  point: PointType,
  nodeKey: NodeKey,
  parentKey: NodeKey,
  index: number,
  delta: number,
  segments: readonly SplitSegment[],
): MappedPoint | null {
  if (point.type === 'element') {
    if (point.key !== parentKey) return null
    return { key: parentKey, offset: point.offset > index ? point.offset + delta : point.offset, type: 'element' }
  }
  if (point.key !== nodeKey) return null
  const offset = point.offset
  for (const segment of segments) {
    if (segment.kind === 'text' && offset >= segment.start && offset <= segment.end) {
      return { key: segment.key, offset: offset - segment.start, type: 'text' }
    }
  }
  for (const segment of segments) {
    if (segment.kind === 'break' && offset <= segment.end) {
      return {
        key: parentKey,
        offset: index + segment.childOffset + (offset <= segment.start ? 0 : 1),
        type: 'element',
      }
    }
  }
  /* v8 ignore next -- offset is bounded by node text length and covered by the segment scan above. */
  return { key: parentKey, offset: index + delta + 1, type: 'element' }
}

/**
 * Replace every embedded `\r\n`, `\r`, or `\n` inside a text node with
 * `LineBreakNode`s in one pass while keeping both text and element endpoints
 * of any active `RangeSelection` at the same logical position.
 * @param node - dirty `TextNode` or `TextRefNode`.
 */
function $splitEmbeddedLineBreaks(node: TextNode): void {
  const text = node.getTextContent()
  if (!LINE_BREAK_RE.test(text)) return
  const parent = node.getParent()
  /* v8 ignore next -- a transformed TextNode is attached to a parent block. */
  if (parent === null) return

  const format = node.getFormat()
  const style = node.getStyle()
  const detail = node.getDetail()
  const replacement: LexicalNode[] = []
  const segments: SplitSegment[] = []
  let cursor = 0

  const pushText = (start: number, end: number): void => {
    if (end <= start) return
    const part = $createTextNode(text.slice(start, end))
    part.setFormat(format)
    part.setStyle(style)
    part.setDetail(detail)
    replacement.push(part)
    segments.push({ kind: 'text', start, end, key: part.getKey() })
  }

  for (const match of text.matchAll(LINE_BREAK_GLOBAL_RE)) {
    const start = match.index
    const end = start + match[0].length
    pushText(cursor, start)
    const childOffset = replacement.length
    replacement.push($createLineBreakNode())
    segments.push({ kind: 'break', start, end, childOffset })
    cursor = end
  }
  pushText(cursor, text.length)

  const nodeKey = node.getKey()
  const parentKey = parent.getKey()
  const index = node.getIndexWithinParent()
  const delta = replacement.length - 1
  const selection = $getSelection()
  const mappedAnchor = $isRangeSelection(selection)
    ? mapPointAfterSplit(selection.anchor, nodeKey, parentKey, index, delta, segments)
    : null
  const mappedFocus = $isRangeSelection(selection)
    ? mapPointAfterSplit(selection.focus, nodeKey, parentKey, index, delta, segments)
    : null

  parent.splice(index, 0, replacement)
  node.remove(true)

  if (mappedAnchor === null && mappedFocus === null) return
  const nextSelection = $getSelection()
  /* v8 ignore next -- splice/remove retains the active RangeSelection. */
  if (!$isRangeSelection(nextSelection)) return
  if (mappedAnchor !== null) nextSelection.anchor.set(mappedAnchor.key, mappedAnchor.offset, mappedAnchor.type)
  if (mappedFocus !== null) nextSelection.focus.set(mappedFocus.key, mappedFocus.offset, mappedFocus.type)
}

/**
 * Register the line-break invariant for both plain `TextNode`s and `TextRefNode`s.
 * @param editor - the shell-owned editor.
 * @returns the unregister disposer.
 */
export function registerLineBreakNormalization(editor: LexicalEditor): () => void {
  return mergeRegister(
    editor.registerNodeTransform(TextNode, $splitEmbeddedLineBreaks),
    editor.registerNodeTransform(TextRefNode, $splitEmbeddedLineBreaks),
  )
}
