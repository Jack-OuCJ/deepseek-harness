// @vitest-environment jsdom
/**
 * Composer line-break normalization: raw `\r\n`, `\r`, and `\n` must never
 * remain inside a Lexical `TextNode` or `TextRefNode`, so IME composition's
 * trailing `COMPOSITION_SUFFIX` (`\u200B`) cannot un-collapse a hidden newline
 * into a phantom empty line.
 */
import { Context } from '@deepseek-ai/cordis'
import { createHeadlessEditor } from '@lexical/headless'
import { registerPlainText } from '@lexical/plain-text'
import type { LexicalEditor, ParagraphNode } from 'lexical'
import {
  $createParagraphNode, $createRangeSelection, $createTextNode,
  $getRoot, $getSelection, $isLineBreakNode, $isRangeSelection, $isTextNode,
  $setCompositionKey, $setSelection, CONTROLLED_TEXT_INSERTION_COMMAND, UNDO_COMMAND,
} from 'lexical'
import { describe, expect, it, vi } from 'vitest'
import { scanTextRefs } from '../src/client/input/decorations.ts'
import {
  $insertPlainText, normalizeLineBreaks, registerLineBreakNormalization, splitPlainLines,
} from '../src/client/input/editor/line-breaks.ts'
import { $projectComposer } from '../src/client/input/editor/projection.ts'
import { $replaceDetectSpanWithText } from '../src/client/input/editor/span-map.ts'
import { registerTextRefDecoration, TextRefNode } from '../src/client/input/editor/text-ref.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'

function makeEditor(): LexicalEditor {
  return createHeadlessEditor({
    namespace: 'line-breaks-spec',
    nodes: [TextRefNode],
    onError: (error) => { throw error },
  })
}

function makeShell(): SessionInputShell {
  return new SessionInputShell({
    actx: new Context(),
    defaultSink: vi.fn(),
    commandAttachments: {
      serialize: async () => [],
      release: () => {},
      unsupportedNotice: () => '',
    },
  })
}

function readNodeShape(editor: LexicalEditor): {
  readonly blocks: readonly (readonly string[])[]
  readonly textNodes: readonly string[]
  readonly clipboardText: string
  readonly caret: number | null
  readonly selection: { readonly start: number; readonly end: number } | null
} {
  return editor.getEditorState().read(() => {
    const blocks = $getRoot().getChildren().map((block) => {
      const children = (block as ParagraphNode).getChildren()
      return children.map((child) => {
        if ($isLineBreakNode(child)) return '<br>'
        if ($isTextNode(child)) return `text:${JSON.stringify(child.getTextContent())}`
        return child.getType()
      })
    })
    const textNodes = $getRoot().getAllTextNodes().map(node => node.getTextContent())
    let seq = 0
    const projection = $projectComposer(() => ++seq)
    return {
      blocks,
      textNodes,
      clipboardText: projection.clipboardText,
      caret: projection.caret,
      selection: projection.selection,
    }
  })
}

function assertNoEmbeddedLineBreaks(editor: LexicalEditor): void {
  const { textNodes } = readNodeShape(editor)
  for (const text of textNodes) {
    expect(text).not.toMatch(/[\r\n]/)
  }
}

describe('normalizeLineBreaks, splitPlainLines & $insertPlainText', () => {
  it('normalizes and splits LF, CRLF, and standalone CR uniformly', () => {
    expect(normalizeLineBreaks('a\nb\r\nc\rd\n')).toBe('a\nb\nc\nd\n')
    expect(splitPlainLines('a\nb\r\nc\rd\n')).toEqual(['a', 'b', 'c', 'd', ''])
  })

  it('keeps single-line text and tabs on the direct insertText path', () => {
    const editor = makeEditor()
    editor.update(() => {
      const p = $createParagraphNode()
      $getRoot().append(p)
      $insertPlainText(p.selectEnd(), 'alpha\tbeta')
    }, { discrete: true })
    const shape = readNodeShape(editor)
    expect(shape.blocks).toEqual([['text:"alpha\\tbeta"']])
    expect(shape.clipboardText).toBe('alpha\tbeta')
    expect(shape.caret).toBe(10)
  })

  it('turns trailing, leading, consecutive, CRLF, and CR line breaks into LineBreakNodes', () => {
    const editor = makeEditor()
    editor.update(() => {
      const p = $createParagraphNode()
      $getRoot().append(p)
      $insertPlainText(p.selectEnd(), 'PR3 已经合并了。\n')
    }, { discrete: true })
    expect(readNodeShape(editor)).toMatchObject({
      blocks: [['text:"PR3 已经合并了。"', '<br>']],
      clipboardText: 'PR3 已经合并了。\n',
      caret: 11,
    })
    assertNoEmbeddedLineBreaks(editor)

    editor.update(() => {
      const root = $getRoot()
      root.clear()
      const p = $createParagraphNode()
      root.append(p)
      $insertPlainText(p.selectEnd(), '\na\r\n\nb\rc\n')
    }, { discrete: true })
    expect(readNodeShape(editor)).toMatchObject({
      blocks: [['<br>', 'text:"a"', '<br>', '<br>', 'text:"b"', '<br>', 'text:"c"', '<br>']],
      clipboardText: '\na\n\nb\nc\n',
    })
    assertNoEmbeddedLineBreaks(editor)
  })

  it('clears compositionKey when multi-line insertion splits the composing node, and preserves it otherwise', () => {
    const editor = makeEditor()
    editor.update(() => {
      const first = $createParagraphNode()
      const composing = $createTextNode('abc')
      first.append(composing)
      const second = $createParagraphNode()
      const other = $createTextNode('xy')
      second.append(other)
      $getRoot().append(first, second)
      $setCompositionKey(composing.getKey())
      // Multi-line insert on a different paragraph keeps compositionKey intact.
      $insertPlainText(other.select(1, 1), '1\n2')
      expect(editor._compositionKey).toBe(composing.getKey())
      // Multi-line insert splitting the composing node clears stale compositionKey.
      $insertPlainText(composing.select(1, 1), 'p\nq')
      expect(editor._compositionKey).toBeNull()
      // Multi-line insert with an element-key compositionKey also clears it.
      $setCompositionKey(first.getKey())
      $insertPlainText(first.select(0, 0), 'r\ns')
      expect(editor._compositionKey).toBeNull()
    }, { discrete: true })
    assertNoEmbeddedLineBreaks(editor)
    expect(readNodeShape(editor).clipboardText).toBe('r\nsap\nqbc\nx1\n2y')
  })

  it('replaces a detect span (including empty root) with LineBreakNodes', () => {
    const editor = makeEditor()
    editor.update(() => {
      expect($replaceDetectSpanWithText({ start: 0, end: 0 }, 'line1\r\nline2\n')).toBe(true)
    }, { discrete: true })
    expect(readNodeShape(editor)).toMatchObject({
      blocks: [['text:"line1"', '<br>', 'text:"line2"', '<br>']],
      clipboardText: 'line1\nline2\n',
      caret: 12,
    })
    assertNoEmbeddedLineBreaks(editor)
  })
})

describe('registerLineBreakNormalization', () => {
  it('splits middle, trailing, leading, standalone, and repeated (>100) line breaks in one pass', () => {
    const editor = makeEditor()
    const unregister = registerLineBreakNormalization(editor)
    const unregisterPlain = registerPlainText(editor)
    try {
      for (const sample of ['a\nb', 'a\n', '\nb', '\n', 'a\r\nb\rc\n\n']) {
        editor.update(() => {
          const root = $getRoot()
          root.clear()
          const p = $createParagraphNode()
          p.append($createTextNode(sample))
          root.append(p)
          $setSelection(null)
        }, { discrete: true })
        assertNoEmbeddedLineBreaks(editor)
        expect(readNodeShape(editor).clipboardText).toBe(sample.replace(/\r\n|\r/g, '\n'))
      }

      // Over 100 line breaks in a single controlled insertion must not hit Lexical's transform loop cap.
      const manyBreaks = 'a\n'.repeat(120)
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        root.append(p)
        p.select(0, 0)
      }, { discrete: true })
      editor.update(() => {
        editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, manyBreaks)
      }, { discrete: true })
      assertNoEmbeddedLineBreaks(editor)
      expect(readNodeShape(editor).clipboardText).toBe(manyBreaks)
    } finally {
      unregisterPlain()
      unregister()
    }
  })

  it('preserves text carets, element endpoints, sibling selections, and forward/backward ranges across splits', () => {
    const editor = makeEditor()
    const unregister = registerLineBreakNormalization(editor)
    try {
      // Element caret at paragraph start (0, 0) must stay at detect 0 (no right-shift drift).
      for (const sample of ['a\n', 'a\r\nb']) {
        editor.update(() => {
          const root = $getRoot()
          root.clear()
          const p = $createParagraphNode()
          p.append($createTextNode(sample))
          root.append(p)
          p.select(0, 0)
        }, { discrete: true })
        expect(readNodeShape(editor).caret).toBe(0)
      }

      // Element caret at paragraph end (1, 1) and range (0, 1) adjust by added child count.
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        p.append($createTextNode('a\r\nb'))
        root.append(p)
        p.select(1, 1)
      }, { discrete: true })
      expect(readNodeShape(editor).caret).toBe(3)

      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        p.append($createTextNode('a\r\nb'))
        root.append(p)
        p.select(0, 1)
      }, { discrete: true })
      expect(readNodeShape(editor).selection).toEqual({ start: 0, end: 3 })

      // Selection on a different paragraph (element or text) stays untouched when another node splits.
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const first = $createParagraphNode()
        const second = $createParagraphNode()
        const otherText = $createTextNode('keep')
        first.append($createTextNode('a\nb'))
        second.append(otherText)
        root.append(first, second)
        second.select(0, 0)
      }, { discrete: true })
      expect(readNodeShape(editor).caret).toBe(4)

      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const first = $createParagraphNode()
        const second = $createParagraphNode()
        const otherText = $createTextNode('keep')
        first.append($createTextNode('a\nb'))
        second.append(otherText)
        root.append(first, second)
        otherText.select(2, 2)
      }, { discrete: true })
      expect(readNodeShape(editor).caret).toBe(6)

      // Collapsed caret before leading newline (\nb at offset 0 -> before <br>, detect 0).
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        const text = $createTextNode('\nb')
        p.append(text)
        root.append(p)
        text.select(0, 0)
      }, { discrete: true })
      expect(readNodeShape(editor)).toMatchObject({
        blocks: [['<br>', 'text:"b"']],
        caret: 0,
      })

      // Collapsed caret after trailing newline (hello\n at offset 6 -> after <br>, detect 6).
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        const text = $createTextNode('hello\n')
        p.append(text)
        root.append(p)
        text.select(6, 6)
      }, { discrete: true })
      expect(readNodeShape(editor)).toMatchObject({
        blocks: [['text:"hello"', '<br>']],
        caret: 6,
      })

      // Collapsed caret before trailing newline (hello\n at offset 5 -> end of "hello", detect 5).
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        const text = $createTextNode('hello\n')
        p.append(text)
        root.append(p)
        text.select(5, 5)
      }, { discrete: true })
      expect(readNodeShape(editor)).toMatchObject({
        blocks: [['text:"hello"', '<br>']],
        caret: 5,
      })

      // Forward range selection covering exact newline in "a\nb" ([1, 2]).
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        const text = $createTextNode('a\nb')
        p.append(text)
        root.append(p)
        text.select(1, 2)
      }, { discrete: true })
      expect(readNodeShape(editor)).toMatchObject({
        blocks: [['text:"a"', '<br>', 'text:"b"']],
        selection: { start: 1, end: 2 },
      })

      // Backward range selection ending at newline start (anchor=2, focus=1 in "a\nb").
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        const text = $createTextNode('a\nb')
        p.append(text)
        root.append(p)
        const selection = $createRangeSelection()
        selection.anchor.set(text.getKey(), 2, 'text')
        selection.focus.set(text.getKey(), 1, 'text')
        $setSelection(selection)
      }, { discrete: true })
      editor.read(() => {
        const selection = $getSelection()
        expect($isRangeSelection(selection) && selection.isBackward()).toBe(true)
      })
      expect(readNodeShape(editor)).toMatchObject({
        blocks: [['text:"a"', '<br>', 'text:"b"']],
        selection: { start: 1, end: 2 },
      })

      // Caret placed mid-CRLF (offset 2 inside "a\r\nb") lands after the single <br> (detect 2).
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const p = $createParagraphNode()
        const text = $createTextNode('a\r\nb')
        p.append(text)
        root.append(p)
        text.select(2, 2)
      }, { discrete: true })
      expect(readNodeShape(editor)).toMatchObject({
        blocks: [['text:"a"', '<br>', 'text:"b"']],
        caret: 2,
      })

      // Anchor inside split node while focus stays on a sibling node (covers single-side mappedAnchor/mappedFocus).
      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const first = $createParagraphNode()
        const second = $createParagraphNode()
        const a = $createTextNode('x\ny')
        const b = $createTextNode('tail')
        first.append(a)
        second.append(b)
        root.append(first, second)
        const selection = $createRangeSelection()
        selection.anchor.set(a.getKey(), 1, 'text')
        selection.focus.set(b.getKey(), 2, 'text')
        $setSelection(selection)
      }, { discrete: true })
      expect(readNodeShape(editor).selection).toEqual({ start: 1, end: 6 })

      editor.update(() => {
        const root = $getRoot()
        root.clear()
        const first = $createParagraphNode()
        const second = $createParagraphNode()
        const a = $createTextNode('head')
        const b = $createTextNode('x\ny')
        first.append(a)
        second.append(b)
        root.append(first, second)
        const selection = $createRangeSelection()
        selection.anchor.set(a.getKey(), 2, 'text')
        selection.focus.set(b.getKey(), 1, 'text')
        $setSelection(selection)
      }, { discrete: true })
      expect(readNodeShape(editor).selection).toEqual({ start: 2, end: 6 })
    } finally {
      unregister()
    }
  })

  it('splits CR inserted inside a TextRefNode and never matches quoted paths across CR', () => {
    // Open-quote folder prefix stops before CR rather than spanning across it.
    expect(scanTextRefs('@"src/\rfile"', new Map())).toEqual([{ start: 0, end: 6, trigger: '@' }])

    const editor = makeEditor()
    const unregisterPlain = registerPlainText(editor)
    const unregisterLineBreaks = registerLineBreakNormalization(editor)
    const unregisterTextRef = registerTextRefDecoration(editor, () => new Map())
    try {
      editor.update(() => {
        const p = $createParagraphNode()
        p.append($createTextNode('@"src/file"'))
        $getRoot().append(p)
      }, { discrete: true })
      editor.update(() => {
        const refNode = $getRoot().getAllTextNodes()[0]
        expect(refNode).toBeInstanceOf(TextRefNode)
        refNode?.select(6, 6)
        editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, '\r')
      }, { discrete: true })
      assertNoEmbeddedLineBreaks(editor)
      expect(readNodeShape(editor).clipboardText).toBe('@"src/\nfile"')
    } finally {
      unregisterTextRef()
      unregisterLineBreaks()
      unregisterPlain()
    }
  })

  it('defers splitting an actively composing TextNode until composition ends', () => {
    const editor = makeEditor()
    const unregister = registerLineBreakNormalization(editor)
    try {
      let key = ''
      editor.update(() => {
        const p = $createParagraphNode()
        const text = $createTextNode('abc\n')
        key = text.getKey()
        p.append(text)
        $getRoot().append(p)
        $setCompositionKey(key)
      }, { discrete: true })
      // While composing, Lexical skips transforming the active composition node.
      expect(readNodeShape(editor).textNodes).toEqual(['abc\n'])

      editor.update(() => {
        $setCompositionKey(null)
        const node = $getRoot().getAllTextNodes()[0]
        node?.markDirty()
      }, { discrete: true })
      assertNoEmbeddedLineBreaks(editor)
      expect(readNodeShape(editor).blocks).toEqual([['text:"abc"', '<br>']])
    } finally {
      unregister()
    }
  })
})

describe('SessionInputShell line-break normalization', () => {
  it('converts pasted trailing/internal newlines to LineBreakNodes with and without focus, and keeps PASTE_TAG undo', async () => {
    const shell = makeShell()
    try {
      // Unfocused paste (no selection yet).
      shell.paste('PR3 已经合并了。\n')
      expect(shell.state.getSnapshot().draft).toBe('PR3 已经合并了。\n')
      assertNoEmbeddedLineBreaks(shell.editor)
      expect(readNodeShape(shell.editor).blocks).toEqual([['text:"PR3 已经合并了。"', '<br>']])

      // Paste with an active selection inside the editor.
      shell.paste('第二行\r\n第三行')
      expect(shell.state.getSnapshot().draft).toBe('PR3 已经合并了。\n第二行\n第三行')
      assertNoEmbeddedLineBreaks(shell.editor)

      // Single undo removes the second paste atomically.
      shell.editor.dispatchCommand(UNDO_COMMAND, undefined)
      await vi.waitFor(() => {
        expect(shell.state.getSnapshot().draft).toBe('PR3 已经合并了。\n')
      })
    } finally {
      shell.dispose()
    }
  })

  it('keeps setDraft idempotent on CRLF/CR, preserves restoreDraft reference/quote offsets, and normalizes async inserts', () => {
    const shell = makeShell()
    try {
      shell.setDraft('a\r\nb\rc')
      expect(shell.state.getSnapshot().draft).toBe('a\nb\nc')
      assertNoEmbeddedLineBreaks(shell.editor)

      // Move caret away from end; repeating setDraft with equivalent CRLF must be a no-op.
      shell.editor.update(() => {
        const first = $getRoot().getAllTextNodes()[0]
        first?.select(0, 0)
      }, { discrete: true })
      const revBefore = shell.state.getSnapshot().draftRev
      shell.setDraft('a\r\nb\rc')
      expect(shell.state.getSnapshot().draftRev).toBe(revBefore)
      expect(readNodeShape(shell.editor).caret).toBe(0)

      // restoreDraft slices on raw UTF-16 offsets, then normalizes each slice and recomputes offsets.
      shell.setDraft({
        text: 'x\r\n@ref\r"quote"\r\nz',
        references: [{
          source: 'file',
          ref: 'src/a.ts',
          label: 'a.ts',
          offset: 3,
          length: 4,
          clipboardText: '@ref',
        }],
        quotes: [{
          offset: 8,
          length: 7,
          text: 'quoted text',
        }],
      })
      const restored = shell.draftSnapshot
      expect(restored.text).toBe('x\n@ref\n> quoted text\nz')
      expect(restored.references).toHaveLength(1)
      expect(restored.references[0]?.offset).toBe(2)
      expect(restored.quotes).toHaveLength(1)
      expect(restored.quotes?.[0]?.offset).toBe(7)
      assertNoEmbeddedLineBreaks(shell.editor)

      const span = shell.actions.captureInsertion()
      expect(shell.actions.insertText('\nvoice\r\nline\n', span)).toBe(true)
      expect(shell.state.getSnapshot().draft).toBe('x\n@ref\n> quoted text\nz\nvoice\nline\n')
      assertNoEmbeddedLineBreaks(shell.editor)
    } finally {
      shell.dispose()
    }
  })

  it('defers lexicon text-ref rescans during composition so Undo never restores raw embedded newlines', async () => {
    const listeners = new Set<() => void>()
    let lexicon = new Map<'/' | '@', readonly string[]>()
    const lexiconSnapshot = {
      getSnapshot: () => lexicon,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const shell = new SessionInputShell({
      actx: new Context(),
      defaultSink: vi.fn(),
      commandAttachments: {
        serialize: async () => [],
        release: () => {},
        unsupportedNotice: () => '',
      },
      inputTriggers: () => ({
        lexicon: lexiconSnapshot,
        openReference: () => false,
        track: () => {},
      } as never),
    })
    try {
      shell.setDraft('abc')
      shell.refreshLexiconSubscription()
      expect(listeners.size).toBe(1)
      await Promise.resolve()

      shell.editor.update(() => {
        const text = $getRoot().getAllTextNodes()[0]
        if (text === undefined) throw new Error('missing text node')
        $setCompositionKey(text.getKey())
        text.setTextContent('abc /plan\n')
      }, { discrete: true })
      // Lexicon updates during composition must defer rather than merge raw text into undo history.
      lexicon = new Map([['/', ['plan']]])
      for (const listener of listeners) listener()
      for (const listener of listeners) listener()
      await new Promise(resolve => setTimeout(resolve, 0))
      // End composition: line-break transform normalizes and deferred lexicon rescan decorates /plan.
      shell.editor.update(() => {
        $setCompositionKey(null)
        const text = $getRoot().getAllTextNodes()[0]
        text?.markDirty()
      }, { discrete: true })
      await vi.waitFor(() => {
        expect(shell.editor.getEditorState().read(() =>
          $getRoot().getAllTextNodes().some(node => node instanceof TextRefNode && node.getTextContent() === '/plan'))).toBe(true)
      })
      assertNoEmbeddedLineBreaks(shell.editor)
      expect(shell.state.getSnapshot().draft).toBe('abc /plan\n')

      shell.editor.dispatchCommand(UNDO_COMMAND, undefined)
      await vi.waitFor(() => {
        expect(shell.state.getSnapshot().draft).toBe('abc')
      })
      assertNoEmbeddedLineBreaks(shell.editor)
    } finally {
      shell.dispose()
      expect(listeners.size).toBe(0)
    }
  })
})
