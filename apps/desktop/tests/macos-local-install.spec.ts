import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { installMacOSLocalApp } from '../scripts/macos-local-install.ts'
import { installStagedMacOSBuild, stageMacOSLocalBuild, withStagedMacOSBuild } from '../scripts/macos-local-build.ts'

function writeApp(path: string, version: string, identifier = 'com.deepseek.harness'): string {
  const contents = join(path, 'Contents')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${identifier}</string>
<key>CFBundleExecutable</key><string>DeepSeek Harness</string></dict></plist>`)
  writeFileSync(join(contents, 'MacOS', 'DeepSeek Harness'), version, { mode: 0o755 })
  writeFileSync(join(contents, version), version)
  return path
}

function setup(cleanup: (fn: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-local-install-test-'))
  cleanup(() => { rmSync(root, { recursive: true, force: true }) })
  const applications = join(root, 'Applications')
  return { root, applications, installed: join(applications, 'olumi.app'), legacy: join(applications, 'DeepSeek Harness Local Dev.app') }
}

it.skipIf(process.platform !== 'darwin')('copies and replaces the entire app at the same path', async ({ onTestFinished }) => {
  const { root, applications, installed } = setup(onTestFinished)
  const first = writeApp(join(root, 'First.app'), 'old')
  expect(await installMacOSLocalApp(first, applications)).toBe(installed)
  expect(readFileSync(join(installed, 'Contents', 'old'), 'utf8')).toBe('old')

  const second = writeApp(join(root, 'Second.app'), 'new')
  symlinkSync('new', join(second, 'Contents', 'current'))
  expect(await installMacOSLocalApp(second, applications)).toBe(installed)
  expect(readdirSync(join(installed, 'Contents')).sort()).toEqual(['Info.plist', 'MacOS', 'current', 'new'])
  expect(readFileSync(join(installed, 'Contents', 'current'), 'utf8')).toBe('new')
  expect(readFileSync(join(second, 'Contents', 'new'), 'utf8')).toBe('new')
  expect(readdirSync(applications)).toEqual(['olumi.app'])
})

it.skipIf(process.platform !== 'darwin')('migrates the previous local app to one new install path', async ({ onTestFinished }) => {
  const { root, applications, installed, legacy } = setup(onTestFinished)
  writeApp(legacy, 'old')
  const source = writeApp(join(root, 'Source.app'), 'new')
  await expect(installMacOSLocalApp(source, applications)).resolves.toBe(installed)
  expect(readdirSync(applications)).toEqual(['olumi.app'])
  expect(readFileSync(join(installed, 'Contents', 'new'), 'utf8')).toBe('new')
})

it.skipIf(process.platform !== 'darwin').for(['conflict', 'wrong ID', 'symlink'])(
  'leaves both local paths untouched on a legacy %s', async (failure, { onTestFinished }) => {
    const { root, applications, installed, legacy } = setup(onTestFinished)
    const source = writeApp(join(root, 'Source.app'), 'new')
    mkdirSync(applications)
    if (failure === 'symlink') symlinkSync(writeApp(join(root, 'Other.app'), 'old'), legacy)
    else writeApp(legacy, 'old', failure === 'wrong ID' ? 'com.example.other' : 'com.deepseek.harness')
    if (failure === 'conflict') writeApp(installed, 'existing')
    await expect(installMacOSLocalApp(source, applications)).rejects.toThrow(/both|Not a local|Not an application/iu)
    expect(readFileSync(join(legacy, 'Contents', 'old'), 'utf8')).toBe('old')
    if (failure === 'conflict') expect(readFileSync(join(installed, 'Contents', 'existing'), 'utf8')).toBe('existing')
    else expect(readdirSync(applications)).toEqual(['DeepSeek Harness Local Dev.app'])
  },
)

it.skipIf(process.platform !== 'darwin').for(['missing', 'wrong bundle ID'])(
  'preserves the previous app when the staged input is %s', async (failure, { onTestFinished }) => {
    const { root, applications, installed } = setup(onTestFinished)
    writeApp(installed, 'old')
    const source = join(root, 'Failed.app')
    if (failure === 'wrong bundle ID') writeApp(source, 'new', 'com.example.temporary')
    await expect(installMacOSLocalApp(source, applications)).rejects.toThrow('the destination was not replaced')
    expect(readdirSync(join(installed, 'Contents')).sort()).toEqual(['Info.plist', 'MacOS', 'old'])
    expect(readdirSync(applications)).toEqual(['olumi.app'])
  },
)

it.skipIf(process.platform !== 'darwin')('refuses to replace a symlink at the install path', async ({ onTestFinished }) => {
  const { root, applications, installed } = setup(onTestFinished)
  const source = writeApp(join(root, 'Source.app'), 'new')
  const other = writeApp(join(root, 'Other.app'), 'old')
  mkdirSync(applications)
  symlinkSync(other, installed)
  await expect(installMacOSLocalApp(source, applications)).rejects.toThrow('the destination was not replaced')
  expect(readFileSync(join(installed, 'Contents', 'old'), 'utf8')).toBe('old')
})

it.skipIf(process.platform !== 'darwin').for(['linked plist', 'wrong executable'])(
  'preserves a same-ID app with a %s', async (failure, { onTestFinished }) => {
    const { root, applications, installed } = setup(onTestFinished)
    const source = writeApp(join(root, 'Source.app'), 'new')
    writeApp(installed, 'old')
    const plist = join(installed, 'Contents', 'Info.plist')
    if (failure === 'linked plist') {
      const other = join(root, 'Info.plist')
      renameSync(plist, other)
      symlinkSync(other, plist)
    } else {
      writeFileSync(plist, readFileSync(plist, 'utf8').replace('DeepSeek Harness', 'Other'))
    }
    await expect(installMacOSLocalApp(source, applications)).rejects.toThrow(/Info.plist|executable/u)
    expect(readFileSync(join(installed, 'Contents', 'old'), 'utf8')).toBe('old')
  },
)

it.skipIf(process.platform !== 'darwin')('stages without touching the installed app, then installs the verified copy', async ({ onTestFinished }) => {
  const { root, applications, installed } = setup(onTestFinished)
  const target = join(root, 'target')
  const output = writeApp(join(root, 'First.app'), 'new')
  writeApp(installed, 'old')
  await expect(stageMacOSLocalBuild(target, async () => output)).resolves.toBe(join(target, 'local-install', 'olumi.app'))
  expect(readFileSync(join(installed, 'Contents', 'old'), 'utf8')).toBe('old')
  writeFileSync(join(output, 'Contents', 'new'), 'changed')
  await expect(installStagedMacOSBuild(target, applications)).resolves.toBe(installed)
  expect(readFileSync(join(installed, 'Contents', 'new'), 'utf8')).toBe('new')
  expect(readdirSync(join(installed, 'Contents')).sort()).toEqual(['Info.plist', 'MacOS', 'new'])
})

it.skipIf(process.platform !== 'darwin')('does not install an earlier pending app after a failed build', async ({ onTestFinished }) => {
  const { root, applications, installed } = setup(onTestFinished)
  const target = join(root, 'target')
  const output = writeApp(join(root, 'First.app'), 'previous')
  writeApp(installed, 'old')
  await stageMacOSLocalBuild(target, async () => output)
  await expect(stageMacOSLocalBuild(target, async () => undefined)).resolves.toBeUndefined()
  await expect(installStagedMacOSBuild(target, applications)).rejects.toThrow('No verified local app is ready')
  expect(readFileSync(join(installed, 'Contents', 'old'), 'utf8')).toBe('old')
})

it.skipIf(process.platform !== 'darwin')('allows a retry of the same verified app after a failed install', async ({ onTestFinished }) => {
  const { root, applications, installed } = setup(onTestFinished)
  const target = join(root, 'target')
  const output = writeApp(join(root, 'First.app'), 'new')
  writeApp(installed, 'old', 'com.example.other')
  await stageMacOSLocalBuild(target, async () => output)
  await expect(installStagedMacOSBuild(target, applications)).rejects.toThrow('the destination was not replaced')
  expect(readFileSync(join(installed, 'Contents', 'old'), 'utf8')).toBe('old')
  writeApp(installed, 'old')
  await expect(installStagedMacOSBuild(target, applications)).resolves.toBe(installed)
  expect(readFileSync(join(installed, 'Contents', 'new'), 'utf8')).toBe('new')
})

it.skipIf(process.platform !== 'darwin')('holds the staged build across consent and releases it on cancellation', async ({ onTestFinished }) => {
  const { root, applications } = setup(onTestFinished)
  const target = join(root, 'target')
  const output = writeApp(join(root, 'First.app'), 'new')
  const staged = await stageMacOSLocalBuild(target, async () => output)
  await expect(withStagedMacOSBuild(target, async (path) => {
    expect(path).toBe(staged)
    await expect(installStagedMacOSBuild(target, applications)).rejects.toThrow('Cannot lock')
    throw new Error('cancelled')
  })).rejects.toThrow('cancelled')
  await expect(withStagedMacOSBuild(target, async path => path)).resolves.toBe(staged)
})

it.skipIf(process.platform !== 'darwin')('refuses to install from another process while packaging owns the pending build', async ({ onTestFinished }) => {
  const { root, applications, installed } = setup(onTestFinished)
  const target = join(root, 'target')
  const output = writeApp(join(root, 'First.app'), 'new')
  writeApp(installed, 'old')
  await stageMacOSLocalBuild(target, async () => {
    const script = `const { installStagedMacOSBuild } = await import(process.argv[1]);
try { await installStagedMacOSBuild(process.argv[2], process.argv[3]); }
catch (error) { console.error(error.message); process.exitCode = 1; }`
    const moduleUrl = new URL('../scripts/macos-local-build.ts', import.meta.url)
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, moduleUrl.href, target, applications], { encoding: 'utf8' })
    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('do not overlap local builds and installs')
    return output
  })
  expect(readFileSync(join(installed, 'Contents', 'old'), 'utf8')).toBe('old')
})
