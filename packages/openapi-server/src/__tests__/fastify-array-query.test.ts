/**
 * Regression tests for issue #348: array query params must emit z.array(...) in the
 * Fastify querystring schema, not a bare scalar Zod expression.
 *
 * Before the fix, a query param with type:array emitted z.string().optional() (wrong),
 * which disagreed with the service signature T[] causing TS2345. After the fix it emits
 * z.array(<itemExpr>).optional() (correct).
 */
import { describe, expect, it } from 'vitest'
import type { OpenAPIV3_1 } from 'openapi-types'
import { generateFastifyRouter } from '../plugins/router.js'

function makeSpec(paths: OpenAPIV3_1.PathsObject): OpenAPIV3_1.Document {
  return { openapi: '3.1.0', info: { title: 'Test API', version: '1.0.0' }, paths }
}

describe('generateFastifyRouter: array query params (#348)', () => {
  it('optional string array emits z.array(z.string()).optional() not z.string().optional()', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'ids',
              in: 'query',
              required: false,
              schema: { type: 'array', items: { type: 'string' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    // Must use z.array, not a bare scalar
    expect(content).toContain('z.array(z.string()).optional()')
    // Must NOT emit a bare z.string().optional() for an array param
    expect(content).not.toMatch(/ids:\s*z\.string\(\)\.optional\(\)/)
  })

  it('required string array emits z.array(z.string()) without .optional()', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'tags',
              in: 'query',
              required: true,
              schema: { type: 'array', items: { type: 'string' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content).toContain('z.array(z.string())')
    // Required array must not be wrapped in .optional()
    expect(content).not.toMatch(/tags:\s*z\.array\(z\.string\(\)\)\.optional\(\)/)
  })

  it('integer array emits z.array(z.coerce.number()) for item coercion', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'counts',
              in: 'query',
              required: false,
              schema: { type: 'array', items: { type: 'integer' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content).toContain(
      'z.array(z.preprocess(_integerInput, z.coerce.number().int())).optional()'
    )
  })

  it('number array emits z.array(z.coerce.number()) for item coercion', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'prices',
              in: 'query',
              required: false,
              schema: { type: 'array', items: { type: 'number' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content).toContain('z.array(z.coerce.number()).optional()')
  })

  it('array query param is placed in querystring schema object', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'ids',
              in: 'query',
              required: false,
              schema: { type: 'array', items: { type: 'string' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    // The field must be inside schema.querystring: { ids: z.array(...) }
    expect(content).toContain('querystring: z.object({')
    expect(content).toContain('ids: z.array(z.string()).optional()')
  })

  it('handler forwards req.query to the service call inside the input object', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'ids',
              in: 'query',
              required: false,
              schema: { type: 'array', items: { type: 'string' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    // The service call receives req.query as the query facet of the input object.
    // ZodTypeProvider narrows req.query from schema.querystring so arrays are typed T[].
    expect(content).toContain('service.getItems({ query: req.query })')
  })

  it('array param boxes a single occurrence in a preValidation hook (#456)', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'ids',
              in: 'query',
              required: false,
              schema: { type: 'array', items: { type: 'string' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content).toContain('preValidation')
    expect(content).toContain('ids: _boxQueryArray(_dq["ids"])')
    expect(content).toContain(
      'function _boxQueryArray(v: string | string[] | undefined): string | string[] | undefined {'
    )
    expect(content).toContain("return typeof v === 'string' ? [v] : v")
  })

  it('boxes an empty single value like any other, so the item check answers', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'ids',
              in: 'query',
              required: false,
              schema: { type: 'array', items: { type: 'string' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content).not.toContain("v !== ''")
  })

  it('emits the _boxQueryArray helper once for several array params and routes', () => {
    const arrayParam = (name: string): OpenAPIV3_1.ParameterObject => ({
      name,
      in: 'query',
      schema: { type: 'array', items: { type: 'string' } },
    })
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [arrayParam('ids'), arrayParam('tags')],
          responses: { '200': { description: 'ok' } },
        },
      },
      '/other': {
        get: {
          operationId: 'getOther',
          parameters: [arrayParam('names')],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content.match(/function _boxQueryArray/g)).toHaveLength(1)
    expect(content.match(/_boxQueryArray\(_dq/g)).toHaveLength(3)
  })

  it('does not emit the _boxQueryArray helper or an array reshape without an array param', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [{ name: 'page', in: 'query', schema: { type: 'integer' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content).not.toContain('_boxQueryArray')
    expect(content).not.toContain('preValidation')
  })

  it('existing delimited-array (explode:false) still emits z.array(z.string()) with preValidation', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'csv',
              in: 'query',
              required: true,
              style: 'form',
              explode: false,
              schema: { type: 'array', items: { type: 'string' } },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content).toContain('z.array(z.string())')
    expect(content).toContain('preValidation')
  })

  it('mixed spec: array param and scalar param coexist in same querystring schema', () => {
    const spec = makeSpec({
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [
            {
              name: 'ids',
              in: 'query',
              required: false,
              schema: { type: 'array', items: { type: 'string' } },
            },
            {
              name: 'page',
              in: 'query',
              required: false,
              schema: { type: 'integer' },
            },
          ],
          responses: { '200': { description: 'ok' } },
        },
      },
    })
    const { content } = generateFastifyRouter(spec)
    expect(content).toContain('ids: z.array(z.string()).optional()')
    expect(content).toContain(
      'page: z.preprocess(_integerInput, z.coerce.number().int()).optional()'
    )
  })
})
