import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { OpenAPIV3_1 } from 'openapi-types'
import { parseSpec } from 'openapi-zod-ts'
import { generateHooks } from '../plugins/hooks.js'
import { generateQueryKeyRoots } from '../plugins/query-key-roots.js'

const repoRoot = join(import.meta.dirname, '../../../..')

const responses = { '200': { description: 'ok' } }
const get = (operationId: string) => ({ get: { operationId, responses } })
const post = (operationId: string) => ({ post: { operationId, responses } })
const document = (paths: OpenAPIV3_1.PathsObject): OpenAPIV3_1.Document => ({
  openapi: '3.1.0',
  info: { title: 'Fictional Tasks API', version: '1' },
  paths,
})

function rootsOf(spec: OpenAPIV3_1.Document): string[] {
  const { content } = generateQueryKeyRoots(spec)
  const [, list] = content.match(/^export const queryKeyRoots = (\[[\s\S]*\]) as const$/m)!
  return JSON.parse(list!) as string[]
}

/** The first segment of every key in hooks.ts, read from the key factories themselves. */
function firstKeySegments(spec: OpenAPIV3_1.Document): string[] {
  const { content } = generateHooks(spec, { staleTime: 0, gcTime: 0 })
  const factories = content.matchAll(/^export const \w+ = \{\n([\s\S]*?)\n\}$/gm)
  const segments = [...factories].flatMap(([, body]) =>
    [...body!.matchAll(/=>\s*\[("(?:[^"\\]|\\.)*")/g)].map(([, first]) => JSON.parse(first!))
  )
  return [...new Set<string>(segments)].sort()
}

describe('generateQueryKeyRoots', () => {
  it('lists the first key segment of every resource with a GET, sorted and once', () => {
    const spec = document({
      '/tasks': { ...get('listTasks'), ...post('createTask') },
      '/api/v1/pets/{id}': get('getPet'),
      '/tasks/{id}': get('getTask'),
      '/Users': get('listUsers'),
      '/sessions': post('login'),
    })
    expect(generateQueryKeyRoots(spec).filename).toBe('query-key-roots.ts')
    expect(rootsOf(spec)).toEqual(['Users', 'pets', 'tasks'])
    expect(rootsOf(spec)).toEqual(firstKeySegments(spec))
  })

  it.each(['devto', 'twitter', 'pinecone'])(
    'agrees with the key factories in hooks.ts (%s)',
    async (name) => {
      const spec = await parseSpec(join(repoRoot, `examples/specs/${name}.json`))
      expect(rootsOf(spec).length).toBeGreaterThan(0)
      expect(rootsOf(spec)).toEqual(firstKeySegments(spec))
    }
  )

  it('leaves out a resource whose only read is a stream, as hooks.ts does', async () => {
    const spec = await parseSpec(join(repoRoot, 'packages/integration/spec/streaming.yaml'))
    expect(rootsOf(spec)).toEqual(['latest'])
    expect(rootsOf(spec)).toEqual(firstKeySegments(spec))
  })

  it('is an empty list for a spec without queries, and has no imports', () => {
    const { content } = generateQueryKeyRoots(document({ '/sessions': post('login') }))
    expect(content).toContain('export const queryKeyRoots = [] as const')
    expect(content).not.toContain('import ')
  })

  it('escapes a quote in a path segment', () => {
    const spec = document({ [`/it"ems']; evil()//`]: get('listItems') })
    expect(rootsOf(spec)).toEqual([`it"ems']; evil()`])
  })
})
