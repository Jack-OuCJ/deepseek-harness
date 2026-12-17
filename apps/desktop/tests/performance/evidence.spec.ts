/** Local capture, reuse and offline publication receipts. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { evidenceCommand, recordReadback, recordUpload, verifyEvidence, writeEvidence } from './evidence.ts'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'desktop-evidence-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const clientDir = [join(root, 'shell'), join(root, 'renderer')] as const
  for (const dir of clientDir) {
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'assets/main.js'), dir)
  }
  const file = join(root, 'capture.gif')
  writeFileSync(file, 'abc')
  const manifest = join(root, 'manifest.json')
  const run = { revision: 'before', inputs: 'a'.repeat(64), scenario: 'long/100', clientDir, files: [file], checks: { scroll: true } }
  return { manifest, file, run }
}

it('includes empty generated chunks in the fingerprint without accepting empty attachments', () => {
  const { manifest, run } = fixture()
  const chunk = join(run.clientDir[0], 'empty.js')
  writeFileSync(chunk, '')
  writeEvidence(manifest, run)
  expect(verifyEvidence(manifest, run).attachmentsValid).toBe(true)
  rmSync(chunk)
  expect(() => verifyEvidence(manifest, run)).toThrow(/client/)
})

it('binds private attachments to one capture and distinguishes failed checks', () => {
  const { manifest, run } = fixture()
  writeEvidence(manifest, { ...run, checks: { scroll: false } })
  expect(readFileSync(manifest, 'utf8')).toContain('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  expect(verifyEvidence(manifest, run)).toMatchObject({ attachmentsValid: true, checksValid: false, publicationValid: false })
})

it('reuses only matching attachments across documented assertion-only changes', () => {
  const { manifest, run, file } = fixture()
  writeEvidence(manifest, run)
  expect(verifyEvidence(manifest, run).checksValid).toBe(true)
  const next = { ...run, revision: 'after' }
  const reuse = { ...next, assertionsOnly: true, equivalence: 'diff limited to scroll assertion' }
  expect(() => verifyEvidence(manifest, next)).toThrow(/assertions/)
  expect(() => verifyEvidence(manifest, { ...reuse, equivalence: ' ' })).toThrow(/equivalence/)
  expect(verifyEvidence(manifest, reuse)).toMatchObject({ attachmentsValid: true, checksValid: false })
  expect(() => verifyEvidence(manifest, { ...reuse, scenario: 'short' })).toThrow(/scenario/)
  expect(() => verifyEvidence(manifest, { ...reuse, inputs: 'b'.repeat(64) })).toThrow(/inputs/)
  writeFileSync(join(run.clientDir[1], 'assets/main.js'), 'other')
  expect(() => verifyEvidence(manifest, reuse)).toThrow(/client/)
  writeFileSync(join(run.clientDir[1], 'assets/main.js'), run.clientDir[1])
  writeFileSync(file, 'bad')
  expect(() => verifyEvidence(manifest, reuse)).toThrow(/capture.gif/)
  rmSync(file)
  expect(() => verifyEvidence(manifest, run)).toThrow(/ENOENT/)
})

it('requires independent readback bytes and the recorded URL for each upload', () => {
  const { manifest, run, file } = fixture()
  writeEvidence(manifest, run)
  const url = 'https://example.org/attachment'
  const download = `${file}.download`
  writeFileSync(download, 'abc')
  const verify = () => verifyEvidence(manifest, run)
  const readback = () => recordReadback(manifest, file, url, download)
  expect(readback).toThrow(/upload/)
  recordUpload(manifest, file, url)
  expect(verify().publicationValid).toBe(false)
  expect(() => recordReadback(manifest, file, url, file)).toThrow(/separate/)
  readback()
  expect(verify().publicationValid).toBe(true)
  expect(() => recordReadback(manifest, file, `${url}/other`, download)).toThrow(/URL/)
  expect(verify).toThrow(/readback/)
  readback()
  recordUpload(manifest, file, url)
  expect(verify().publicationValid).toBe(false)
  writeFileSync(download, 'bad')
  expect(readback).toThrow(/digest/)
  expect(verify).toThrow(/readback/)
})

it('reports CLI reuse without carrying old checks to the requested revision', () => {
  const { manifest, run, file } = fixture()
  writeEvidence(manifest, run)
  const args = ['verify', manifest, 'after', run.scenario, ...run.clientDir]
  expect(() => evidenceCommand(args, run.inputs)).toThrow(/assertions/)
  const url = 'https://example.org/file'
  const download = `${file}.copy`
  writeFileSync(download, 'abc')
  evidenceCommand(['upload', manifest, file, url])
  evidenceCommand(['readback', manifest, file, url, download])
  expect(evidenceCommand([...args, '--assertions-only', '--equivalence', 'only scroll assertion changed'], run.inputs))
    .toMatchObject({ targetRevision: 'after', checksValid: false, publicationValid: true })
})

it('rejects unscoped files and credentials and does not overwrite an existing manifest', () => {
  const { manifest, run, file } = fixture()
  const other = fixture()
  expect(() => { writeEvidence(manifest, { ...run, files: [other.file] }) }).toThrow(/outside/)
  expect(() => { writeEvidence(manifest, { ...run, files: [file, file] }) }).toThrow(/Duplicate/)
  expect(() => { writeEvidence(manifest, { ...run, clientDir: [] }) }).toThrow(/directories/)
  writeEvidence(manifest, { ...run, clientDir: run.clientDir[0] })
  expect(() => { writeEvidence(manifest, run) }).toThrow(/EEXIST/)
  expect(() => recordUpload(manifest, file, 'https://example.org/file?token=private')).toThrow(/permanent/)
  expect(() => recordUpload(manifest, manifest, 'https://example.org/file')).toThrow(/Not a recorded/)
  expect(() => evidenceCommand(['other'])).toThrow(/Expected/)
  expect(readFileSync(manifest, 'utf8')).not.toContain('token')
  const empty = `${file}.empty`
  mkdirSync(empty)
  expect(() => verifyEvidence(manifest, { ...run, clientDir: empty })).toThrow(/Empty client/)
  writeFileSync(file, '')
  expect(() => verifyEvidence(manifest, run)).toThrow(/nonempty/)
})
