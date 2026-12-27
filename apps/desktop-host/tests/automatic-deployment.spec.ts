/** Boot the candidate through the real Loader, not a package listing. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { boot, loadOverlayPatches, PluginPackages } from '@deepseek-ai/dsh-app-boot'
import { expect, it, onTestFinished } from 'vitest'
import * as deployment from '../src/automatic-deployment.ts'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-auto-')))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  return root
}

it.skipIf(process.platform === 'win32').for(['file', 'bare', 'linked', 'subpath'])('matches only the active plugin namespace via a %s entry', async (kind) => {
  const root = fixture()
  const directory = join(root, 'candidate')
  const manifest = { name: 'test-addon', version: '1.0.0', type: 'module', exports: kind === 'subpath' ? { './host': './index.js' } : './index.js' }
  for (const path of [directory, join(root, 'previous')]) {
    mkdirSync(path)
    writeFileSync(join(path, 'package.json'), JSON.stringify(manifest))
    writeFileSync(join(path, 'index.js'), 'export function apply(ctx) { ctx.provide("testActivated", true) }')
  }
  mkdirSync(join(root, 'node_modules'))
  symlinkSync(directory, join(root, 'node_modules', manifest.name), 'junction')
  const config = join(root, 'cordis.yml')
  const linked = join(root, 'node_modules', manifest.name)
  let specifier = manifest.name
  if (kind === 'subpath') specifier += '/host'
  if (kind === 'file' || kind === 'linked') {
    specifier = pathToFileURL(join(kind === 'linked' ? linked : directory, 'index.js')).href
  }
  const patch = join(linked, 'cordis.patch.yml')
  writeFileSync(config, '[]\n')
  writeFileSync(patch, `- insert:\n    - name: ${kind === 'linked' ? './index.js' : specifier}\n`)
  const ctx = await boot('dsh', config, loadOverlayPatches('dsh', patch), async (context) => { await context.plugin(PluginPackages) })
  onTestFinished(() => ctx.fiber.dispose())
  const check = { type: 'verify-plugin', name: manifest.name, directory, version: manifest.version }
  expect(deployment.loadedPlugin(ctx, check)).toBe(true)
  expect(deployment.loadedPlugin(ctx, { ...check, directory: join(root, 'previous') })).toBe(false)
  expect(deployment.loadedPlugin(ctx, { ...check, version: '2.0.0' })).toBe(false)
  const entry = [...ctx.loader.entries()].find(row => row.options.name === specifier)!
  await entry.update({ disabled: true })
  expect(deployment.loadedPlugin(ctx, check)).toBe(false)
})
