/** A reflow can change scrollTop without moving the reader away from the bottom. */
import { expect, it } from 'vitest'
import { geometry } from './measure.ts'

const closed = { sidebar: 0, content: 280, overflow: 0, scroll: { top: 1200, bottom: 0 } }
const opened = { sidebar: 260, content: 280, overflow: 4, scroll: { top: 1300, bottom: 3 } }

it('reports the largest clipping edge and distinguishes reflow from bottom drift', () => {
  expect(geometry(closed, opened)).toEqual({ direction: 'open', clipPx: 20, scrollDeltaPx: 100, bottomDeltaPx: 3 })
  expect(geometry(opened, closed)).toEqual({ direction: 'close', clipPx: 0, scrollDeltaPx: -100, bottomDeltaPx: -3 })
  expect(geometry({ ...closed, scroll: null }, { ...opened, scroll: null })).toMatchObject({
    scrollDeltaPx: null, bottomDeltaPx: null,
  })
  expect(() => geometry(closed, closed)).toThrow(/sidebar/i)
})
