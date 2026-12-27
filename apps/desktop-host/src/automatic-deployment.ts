/** Check the active module, not the version on disk alone. */
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'

const ACTIVE: FiberState.ACTIVE = 2

/**
 * @param ctx - Booted Desktop profile, with Node internals exposed by Main.
 * @param check - Exact package, version and unique release directory requested by the assistant.
 * @returns True only for enabled backend entries actually running from that release's ESM cache.
 */
export function loadedPlugin(ctx: Context, check: object): boolean {
  if (!('name' in check) || typeof check.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(check.name)
    || !('version' in check) || typeof check.version !== 'string' || !check.version
    || !('directory' in check) || typeof check.directory !== 'string' || !check.directory.startsWith('/')) return false
  const { directory, name, version } = check
  const loader = ctx.get('loader')
  const packages = ctx.get('pluginPackages')
  const cache = loader?.internal?.loadCache
  if (!loader || !packages || !cache || realpathSync(directory) !== directory) return false
  const prefix = pathToFileURL(directory).href + '/'
  const namespaces = new Set<unknown>()
  for (const url of cache.keys()) {
    if (!url.startsWith(prefix)) continue
    const module = cache.get(url)?.module
    if (module) namespaces.add(module.getNamespace())
  }
  let active = false
  for (const entry of loader.entries()) {
    if (entry.options.group || entry.disabled) continue
    const specifier = entry.options.name
    // Relative patch entries retain the profile's symlink URL, while Node caches the real file.
    const file = specifier.startsWith('file:') && (specifier.startsWith(prefix)
      || (existsSync(fileURLToPath(specifier)) && realpathSync(fileURLToPath(specifier)).startsWith(directory + '/')))
    if (!file && specifier !== name && !specifier.startsWith(name + '/')) continue
    const base = entry.parent.tree.ctx.baseUrl
    if (!base || entry.fiber?.state !== ACTIVE || !entry.moduleNamespace || !namespaces.has(entry.moduleNamespace)) return false
    const pkg = packages.packageOf(name, base)
    if (pkg?.name !== name || pkg.version !== version || realpathSync(pkg.dir) !== directory) return false
    active = true
  }
  return active
}
