import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, LlmError, type StreamChunk } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { describe, expect, it, vi } from 'vitest'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'
import { resolveSubagentRoleModel, SubagentRolesSchema, type SubagentRole } from '../src/role-selection.ts'

const role: SubagentRole = {
  id: 'reviewer',
  description: 'Review an implementation for defects.',
  instructions: 'Report findings with evidence; do not edit.',
  enabled: true,
  permission: 'read-only',
}
const boundRole = {
  ...role,
  model: { provider: 'catalog', model: 'review-model', reasoningEffort: 'low' },
}

class RoleModelAdapter extends LlmAdapter {
  override listModels(provider: string) {
    return Promise.resolve([{ provider, id: 'review-model', name: 'Review model' }])
  }

  override stream(): AsyncIterable<StreamChunk> {
    throw new Error('role preflight must not dispatch a model request')
  }
}

async function useLlm(check: (llm: LlmRuntime, adapter: RoleModelAdapter) => Promise<void>): Promise<void> {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    const adapter = new RoleModelAdapter()
    ctx.llm.registerAdapter(['catalog'], adapter)
    await check(ctx.llm, adapter)
  } finally {
    await ctx.fiber.dispose()
  }
}

describe('role settings', () => {
  it('supports programmatic settings without a role list', async () => {
    const ctx = new Context()
    try {
      const { enabled, allowedModels, defaultModel } = SubagentModelSelectionConfig.Config({})
      const settings = new SubagentModelSelectionConfig(ctx, { enabled, allowedModels, defaultModel })
      expect(settings.roles()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves role bindings across live edits to the independent whitelist and default', async () => {
    const ctx = new Context()
    try {
      const settings = await liveConfig(ctx, SubagentModelSelectionConfig)
      expect(ctx.subagentModelSelection.roles()).toEqual([])
      await settings.update({ roles: [boundRole, { ...role, id: 'coder', enabled: false, permission: 'inherit' }] })
      expect(ctx.subagentModelSelection.roles()).toEqual([
        boundRole, { ...role, id: 'coder', enabled: false, permission: 'inherit' },
      ])
      const snapshot = ctx.subagentModelSelection.roles()
      expect(snapshot[0]?.model).not.toBe(ctx.subagentModelSelection.roles()[0]?.model)
      snapshot.pop()
      await settings.update({ enabled: true, allowedModels: [{ provider: 'other', model: 'allowed' }], defaultModel: boundRole.model })
      expect(ctx.subagentModelSelection.roles()).toHaveLength(2)
      expect(ctx.subagentModelSelection.roles()[0]).toEqual(boundRole)
      await settings.update({ roles: [] })
      expect(ctx.subagentModelSelection.roles()).toEqual([])
      expect(ctx.subagentModelSelection.allowedRoutes()).toEqual([{ provider: 'other', model: 'allowed' }])
      expect(ctx.subagentModelSelection.defaultRoute()).toEqual({ provider: 'catalog', model: 'review-model' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not resolve an ambiguous role loaded directly from settings, even with a disabled duplicate', async () => {
    const ctx = new Context()
    try {
      const settings = await liveConfig(ctx, SubagentModelSelectionConfig, { roles: [role] })
      await settings.update({ roles: [role, { ...role, enabled: false }] })
      expect(() => ctx.subagentModelSelection.roles()).toThrow('subagent roles repeat id "reviewer"')
      await settings.update({ roles: [role] })
      expect(ctx.subagentModelSelection.roles()).toEqual([role])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([
    ['empty id', { ...role, id: '' }],
    ['invalid id', { ...role, id: 'invalid/id' }],
    ['oversized id', { ...role, id: 'x'.repeat(33) }],
    ['blank description', { ...role, description: ' \n ' }],
    ['oversized description', { ...role, description: 'x'.repeat(513) }],
    ['blank instructions', { ...role, instructions: '\t ' }],
    ['oversized instructions', { ...role, instructions: 'x'.repeat(16001) }],
    ['missing enabled flag', { ...role, enabled: undefined }],
    ['invalid permission', { ...role, permission: 'write' }],
    ['incomplete binding', { ...role, model: { provider: 'catalog' } }],
    ['blank effort', { ...boundRole, model: { ...boundRole.model, reasoningEffort: ' ' } }],
  ])('rejects %s at the settings parser', (_label, invalid) => {
    expect(() => z.resolve({ roles: [invalid] }, SubagentModelSelectionConfig.Config, {})).toThrow()
  })

  it('validates roles after serialization through the settings wire', () => {
    const roundTrip = (value: z) => new z(JSON.parse(JSON.stringify(value.toJSON())) as ReturnType<z['toJSON']>)
    const schema = roundTrip(roundTrip(SubagentRolesSchema))
    expect(z.resolve([], schema, {})[0]).toEqual([])
    expect(z.resolve([boundRole], schema, {})[0]).toEqual([boundRole])
    expect(() => z.resolve([{ ...role, id: 'invalid/id' }], schema, {})).toThrow()
  })

  it('accepts the exact text and list limits', () => {
    const atLimit = { ...role, id: 'x'.repeat(32), description: 'x'.repeat(512), instructions: 'x'.repeat(16000) }
    const roles = [atLimit, ...Array.from({ length: 31 }, (_, index) => ({ ...role, id: `extra-${index}` }))]
    expect(SubagentModelSelectionConfig.Config({ roles }).roles.get()).toEqual(roles)
    expect(() => SubagentModelSelectionConfig.Config({ roles: [...roles, role] })).toThrow()
  })

  it('treats null optional fields as omitted without materializing an empty binding', async () => {
    const ctx = new Context()
    try {
      await liveConfig(ctx, SubagentModelSelectionConfig, {
        roles: [
          { ...role, model: null },
          { ...boundRole, id: 'coder', model: { ...boundRole.model, reasoningEffort: null } },
        ],
      })
      expect(ctx.subagentModelSelection.roles()).toStrictEqual([
        role, { ...role, id: 'coder', model: { provider: 'catalog', model: 'review-model' } },
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('role model resolution', () => {
  it('honors an allowed listed binding and leaves an omitted effort to the adapter default', async () => {
    await useLlm(async (llm) => {
      await expect(resolveSubagentRoleModel(boundRole, [boundRole.model], llm)).resolves.toEqual(boundRole.model)
      const model = { provider: 'catalog', model: 'review-model' }
      await expect(resolveSubagentRoleModel({ ...role, model }, undefined, llm))
        .resolves.toStrictEqual({ ...model, reasoningEffort: undefined })
    })
  })

  it('selects inheritance for unbound, no longer allowed, unlisted, or unregistered routes', async () => {
    await useLlm(async (llm, adapter) => {
      const catalog = vi.spyOn(adapter, 'listModels')
      await expect(resolveSubagentRoleModel(role, undefined, llm)).resolves.toBeUndefined()
      await expect(resolveSubagentRoleModel(boundRole, [{ provider: 'other', model: 'review-model' }], llm)).resolves.toBeUndefined()
      await expect(resolveSubagentRoleModel(boundRole, undefined, undefined)).resolves.toBeUndefined()
      await expect(resolveSubagentRoleModel({ ...boundRole, model: { ...boundRole.model, provider: 'removed' } }, undefined, llm)).resolves.toBeUndefined()
      expect(catalog).not.toHaveBeenCalled()
      await expect(resolveSubagentRoleModel({ ...boundRole, model: { ...boundRole.model, model: 'unlisted' } }, undefined, llm)).resolves.toBeUndefined()
      expect(catalog).toHaveBeenCalledOnce()
    })
  })

  it('distinguishes unavailable routes from transient errors and unknown failures', async () => {
    await useLlm(async (llm, adapter) => {
      const catalog = vi.spyOn(adapter, 'listModels')
      catalog.mockRejectedValueOnce(new LlmError('invalid credential', 'INVALID_CREDENTIAL'))
      await expect(resolveSubagentRoleModel(boundRole, undefined, llm)).resolves.toBeUndefined()
      const transient = new LlmError('interrupted catalog request', 'TRANSPORT')
      catalog.mockRejectedValueOnce(transient)
      await expect(resolveSubagentRoleModel(boundRole, undefined, llm)).rejects.toBe(transient)
      const defect = new Error('unexpected catalog failure')
      catalog.mockRejectedValueOnce(defect)
      await expect(resolveSubagentRoleModel(boundRole, undefined, llm)).rejects.toBe(defect)
    })
  })

  it.each([false, true])('takes cancellation instead of fallback during the catalog query (error: %s)', async (rejects) => {
    await useLlm(async (llm, adapter) => {
      const catalog = vi.spyOn(adapter, 'listModels')
      const cancelled = new Error('cancelled')
      const duringCatalog = new AbortController()
      catalog.mockImplementationOnce(async () => {
        duringCatalog.abort(cancelled)
        if (rejects) throw new LlmError('withdrawn', 'NO_ADAPTER')
        return []
      })
      await expect(resolveSubagentRoleModel(boundRole, undefined, llm, AbortSignal.abort(cancelled))).rejects.toBe(cancelled)
      expect(catalog).not.toHaveBeenCalled()
      await expect(resolveSubagentRoleModel(boundRole, undefined, llm, duringCatalog.signal)).rejects.toBe(cancelled)
    })
  })
})
