import { runInNewContext } from 'node:vm'
import { generateClient } from 'openapi-zod-ts'
import ts from 'typescript'
import type { OpenAPIV3_1 } from 'openapi-types'
import { describe, expect, it } from 'vitest'
import { generateHooks } from '../plugins/hooks.js'

describe('generateHooks — #452: infinite queryFn uses client parameter names', () => {
  it.each([
    { wire: 'per_page', client: 'perPage', mode: 'extension' },
    { wire: 'max_results', client: 'maxResults', mode: 'config' },
    { wire: 'page', client: 'page', mode: 'auto' },
    { wire: 'cursor', client: 'cursor', mode: 'auto' },
    { wire: 'cursor', client: 'cursor', mode: 'detail' },
  ])('substitutes pageParam for $wire as $client ($mode)', async ({ wire, client, mode }) => {
    const detail = mode === 'detail'
    const spec = moonCatalog(wire, mode)
    const { useInfinite, requests } = loadInfiniteHook(
      spec,
      'useListMoonsInfinite',
      mode === 'config' ? true : 'auto'
    )
    const { queryFn, initialPageParam } = useInfinite(...(detail ? ['luna'] : []), {
      [client]: wire === 'cursor' ? '25' : 25,
      planet: 'Mars',
    })
    await queryFn({ pageParam: initialPageParam })
    await queryFn({ pageParam: wire === 'cursor' ? '50' : 50 })
    const path = detail ? '/moons/luna' : '/moons'
    expect(requests).toEqual([`${path}?${wire}=25&planet=Mars`, `${path}?${wire}=50&planet=Mars`])
  })
})

it('#495: keeps boardId and uses the caller page until React Query supplies a page', async () => {
  const spec: OpenAPIV3_1.Document = {
    openapi: '3.1.0',
    info: { title: 'Board API', version: '1' },
    paths: {
      '/boards/{boardId}/cards': {
        get: {
          operationId: 'listCards',
          ...{ 'x-infinite': true },
          parameters: [
            { name: 'boardId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'page', in: 'query', schema: { type: 'integer' } },
          ],
          responses: { '200': { description: 'OK' } },
        },
      },
    },
  }
  const { useInfinite, requests } = loadInfiniteHook(spec, 'useListCardsInfinite')
  const { queryFn, initialPageParam } = useInfinite('board-7', { page: 2 })
  await queryFn({ pageParam: initialPageParam })
  await queryFn({ pageParam: 3 })
  expect(requests).toEqual(['/boards/board-7/cards?page=2', '/boards/board-7/cards?page=3'])
})

function loadInfiniteHook(
  spec: OpenAPIV3_1.Document,
  name: string,
  infiniteQuery: true | 'auto' = 'auto'
) {
  const { content } = generateHooks(spec, {
    staleTime: 0,
    gcTime: 0,
    infiniteQuery,
  })
  const requests: string[] = []
  const api = loadModule(generateClient(spec).content, {
    './client-config.js': {
      getConfig: () => ({
        fetch: async (url: string) => {
          requests.push(url)
          return Response.json([])
        },
      }),
    },
  })
  const hooks = loadModule(content, {
    './client.js': api,
    '@tanstack/react-query': { useInfiniteQuery: (options: unknown) => options },
  }) as {
    [name: string]: (...args: [...path: string[], params: Record<string, unknown>]) => {
      queryFn(context: { pageParam: unknown }): Promise<unknown>
      initialPageParam: unknown
    }
  }
  return { useInfinite: hooks[name]!, requests }
}

function moonCatalog(wire: string, mode: string): OpenAPIV3_1.Document {
  const detail = mode === 'detail'
  return {
    openapi: '3.1.0',
    info: { title: 'Moon catalog', version: '1.0.0' },
    paths: {
      [detail ? '/moons/{page-param}' : '/moons']: {
        get: {
          operationId: 'listMoons',
          ...(mode === 'extension' || detail ? { 'x-infinite': true } : {}),
          parameters: [
            ...(detail
              ? [
                  {
                    name: 'page-param',
                    in: 'path',
                    required: true,
                    schema: { type: 'string' as const },
                  },
                ]
              : []),
            {
              name: wire,
              required: true,
              in: 'query',
              schema: { type: wire === 'cursor' ? 'string' : 'integer' },
            },
            { name: 'planet', in: 'query', schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'OK' } },
        },
      },
    },
  }
}

// Execute the real hook and client with only React Query and transport stubbed.
function loadModule(source: string, imports: Record<string, unknown>): unknown {
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {}
  runInNewContext(js, { exports, require: (id: string) => imports[id], URLSearchParams })
  return exports
}
