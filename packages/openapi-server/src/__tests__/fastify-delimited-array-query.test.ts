/**
 * Runtime regression tests: an array query param declared with `explode: false` (comma, space or
 * pipe delimited wire format) must give the same result for a repeated key
 * (`?days=mon&days=tue`) as for the delimited form (`?days=mon,tue`) on the Fastify target.
 *
 * Fastify's default query parser yields a string[] for a repeated key, but the generated
 * preValidation hook only split a string: the array was silently dropped (an optional param
 * vanished, a defaulted one got its default, a required one answered 400).
 *
 * These EXECUTE the generated router through Fastify inject().
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { OpenAPIV3_1 } from 'openapi-types'
import Fastify, { type FastifyInstance } from 'fastify'
import { generateFastifyRouter } from '../plugins/router.js'
import { generateFastifyTypedService } from '../plugins/fastify-service.js'
import { emitSharedErrorsFile } from '../plugins/errors-emitter.js'
import { cleanupRuntimeScratch, loadGeneratedModule } from './runtime-helpers.js'
import { assertNoTsDiagnostics, compileGeneratedFiles } from './ts-compile-helpers.js'

afterAll(() => cleanupRuntimeScratch())

type Result = { status: number; body: unknown }
type Client = { get: (url: string) => Promise<Result>; close: () => Promise<void> }
type DelimitedStyle = 'form' | 'spaceDelimited' | 'pipeDelimited'

const STYLES: { label: string; style: DelimitedStyle; delimiter: string }[] = [
  { label: 'comma separated (form)', style: 'form', delimiter: ',' },
  { label: 'space delimited', style: 'spaceDelimited', delimiter: ' ' },
  { label: 'pipe delimited', style: 'pipeDelimited', delimiter: '|' },
]

function delimitedSpec(
  style: DelimitedStyle,
  extra: { name?: string; required?: boolean; default?: string[] } = {}
): OpenAPIV3_1.Document {
  return {
    openapi: '3.1.0',
    info: { title: 'Schedule API', version: '1.0.0' },
    paths: {
      '/slots': {
        get: {
          operationId: 'listSlots',
          parameters: [
            {
              name: extra.name ?? 'days',
              in: 'query',
              required: extra.required ?? false,
              style,
              explode: false,
              schema: {
                type: 'array',
                items: { type: 'string' },
                ...(extra.default !== undefined ? { default: extra.default } : {}),
              },
            },
          ],
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { type: 'object' } } },
            },
          },
        },
      },
    },
  }
}

async function fastifyClient(spec: OpenAPIV3_1.Document): Promise<Client> {
  const mod = await loadGeneratedModule<{
    createRouter: (service: unknown) => Parameters<FastifyInstance['register']>[0]
  }>({ 'router.ts': generateFastifyRouter(spec).content })
  const app = Fastify()
  await app.register(
    mod.createRouter({
      listSlots: async (input: { query: Record<string, unknown> }) => ({ query: input.query }),
    })
  )
  await app.ready()
  return {
    get: async (url) => {
      const res = await app.inject({ method: 'GET', url })
      return { status: res.statusCode, body: res.json() }
    },
    close: () => app.close(),
  }
}

const repeated = (...items: string[]): string =>
  items.map((v) => `days=${encodeURIComponent(v)}`).join('&')

describe.each(STYLES)('Fastify router: optional $label array query param', (c) => {
  let client: Client
  beforeAll(async () => {
    client = await fastifyClient(delimitedSpec(c.style))
  })
  afterAll(() => client.close())

  it('splits the delimited form into items', async () => {
    const url = `/slots?days=${encodeURIComponent(['mon', 'tue'].join(c.delimiter))}`
    expect(await client.get(url)).toEqual({
      status: 200,
      body: { query: { days: ['mon', 'tue'] } },
    })
  })

  it('treats a repeated key as its items, like the delimited form', async () => {
    expect(await client.get(`/slots?${repeated('mon', 'tue')}`)).toEqual({
      status: 200,
      body: { query: { days: ['mon', 'tue'] } },
    })
  })

  it('splits a delimited value inside a repeated key', async () => {
    const first = ['mon', 'tue'].join(c.delimiter)
    expect(await client.get(`/slots?${repeated(first, 'wed')}`)).toEqual({
      status: 200,
      body: { query: { days: ['mon', 'tue', 'wed'] } },
    })
  })

  it('gives a repeated empty key the same result as the delimiter alone', async () => {
    const viaRepeatedKey = await client.get(`/slots?${repeated('', '')}`)
    const delimited = await client.get(`/slots?days=${encodeURIComponent(c.delimiter)}`)
    expect(viaRepeatedKey).toEqual({ status: 200, body: { query: { days: ['', ''] } } })
    expect(viaRepeatedKey).toEqual(delimited)
  })

  it('keeps one occurrence without a delimiter as a one-element array', async () => {
    expect(await client.get('/slots?days=mon')).toEqual({
      status: 200,
      body: { query: { days: ['mon'] } },
    })
  })

  it('leaves an absent parameter undefined', async () => {
    expect(await client.get('/slots')).toEqual({ status: 200, body: { query: {} } })
  })
})

describe.each(STYLES)('Fastify router: defaulted $label array query param', (c) => {
  let client: Client
  beforeAll(async () => {
    client = await fastifyClient(delimitedSpec(c.style, { default: ['sun'] }))
  })
  afterAll(() => client.close())

  it('fills in the default when the parameter is absent', async () => {
    expect(await client.get('/slots')).toEqual({ status: 200, body: { query: { days: ['sun'] } } })
  })

  it('uses the items of a repeated key instead of the default', async () => {
    expect(await client.get(`/slots?${repeated('mon', 'tue')}`)).toEqual({
      status: 200,
      body: { query: { days: ['mon', 'tue'] } },
    })
  })
})

describe.each(STYLES)('Fastify router: required $label array query param', (c) => {
  let client: Client
  beforeAll(async () => {
    client = await fastifyClient(delimitedSpec(c.style, { required: true }))
  })
  afterAll(() => client.close())

  it('accepts a repeated key', async () => {
    expect(await client.get(`/slots?${repeated('mon', 'tue')}`)).toEqual({
      status: 200,
      body: { query: { days: ['mon', 'tue'] } },
    })
  })

  it('rejects an absent parameter with 400', async () => {
    expect((await client.get('/slots')).status).toBe(400)
  })
})

describe('Fastify router: delimited array query param with a renamed key', () => {
  let client: Client
  beforeAll(async () => {
    client = await fastifyClient(delimitedSpec('form', { name: 'day-list' }))
  })
  afterAll(() => client.close())

  it('reads a repeated raw key and exposes the normalized identifier', async () => {
    expect(await client.get('/slots?day-list=mon&day-list=tue')).toEqual({
      status: 200,
      body: { query: { dayList: ['mon', 'tue'] } },
    })
  })
})

describe('Fastify router: _splitQueryList helper emission', () => {
  const listParam = (name: string, style: DelimitedStyle): OpenAPIV3_1.ParameterObject => ({
    name,
    in: 'query',
    style,
    explode: false,
    schema: { type: 'array', items: { type: 'string' } },
  })

  it('emits the helper once for several delimited params across routes', () => {
    const spec = delimitedSpec('form')
    const paths = spec.paths as OpenAPIV3_1.PathsObject
    const get = (paths['/slots'] as OpenAPIV3_1.PathItemObject).get as OpenAPIV3_1.OperationObject
    get.parameters = [listParam('days', 'form'), listParam('rooms', 'spaceDelimited')]
    paths['/other'] = {
      get: {
        operationId: 'listOther',
        parameters: [listParam('zones', 'pipeDelimited')],
        responses: { '200': { description: 'ok' } },
      },
    }
    const { content } = generateFastifyRouter(spec)
    expect(content.match(/function _splitQueryList/g)).toHaveLength(1)
    expect(content.match(/_splitQueryList\(_dq/g)).toHaveLength(3)
  })

  it('does not emit the helper for a plain repeated-key array param', () => {
    const spec = delimitedSpec('form')
    const paths = spec.paths as OpenAPIV3_1.PathsObject
    const get = (paths['/slots'] as OpenAPIV3_1.PathItemObject).get as OpenAPIV3_1.OperationObject
    get.parameters = [
      { name: 'days', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
    ]
    const { content } = generateFastifyRouter(spec)
    expect(content).not.toContain('_splitQueryList')
    expect(content).toContain('_boxQueryArray')
  })
})

describe('Fastify router with delimited array query params typechecks', () => {
  it('compiles with every delimiter style, a default and a renamed key', () => {
    const base = delimitedSpec('form', { name: 'days', default: ['sun'] })
    const get = (base.paths?.['/slots'] as OpenAPIV3_1.PathItemObject)
      .get as OpenAPIV3_1.OperationObject
    get.parameters = [
      ...(get.parameters ?? []),
      {
        name: 'rooms',
        in: 'query',
        style: 'spaceDelimited',
        explode: false,
        schema: { type: 'array', items: { type: 'string' } },
      },
      {
        name: 'zone-ids',
        in: 'query',
        required: true,
        style: 'pipeDelimited',
        explode: false,
        schema: { type: 'array', items: { type: 'string' } },
      },
    ]
    const opts = { schemaNames: new Set<string>(), schemaImportPath: './schemas.js' }
    const diagnostics = compileGeneratedFiles({
      'service.ts': generateFastifyTypedService(base, opts).content,
      'router.ts': generateFastifyRouter(base, opts).content,
      '_shared/errors.ts': emitSharedErrorsFile().content,
    })
    assertNoTsDiagnostics(diagnostics, 'Fastify delimited array query repeated key')
  })
})
