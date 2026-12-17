/** Private Desktop evidence and offline publication receipts. */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'

const text = z.string().regex(/\S/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const attachmentUrl = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value)
  return !url.username && !url.password && !url.search && !url.hash
}, 'Use a permanent HTTPS attachment URL without credentials, query or fragment')
const uploadSchema = z.strictObject({
  url: attachmentUrl,
  readback: z.union([z.literal('pending'), z.literal('failed'), z.strictObject({ url: attachmentUrl, sha256: digest })]),
})
const manifestSchema = z.strictObject({
  revision: text,
  inputs: digest,
  scenario: text,
  clientSha256: digest,
  checks: z.record(text, z.boolean()),
  attachments: z.array(z.strictObject({ path: text, sha256: digest, upload: uploadSchema.optional() })).min(1)
    .refine(files => new Set(files.map(file => file.path)).size === files.length, 'Duplicate attachment'),
})

type Run = { revision: string; inputs: string; scenario: string; clientDir: string | readonly string[] }

function sha256(file: string) {
  const stat = lstatSync(file)
  if (!stat.isFile() || !stat.size) throw new Error(`Expected a nonempty regular file: ${file}`)
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * @param clientDir - Ordered build directories, including generated empty chunks.
 * @returns A digest of the relative names and bytes, independent of checkout paths.
 */
export function clientFingerprint(clientDir: Run['clientDir']) {
  const roots = typeof clientDir === 'string' ? [clientDir] : clientDir
  if (!roots.length) throw new Error('Specify the built client directories')
  const hash = createHash('sha256')
  for (const [index, root] of roots.entries()) {
    const paths = readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()
    let count = 0
    for (const path of paths) {
      const file = join(root, path)
      const stat = lstatSync(file)
      if (stat.isDirectory()) continue
      if (!stat.isFile()) throw new Error(`Invalid client build entry: ${path}`)
      hash.update(JSON.stringify([index, path.split(sep).join('/'), stat.size]))
      hash.update(readFileSync(file))
      if (stat.size) count++
    }
    if (!count) throw new Error(`Empty client build: ${root}`)
  }
  return hash.digest('hex')
}

function localPath(manifest: string, file: string) {
  const path = relative(realpathSync(dirname(manifest)), realpathSync(file))
  if (isAbsolute(path) || path.split(sep)[0] === '..') throw new Error(`Attachment outside capture directory: ${file}`)
  return path
}

/**
 * Create a private manifest without replacing earlier captures.
 * @param manifest - New path in the capture directory.
 * @param run - Measured revision, scenario, ordered builds, check results and attachment paths.
 */
export function writeEvidence(manifest: string, run: Run & { checks: Record<string, boolean>; files: readonly string[] }) {
  const data = manifestSchema.parse({
    revision: run.revision,
    inputs: run.inputs,
    scenario: run.scenario,
    clientSha256: clientFingerprint(run.clientDir),
    checks: run.checks,
    attachments: run.files.map(file => ({ path: localPath(manifest, file), sha256: sha256(file) })),
  })
  writeFileSync(manifest, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
}

function load(manifest: string) {
  const data = manifestSchema.parse(JSON.parse(readFileSync(manifest, 'utf8')))
  for (const { path, sha256: expected } of data.attachments) {
    const file = join(dirname(manifest), path)
    if (localPath(manifest, file) !== path || sha256(file) !== expected) {
      throw new Error(`Attachment changed: ${path}`)
    }
  }
  return data
}

/**
 * Reject a changed build, scenario or attachment. Checks apply only to the captured revision.
 * @param manifest - Private manifest beside the captured files.
 * @param target - A different revision requires both an assertions-only declaration and evidence of equivalence.
 * @returns Independent attachment, check and publication results.
 */
export function verifyEvidence(manifest: string, target: Run & { assertionsOnly?: boolean; equivalence?: string }) {
  const data = load(manifest)
  text.parse(target.revision)
  if (data.revision !== target.revision && (target.assertionsOnly !== true || !target.equivalence?.trim())) {
    throw new Error('Cross-revision reuse requires --assertions-only and --equivalence REASON')
  }
  if (data.inputs !== target.inputs) throw new Error('Non-spec inputs changed; record a new capture')
  if (data.scenario !== target.scenario) throw new Error('Capture scenario differs')
  if (data.clientSha256 !== clientFingerprint(target.clientDir)) throw new Error('Built client differs')
  let publicationValid = true
  for (const { upload, path, sha256 } of data.attachments) {
    if (!upload || upload.readback === 'pending') publicationValid = false
    else if (upload.readback === 'failed' || upload.readback.url !== upload.url || upload.readback.sha256 !== sha256) {
      throw new Error(`Invalid readback for ${path}; repeat the download and verification`)
    }
  }
  const checks = Object.values(data.checks)
  return {
    ...data,
    targetRevision: target.revision,
    equivalence: target.equivalence,
    attachmentsValid: true,
    checksValid: data.revision === target.revision && checks.length > 0 && checks.every(Boolean),
    publicationValid,
  }
}

function receipt(manifest: string, file: string) {
  const data = load(manifest)
  const path = localPath(manifest, file)
  const item = data.attachments.find(entry => entry.path === path)
  if (!item) throw new Error(`Not a recorded attachment: ${file}`)
  const save = (upload: z.infer<typeof uploadSchema>) => {
    item.upload = upload
    const temp = `${manifest}.${randomUUID()}.tmp`
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    renameSync(temp, manifest)
    return upload
  }
  return { item, save }
}

/**
 * Record an external upload locally, invalidating any earlier readback.
 * @param manifest - Single-writer capture manifest.
 * @param file - Original attachment.
 * @param url - Permanent HTTPS URL from the upload.
 * @returns Pending receipt.
 */
export function recordUpload(manifest: string, file: string, url: string) {
  return receipt(manifest, file).save({ url: attachmentUrl.parse(url), readback: 'pending' })
}

/**
 * Record a separate download. A failed attempt invalidates an earlier successful receipt.
 * @param manifest - Single-writer capture manifest.
 * @param file - Original attachment.
 * @param url - URL used to download the attachment.
 * @param downloadedFile - Local copy retrieved independently by the operator.
 * @returns Verified URL and digest. No network requests are made.
 */
export function recordReadback(manifest: string, file: string, url: string, downloadedFile: string) {
  const { item, save } = receipt(manifest, file)
  const upload = item.upload
  if (!upload) throw new Error(`Record the upload first: ${file}`)
  save({ url: upload.url, readback: 'failed' })
  if (url !== upload.url) throw new Error('Download URL differs from upload URL')
  const original = lstatSync(realpathSync(file))
  const copy = lstatSync(downloadedFile)
  if (original.dev === copy.dev && original.ino === copy.ino) throw new Error('Supply a separate download')
  const hash = sha256(downloadedFile)
  if (hash !== item.sha256) throw new Error(`Download digest differs from ${item.path}`)
  return save({ url, readback: { url, sha256: hash } })
}

function execute(args: string[], inputs?: string) {
  const [action, manifest, first, second, ...rest] = args
  if (manifest && first && second) {
    if (action === 'upload' && !rest.length) return recordUpload(manifest, first, second)
    if (action === 'readback' && rest.length === 1 && rest[0]) return recordReadback(manifest, first, second, rest[0])
    if (action === 'verify' && inputs) {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { 'assertions-only': { type: 'boolean' }, equivalence: { type: 'string' } },
      })
      return verifyEvidence(manifest, {
        revision: first, inputs,
        scenario: second,
        clientDir: positionals,
        assertionsOnly: values['assertions-only'] === true,
        ...values.equivalence === undefined ? {} : { equivalence: values.equivalence },
      })
    }
  }
  throw new Error('Expected verify MANIFEST REVISION SCENARIO CLIENT_DIR... [--assertions-only --equivalence REASON], upload MANIFEST FILE URL or readback MANIFEST FILE URL DOWNLOAD')
}

/**
 * @param args - Offline evidence subcommand and arguments, with paths relative to the working directory.
 * @param inputs - Current non-spec input digest for verification.
 * @returns The receipt or verification report printed as JSON on success.
 */
export function evidenceCommand(args: string[], inputs?: string) {
  const result = execute(args, inputs)
  console.log(JSON.stringify(result))
  return result
}
