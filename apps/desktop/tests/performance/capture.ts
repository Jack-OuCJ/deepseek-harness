/** Record the actual macOS window separately from the timed clicks. */
import { join } from 'node:path'
import type { Page } from 'playwright'
import sharp from 'sharp'
import { sidebar } from './desktop.ts'

/**
 * Capture resting states, not an interpolation or a recording of frame timing.
 * @param page - Fixture page with the left sidebar closed.
 * @param directory - New private evidence directory.
 */
export async function capture(page: Page, directory: string): Promise<void> {
  const { open: opener, close: toggle } = sidebar(page)
  const shot = (name: string) => page.screenshot({ path: join(directory, name), scale: 'css' })
  await opener.waitFor()
  const closed = await shot('closed.png')
  await opener.click()
  await toggle.waitFor()
  const open = await shot('open.png')
  await toggle.click()
  await opener.waitFor()
  await sharp([closed, open], { join: { animated: true } }).gif({ loop: 0, delay: 900 }).toFile(join(directory, 'states.gif'))
}
