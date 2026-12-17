import type { OpenAPIV3_1 } from 'openapi-types'
import { describe, expect, it } from 'vitest'
import { generateHooks } from '../plugins/hooks.js'

describe('generateHooks — #452: infinite queryFn uses client parameter names', () => {
  it.each([
    { wire: 'per_page', client: 'perPage', mode: 'extension' },
    { wire: 'max_results', client: 'maxResults', mode: 'config' },
    { wire: 'page', client: 'page', mode: 'auto' },
    { wire: 'cursor', client: 'cursor', mode: 'auto' },
  ])('substitutes pageParam for $wire as $client ($mode)', ({ wire, client, mode }) => {
    const spec: OpenAPIV3_1.Document = {
      openapi: '3.1.0',
      info: { title: 'Moon catalog', version: '1.0.0' },
      paths: {
        '/moons': {
          get: {
            operationId: 'listMoons',
            ...(mode === 'extension' ? { 'x-infinite': true } : {}),
            parameters: [
              {
                name: wire,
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
    const { content } = generateHooks(spec, {
      staleTime: 0,
      gcTime: 0,
      infiniteQuery: mode === 'config' ? true : 'auto',
    })
    const queryFn = content.split('\n').find((line) => line.includes('queryFn: ({ pageParam })'))
    expect(queryFn).toContain(`listMoons({ ...params, "${client}": pageParam as never })`)
  })
})
