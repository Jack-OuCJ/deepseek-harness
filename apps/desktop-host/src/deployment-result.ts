/** Follow the Terminal record across shutdown and send the outcome to the original Agent. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Local maintenance outcome. Readers without Desktop preserve the notice verbatim.
     * @persistenceAttribution
     */
    'desktop-deployment': { kind: 'desktop-deployment'; form: 'notice'; summary: string }
  }
}

function read(path: string): Record<string, unknown> {
  const file = lstatSync(path)
  if (file.isFile() && file.size <= 8192 && !(file.mode & 0o077)) {
    const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  }
  throw new HarnessError('Invalid local deployment record', 'DESKTOP_DEPLOYMENT_REFUSED')
}

function verified(data: Record<string, unknown>, operation: string) {
  const { app, type, pid, hostPid, port, version, commit, plugin } = data
  const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
  if (type !== 'ready' || data.operation !== operation || typeof app !== 'string' || !isAbsolute(app) || !app.endsWith('.app')
    || !positive(pid) || !positive(hostPid) || !positive(port) || Number(port) > 65535 || typeof version !== 'string' || !version
    || typeof commit !== 'string' || !/^[a-f0-9]{40}$/u.test(commit)) return false
  if (!operation.startsWith('plugin:')) return !plugin && (operation === 'restart' || operation === `app:${commit}`)
  const [, name, sha] = operation.split(':')
  const directory = join(homedir(), '.dsh/releases', `${name}-${sha}`)
  if (!plugin || typeof plugin !== 'object' || !('name' in plugin) || plugin.name !== name || !('directory' in plugin)
    || plugin.directory !== directory || !('version' in plugin) || typeof plugin.version !== 'string' || !plugin.version) return false
  const pkg: unknown = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  return !!pkg && typeof pkg === 'object' && 'name' in pkg && pkg.name === name && 'version' in pkg && pkg.version === plugin.version
}

/**
 * @param ctx - Running Local Dev Host.
 * @param parent - Terminal records shared with the next Local Dev Host.
 * @returns A new private run directory bound to the requesting Session.
 */
export function deploymentRecords(ctx: Context, parent: string) {
  function follow(record: string) {
    const pending = join(record, 'pending.json')
    const dir = lstatSync(record)
    if (!dir.isDirectory() || dir.mode & 0o077 || dir.uid !== process.getuid?.() || !existsSync(pending)) return
    const { session, operation, at } = read(pending)
    if (typeof session !== 'string' || !session || typeof operation !== 'string' || typeof at !== 'number'
      || !/^(?:restart|(?:app|plugin:[a-z0-9][a-z0-9-]{0,63}):[a-f0-9]{40})$/u.test(operation)) return
    const done = join(record, 'done')
    const report = async (waiting: boolean) => {
      const result = join(record, 'success.json')
      let ok = false
      try {
        ok = !waiting && existsSync(done) && readFileSync(done, 'utf8').trim() === '0' && existsSync(result) && verified(read(result), operation)
      } catch (error) { console.error('Cannot verify deployment result', record, error) }
      const resolved = await ctx.sessionController.resolveAgent(session as SessionId)
      if ('error' in resolved) throw resolved.error
      const log = resolved.agent.session
      const id = basename(record)
      const messageId = (waiting ? `${id}-waiting` : id) as MessageId
      if (!(await log.readEvents()).some(e => e.type === 'agent/inbox/spliced' && e.data.inserted.some(m => m.id === messageId))) {
        let target = '重启'
        if (operation.startsWith('app:')) target = '主程序部署'
        if (operation.startsWith('plugin:')) target = `插件 ${operation.split(':')[1]} 部署`
        let summary = `${target}未完成或无法核验。请检查 ${id}/deployment.log，勿直接重试。`
        if (waiting) summary = `${target}尚未核验，请勿重试。`
        if (ok) summary = `${target}已完成并核验。`
        resolved.agent.followup({ id: messageId, role: 'user', source: { kind: 'desktop-deployment', form: 'notice', summary },
          content: [{ type: 'text', text: `本地维护结果：${summary} 请只向用户转达此次结果，不调用工具，不重试。` }] })
      }
      if (!await ctx.sessions.flush(log)) throw new HarnessError('Deployment result not saved', 'DESKTOP_DEPLOYMENT_REPORT_UNSAVED')
      if (!waiting) unlinkSync(pending)
    }
    let sending = Promise.resolve()
    let closed = false
    const check = (expired = false) => {
      if (closed || (!expired && !existsSync(done))) return
      const waiting = expired && !existsSync(done) && existsSync(join(record, 'started'))
      if (!waiting) { closed = true; watcher.close() }
      clearTimeout(timeout)
      sending = sending.then(() => report(waiting)).catch((error: unknown) => { console.error('Cannot deliver deployment result', record, error) })
    }
    const watcher = watch(record, () => { check() })
    watcher.on('error', (error) => { console.error('Cannot watch deployment result', record, error) })
    const timeout = setTimeout(() => { check(true) }, Math.max(1, Math.min(at - Date.now(), 0) + 15 * 60_000))
    ctx.effect(() => async () => { closed = true; watcher.close(); clearTimeout(timeout); await sending })
    check()
  }
  try {
    for (const name of existsSync(parent) ? readdirSync(parent) : []) {
      if (!/^deployment-[a-zA-Z0-9]{6}$/u.test(name)) continue
      try { follow(join(parent, name)) } catch (error) { console.error('Cannot recover deployment result', name, error) }
    }
  } catch (error) { console.error('Cannot list Local Dev deployment records', error) }
  return (session: SessionId, operation: string) => {
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    const record = mkdtempSync(join(parent, 'deployment-'))
    writeFileSync(join(record, 'pending.json'), JSON.stringify({ session, operation, at: Date.now() }), { mode: 0o600, flag: 'wx' })
    follow(record)
    return record
  }
}
