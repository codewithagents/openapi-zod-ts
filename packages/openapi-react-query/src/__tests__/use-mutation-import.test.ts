import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { OpenAPIV3_1 } from 'openapi-types'
import { generateHooks, type HookGenOptions } from '../plugins/hooks.js'

const spec = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../__fixtures__/specs/task-hooks.json'), 'utf-8')
) as OpenAPIV3_1.Document

function hooksOf(options: Partial<HookGenOptions>, document = spec): string {
  return generateHooks(document, { staleTime: 0, gcTime: 0, ...options }).content
}

const withPaths = (paths: OpenAPIV3_1.PathsObject): OpenAPIV3_1.Document => ({
  openapi: '3.1.0',
  info: { title: 'Fictional Tasks API', version: '1' },
  paths,
})
const responses = { '200': { description: 'ok' } }

const importsOf = (content: string) => content.split('\n').filter((l) => l.startsWith('import '))
const bodyOf = (content: string) => content.split('\n').filter((l) => !l.startsWith('import '))

describe('generateHooks: useMutationImport option', () => {
  it.each([
    ['plain hooks', {}],
    ['every option', { autoInvalidate: true, optimisticUpdates: true, mutationKeys: true }],
  ])('%s: only the source of useMutation changes', (_name, extra) => {
    const library = hooksOf(extra)
    const own = hooksOf({ ...extra, useMutationImport: '../useMutation.js' })
    const [fromLibrary, fromClient] = importsOf(library)

    expect(importsOf(own)).toEqual([
      fromLibrary!.replace(' useMutation,', ''),
      'import { useMutation } from "../useMutation.js"',
      fromClient,
    ])
    expect(importsOf(own)[0]).toContain('type UseMutationOptions, type UseMutationResult')
    expect(bodyOf(own)).toEqual(bodyOf(library))
  })

  it('writes a package specifier as given and escapes a quote in it', () => {
    expect(hooksOf({ useMutationImport: '@app/hooks' })).toContain('from "@app/hooks"')
    expect(hooksOf({ useMutationImport: '"; evil()//' })).toContain('from "\\"; evil()//"')
  })

  it('imports nothing extra for a spec without mutations', () => {
    const readOnly = withPaths({ '/tasks': { get: { operationId: 'listTasks', responses } } })
    expect(hooksOf({ useMutationImport: '../useMutation.js' }, readOnly)).toBe(
      hooksOf({}, readOnly)
    )
  })

  it('keeps an operation hook apart from the imported useMutation', () => {
    const colliding = withPaths({ '/tasks': { post: { operationId: 'mutation', responses } } })
    const content = hooksOf({ useMutationImport: '../useMutation.js' }, colliding)
    expect(content).toContain('export function useMutation_2(')
    expect(content).not.toContain('export function useMutation(')
  })
})
