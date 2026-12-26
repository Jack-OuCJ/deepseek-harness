/** Synthetic Local Dev app with a real ASAR and no runnable Desktop binary. */
import { mkdirSync, mkdtempSync, writeFileSync, type WriteStream } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'

const require = createRequire(import.meta.url)
const builder = createRequire(require.resolve('app-builder-lib/package.json'))
const { createPackageWithOptions } = builder('@electron/asar') as {
  createPackageWithOptions: (source: string, destination: string, options: object) => Promise<WriteStream>
}

export const executable = (app: string) => join(app, 'Contents', 'MacOS', 'DeepSeek Harness')

export async function writeApp(app: string, commit: string, metadata: object = {}) {
  const contents = join(app, 'Contents')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  mkdirSync(join(contents, 'Resources'), { recursive: true })
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.deepseek.harness</string>
<key>CFBundleExecutable</key><string>DeepSeek Harness</string></dict></plist>`)
  writeFileSync(executable(app), commit, { mode: 0o755 })
  const input = mkdtempSync(join(app, '..', 'manifest-'))
  writeFileSync(join(input, 'package.json'), JSON.stringify({
    version: '1.2.3', dshBuildCommit: commit, dshBuildDirty: false, dshLocalDeployment: true, ...metadata,
  }))
  await finished(await createPackageWithOptions(input, join(contents, 'Resources', 'app.asar'), {}))
}
