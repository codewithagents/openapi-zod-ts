import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { OpenAPIV3_1 } from 'openapi-types'
import { parseSpec } from 'openapi-zod-ts'
import { generateHooks, type HookGenOptions } from '../plugins/hooks.js'

const spec = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../__fixtures__/specs/task-hooks.json'), 'utf-8')
) as OpenAPIV3_1.Document

const base: HookGenOptions = { staleTime: 0, gcTime: 0 }

function hooksOf(options: Partial<HookGenOptions>, document = spec): string {
  return generateHooks(document, { ...base, ...options }).content
}

/** The mutation hooks of a generated file by name, each as its full source. */
function mutationHooks(content: string): Map<string, string> {
  const section = content.slice(content.indexOf('// ── Mutations'))
  const blocks = section.matchAll(/^export function (\w+)[(<][\s\S]*?\n\}$/gm)
  return new Map([...blocks].map(([block, name]) => [name!, block]))
}

const post = (operationId?: string): OpenAPIV3_1.PathItemObject => ({
  get: { operationId: `${operationId ?? 'any'}List`, responses: { '200': { description: 'ok' } } },
  post: { ...(operationId && { operationId }), responses: { '200': { description: 'ok' } } },
})

const document = (paths: OpenAPIV3_1.PathsObject): OpenAPIV3_1.Document => ({
  openapi: '3.1.0',
  info: { title: 'Fictional Tasks API', version: '1' },
  paths,
})

describe('generateHooks: skipInvalidate option', () => {
  it.each([
    ['plain hooks', {}],
    ['optimistic hooks', { optimisticUpdates: true }],
    ['mutation keys and typed errors', { mutationKeys: true, typedErrors: true }],
  ])('%s: a listed hook is the one without auto-invalidation, the others keep it', (_n, extra) => {
    const invalidating = mutationHooks(hooksOf({ ...extra, autoInvalidate: true }))
    const without = mutationHooks(hooksOf({ ...extra, autoInvalidate: false }))
    const skipped = mutationHooks(
      hooksOf({ ...extra, autoInvalidate: true, skipInvalidate: ['updateTask'] })
    )

    expect([...skipped.keys()].sort()).toEqual(['useCreateTask', 'useDeleteTask', 'useUpdateTask'])
    expect(skipped.get('useUpdateTask')).toBe(without.get('useUpdateTask'))
    expect(skipped.get('useUpdateTask')).not.toBe(invalidating.get('useUpdateTask'))
    expect(skipped.get('useCreateTask')).toBe(invalidating.get('useCreateTask'))
    expect(skipped.get('useDeleteTask')).toBe(invalidating.get('useDeleteTask'))
  })

  it('a listed plain hook has neither a query client nor an onSuccess', () => {
    const hook = mutationHooks(
      hooksOf({ autoInvalidate: true, skipInvalidate: ['createTask'] })
    ).get('useCreateTask')
    expect(hook).toContain('...options,')
    expect(hook).not.toContain('useQueryClient')
    expect(hook).not.toContain('onSuccess')
  })

  it('a listed optimistic hook keeps the query client its optimistic option needs', () => {
    const hook = mutationHooks(
      hooksOf({ autoInvalidate: true, optimisticUpdates: true, skipInvalidate: ['createTask'] })
    ).get('useCreateTask')
    expect(hook).toContain('_withOptimisticUpdate(queryClient, options)')
    expect(hook).toContain('...mutationOptions,')
    expect(hook).not.toContain('onSuccess')
  })

  it('imports no useQueryClient when every mutation is listed', () => {
    const all = ['createTask', 'updateTask', 'deleteTask']
    const content = hooksOf({ autoInvalidate: true, skipInvalidate: all })
    expect(content).toBe(hooksOf({ autoInvalidate: false }))
  })

  it('leaves the output alone when the list is empty or auto-invalidation is off', () => {
    expect(hooksOf({ autoInvalidate: true, skipInvalidate: [] })).toBe(
      hooksOf({ autoInvalidate: true })
    )
    expect(hooksOf({ autoInvalidate: false, skipInvalidate: ['createTask'] })).toBe(hooksOf({}))
  })

  it.each([
    ['an unknown id', ['renameTask'], '"renameTask"'],
    ['a query', ['listTasks'], '"listTasks"'],
    [
      'several ids, naming each',
      ['createTask', 'renameTask', 'getTask'],
      '"renameTask", "getTask"',
    ],
  ])('rejects %s', (_name, skipInvalidate, named) => {
    for (const autoInvalidate of [true, false]) {
      expect(() => hooksOf({ autoInvalidate, skipInvalidate })).toThrow(
        `"skip_invalidate" names no mutation in the spec: ${named}`
      )
    }
  })

  it('rejects a streaming operation, which has no mutation hook', async () => {
    const streaming = await parseSpec(
      join(import.meta.dirname, '../../../integration/spec/streaming.yaml')
    )
    const streamed = Object.values(streaming.paths!).flatMap(
      (item) => item?.post?.operationId ?? []
    )
    expect(streamed.length).toBeGreaterThan(0)
    expect(() => hooksOf({ skipInvalidate: streamed }, streaming)).toThrow(`"${streamed[0]}"`)
  })

  it('matches the operationId as the spec writes it, not the client name of another operation', () => {
    const colliding = document({ '/a': post('search-tasks'), '/b': post('searchTasks') })
    const hooks = mutationHooks(
      hooksOf({ autoInvalidate: true, skipInvalidate: ['searchTasks'] }, colliding)
    )
    expect(hooks.get('useSearchTasks')).toContain('invalidateQueries')
    expect(hooks.get('useSearchTasks_2')).not.toContain('invalidateQueries')
  })

  it('takes the client function name for an operation without an operationId', () => {
    const unnamed = document({ '/tasks/search': post() })
    const [name] = [...mutationHooks(hooksOf({ autoInvalidate: true }, unnamed)).keys()]
    const funcName = name!.charAt(3).toLowerCase() + name!.slice(4)
    const content = hooksOf({ autoInvalidate: true, skipInvalidate: [funcName] }, unnamed)
    expect(content).not.toContain('invalidateQueries')
  })
})
