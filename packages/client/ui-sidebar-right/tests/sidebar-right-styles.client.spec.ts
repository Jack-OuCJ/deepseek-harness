/** Right sidebar visibility and reveal-flash style contracts. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/shell/SidebarRight.module.css', import.meta.url)), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
const host = String.raw`:global\(\[data-dockkit-host='dock'\]\)`

describe('SidebarRight.module.css', () => {
  it('moves only hidden docked items offscreen without a transition', () => {
    const distance = String.raw`--dsh-sidebar-width:\s*var\(--dsh-sidebar-right-panel-width\);`
    expect(css).toMatch(/@property --dsh-sidebar-right-panel-width\s*\{\s*syntax: '<length>';\s*inherits: false;\s*initial-value: 0px;/)
    expect(css).toMatch(/\.panel\s*\{[^{}]*\bwidth: var\(--dsh-sidebar-right-panel-width\);/)
    expect(css).toMatch(new RegExp(String.raw`\.panel:not\(\[data-sidebar-right-open\]\)\s*\{\s*${distance}\s*}`))
    expect(css).toMatch(new RegExp(String.raw`\.panel:not\(\[data-sidebar-right-open\]\) ${host},[^{}]*\{`
      + String.raw`\s*transform: translateX\(var\(--dsh-sidebar-width\)\);\s*visibility: hidden;\s*}`))
    expect(css.match(/--dsh-sidebar-width:\s*var\(/g)).toHaveLength(1)
    expect(css).toMatch(new RegExp(String.raw`\.panel \[data-dockkit-content\],\s*`
      + String.raw`\.panel \[data-dockkit-empty\] > \[data-dockkit-pane\]\s*\{\s*--dsh-sidebar-width: initial;`))
  })

  it('shows newly mounted docked items in place without a starting offset', () => {
    expect(css).not.toContain('@starting-style')
    expect(css).not.toContain('[data-sidebar-right-opening]')
  })

  it('never slides docked items regardless of motion preference', () => {
    expect(css).not.toMatch(new RegExp(String.raw`${host}[^{}]*\{[^{}]*transition(?:-property)?:`))
  })

  it('draws the reveal glow inside a docked pane above sticky code banners, and outside a floating panel over its own shadow', () => {
    const pane = String.raw`\.panel :global\(\[data-dockkit-pane\]\[data-sidebar-right-flash\]\)`
    const float = String.raw`\.panel :global\(\[data-dockkit-float\]\[data-sidebar-right-flash\]\)`
    const layer = new RegExp(String.raw`${pane}::after\s*\{([^{}]*)}`).exec(css)?.[1] ?? ''
    expect(layer).toMatch(/content: '';\s*position: absolute;\s*inset: 0;\s*z-index: 7;\s*pointer-events: none;/)
    expect(layer).toMatch(/--sidebar-right-flash-from:\s*inset /)
    expect(css).toMatch(new RegExp(String.raw`${pane}\s*\{\s*position: relative;\s*}`))
    const panel = new RegExp(String.raw`${float}\s*\{(\s*--sidebar-right-flash-from[^{}]*)}`).exec(css)?.[1] ?? ''
    expect(panel).toMatch(/--sidebar-right-flash-from:\s*var\(--dsw-elevation-prominent\),/)
    expect(panel).toMatch(/--sidebar-right-flash-to:\s*var\(--dsw-elevation-prominent\),/)
  })
})
