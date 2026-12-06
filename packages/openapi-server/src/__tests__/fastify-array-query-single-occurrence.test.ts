/**
 * Runtime regression tests for issue #456: on the Fastify target an array query parameter sent
 * once (`?statuses=sold`) was rejected with 400 "expected array, received string", because
 * Fastify's default query parser yields a bare string for a single occurrence while the emitted
 * schema is z.array(...). Only the repeated form (`?statuses=sold&statuses=pending`) passed.
 *
 * These EXECUTE the generated router through Fastify inject(), per item type, for the single,
 * repeated, absent, empty and defaulted request shapes. Hono and Express already box a single
 * occurrence (`_toQueryArray`, `c.req.queries`), so they are exercised as the parity reference.
 *
 * An empty value (`?statuses=`) is boxed like any other single value on all three routers, so the
 * item check answers instead of a shape error on the parameter. What that answer is depends on the
 * item type, because the item checks differ per router: Hono and Express coerce an empty value to
 * `''`, `0` or `false` and never check enum members, while Fastify also rejects it for an enum or a
 * boolean item (a 400 at the first item).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { OpenAPIV3_1 } from 'openapi-types'
import type { AddressInfo } from 'node:net'
import type { Hono } from 'hono'
import express from 'express'
import Fastify, { type FastifyInstance } from 'fastify'
import { generateRouter, generateExpressRouter, generateFastifyRouter } from '../plugins/router.js'
import { generateFastifyTypedService } from '../plugins/fastify-service.js'
import { emitSharedErrorsFile } from '../plugins/errors-emitter.js'
import { cleanupRuntimeScratch, loadGeneratedModule } from './runtime-helpers.js'
import { assertNoTsDiagnostics, compileGeneratedFiles } from './ts-compile-helpers.js'

afterAll(() => cleanupRuntimeScratch())

const UUID_A = '3f2b8c1e-5a4d-4e7b-9c1a-2d6e8f0a1b3c'
const UUID_B = '7a9d1e2f-3b4c-4d5e-8f6a-0b1c2d3e4f5a'

type Result = { status: number; body: unknown }
type Client = { get: (url: string) => Promise<Result>; close: () => Promise<void> }

type RejectedBody = { issues?: { path: (string | number)[] }[]; message?: string }

/** The failing field of a validation error: Hono and Express list Zod issues, Fastify names it in the message. */
function rejectedField(body: unknown): string | undefined {
  const { issues, message } = body as RejectedBody
  if (issues !== undefined) return issues[0]?.path.join('/')
  return /^querystring\/(\S+)/.exec(message ?? '')?.[1]
}

function specWith(parameters: OpenAPIV3_1.ParameterObject[]): OpenAPIV3_1.Document {
  return {
    openapi: '3.1.0',
    info: { title: 'Listing API', version: '1.0.0' },
    paths: {
      '/listings': {
        get: {
          operationId: 'listListings',
          parameters,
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

function arrayParam(
  items: OpenAPIV3_1.SchemaObject,
  extra: { name?: string; required?: boolean; default?: unknown[] } = {}
): OpenAPIV3_1.ParameterObject {
  return {
    name: extra.name ?? 'values',
    in: 'query',
    required: extra.required ?? false,
    schema: {
      type: 'array',
      items,
      ...(extra.default !== undefined ? { default: extra.default } : {}),
    },
  }
}

const echoService = {
  listListings: async (input: { query: Record<string, unknown> }) => ({ query: input.query }),
}
const queryEchoService = { listListings: async (query: unknown) => ({ query }) }

async function fastifyClient(spec: OpenAPIV3_1.Document): Promise<Client> {
  const mod = await loadGeneratedModule<{
    createRouter: (service: unknown) => Parameters<FastifyInstance['register']>[0]
  }>({ 'router.ts': generateFastifyRouter(spec).content })
  const app = Fastify()
  await app.register(mod.createRouter(echoService))
  await app.ready()
  return {
    get: async (url) => {
      const res = await app.inject({ method: 'GET', url })
      return { status: res.statusCode, body: res.json() }
    },
    close: () => app.close(),
  }
}

async function honoClient(spec: OpenAPIV3_1.Document): Promise<Client> {
  const mod = await loadGeneratedModule<{ createRouter: (s: unknown) => Hono }>({
    'router.ts': generateRouter(spec).content,
  })
  const router = mod.createRouter(queryEchoService)
  return {
    get: async (url) => {
      const res = await router.request(url)
      return { status: res.status, body: await res.json() }
    },
    close: async () => {},
  }
}

async function expressClient(spec: OpenAPIV3_1.Document): Promise<Client> {
  const mod = await loadGeneratedModule<{ createRouter: (s: unknown) => express.Router }>({
    'router.ts': generateExpressRouter(spec).content,
  })
  const app = express()
  app.use(mod.createRouter(queryEchoService))
  const server = app.listen(0)
  await new Promise<void>((r) => server.once('listening', () => r()))
  const { port } = server.address() as AddressInfo
  return {
    get: async (url) => {
      const res = await fetch(`http://127.0.0.1:${port}${url}`)
      return { status: res.status, body: await res.json() }
    },
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((r) => server.close(() => r()))
    },
  }
}

/**
 * Which routers check an item beyond its type. 'none': a plain string or uuid, nothing to check.
 * 'all': a number, coerced and checked everywhere. 'fastify': an enum member or a boolean
 * literal, checked on Fastify only (Hono and Express accept any string, boolean items become
 * `value === 'true'`).
 */
type ItemCheck = 'none' | 'all' | 'fastify'

type ItemCase = {
  label: string
  items: OpenAPIV3_1.SchemaObject
  first: { wire: string; parsed: unknown }
  second: { wire: string; parsed: unknown }
  defaultValue: unknown[]
  invalidWire?: string
  itemCheck: ItemCheck
  emptyItem: unknown
}

const ITEM_CASES: ItemCase[] = [
  {
    label: 'string',
    items: { type: 'string' },
    first: { wire: 'alpha', parsed: 'alpha' },
    second: { wire: 'beta', parsed: 'beta' },
    defaultValue: ['gamma'],
    itemCheck: 'none',
    emptyItem: '',
  },
  {
    label: 'enum',
    items: { type: 'string', enum: ['sold', 'pending'] },
    first: { wire: 'sold', parsed: 'sold' },
    second: { wire: 'pending', parsed: 'pending' },
    defaultValue: ['pending'],
    invalidWire: 'bogus',
    itemCheck: 'fastify',
    emptyItem: '',
  },
  {
    label: 'integer',
    items: { type: 'integer' },
    first: { wire: '7', parsed: 7 },
    second: { wire: '8', parsed: 8 },
    defaultValue: [1, 2],
    invalidWire: 'abc',
    itemCheck: 'all',
    emptyItem: 0,
  },
  {
    label: 'number',
    items: { type: 'number' },
    first: { wire: '1.5', parsed: 1.5 },
    second: { wire: '2.5', parsed: 2.5 },
    defaultValue: [0.5],
    invalidWire: 'abc',
    itemCheck: 'all',
    emptyItem: 0,
  },
  {
    label: 'boolean',
    items: { type: 'boolean' },
    first: { wire: 'true', parsed: true },
    second: { wire: 'false', parsed: false },
    defaultValue: [true],
    invalidWire: 'yes',
    itemCheck: 'fastify',
    emptyItem: false,
  },
  {
    label: 'uuid',
    items: { type: 'string', format: 'uuid' },
    first: { wire: UUID_A, parsed: UUID_A },
    second: { wire: UUID_B, parsed: UUID_B },
    defaultValue: [UUID_B],
    itemCheck: 'none',
    emptyItem: '',
  },
]

const EMPTY_ITEM_ACCEPTED = ITEM_CASES.filter((c) => c.itemCheck !== 'fastify')
const EMPTY_ITEM_REJECTED_BY_FASTIFY = ITEM_CASES.filter((c) => c.itemCheck === 'fastify')

describe.each(ITEM_CASES)('Fastify router: optional $label array query param', (c) => {
  let client: Client
  beforeAll(async () => {
    client = await fastifyClient(specWith([arrayParam(c.items)]))
  })
  afterAll(() => client.close())

  it('accepts one occurrence as a one-element array', async () => {
    expect(await client.get(`/listings?values=${c.first.wire}`)).toEqual({
      status: 200,
      body: { query: { values: [c.first.parsed] } },
    })
  })

  it('accepts the repeated form unchanged', async () => {
    const url = `/listings?values=${c.first.wire}&values=${c.second.wire}`
    expect(await client.get(url)).toEqual({
      status: 200,
      body: { query: { values: [c.first.parsed, c.second.parsed] } },
    })
  })

  it('leaves an absent parameter undefined', async () => {
    expect(await client.get('/listings')).toEqual({ status: 200, body: { query: {} } })
  })
})

describe.each(ITEM_CASES.filter((c) => c.invalidWire !== undefined))(
  'Fastify router: invalid $label array item',
  (c) => {
    let client: Client
    beforeAll(async () => {
      client = await fastifyClient(specWith([arrayParam(c.items)]))
    })
    afterAll(() => client.close())

    it('is rejected with 400 in the single occurrence form', async () => {
      expect((await client.get(`/listings?values=${c.invalidWire}`)).status).toBe(400)
    })

    it('is rejected with 400 in the repeated form', async () => {
      const url = `/listings?values=${c.first.wire}&values=${c.invalidWire}`
      expect((await client.get(url)).status).toBe(400)
    })
  }
)

describe.each(ITEM_CASES)('Fastify router: defaulted $label array query param', (c) => {
  let client: Client
  beforeAll(async () => {
    client = await fastifyClient(specWith([arrayParam(c.items, { default: c.defaultValue })]))
  })
  afterAll(() => client.close())

  it('fills in the default when the parameter is absent', async () => {
    expect(await client.get('/listings')).toEqual({
      status: 200,
      body: { query: { values: c.defaultValue } },
    })
  })

  it('accepts one occurrence as a one-element array instead of the default', async () => {
    expect(await client.get(`/listings?values=${c.first.wire}`)).toEqual({
      status: 200,
      body: { query: { values: [c.first.parsed] } },
    })
  })

  it('accepts the repeated form instead of the default', async () => {
    const url = `/listings?values=${c.first.wire}&values=${c.second.wire}`
    expect(await client.get(url)).toEqual({
      status: 200,
      body: { query: { values: [c.first.parsed, c.second.parsed] } },
    })
  })
})

describe.each(EMPTY_ITEM_ACCEPTED)(
  'Fastify router: empty value of a $label array query param',
  (c) => {
    let optional: Client
    let defaulted: Client
    beforeAll(async () => {
      optional = await fastifyClient(specWith([arrayParam(c.items)]))
      defaulted = await fastifyClient(specWith([arrayParam(c.items, { default: c.defaultValue })]))
    })
    afterAll(async () => {
      await optional.close()
      await defaulted.close()
    })

    it('is boxed into a one-element array like any single value', async () => {
      expect(await optional.get('/listings?values=')).toEqual({
        status: 200,
        body: { query: { values: [c.emptyItem] } },
      })
    })

    it('is boxed instead of applying the default', async () => {
      expect(await defaulted.get('/listings?values=')).toEqual({
        status: 200,
        body: { query: { values: [c.emptyItem] } },
      })
    })
  }
)

describe.each(EMPTY_ITEM_REJECTED_BY_FASTIFY)(
  'Fastify router: empty value of a $label array query param with an item check',
  (c) => {
    let optional: Client
    let defaulted: Client
    beforeAll(async () => {
      optional = await fastifyClient(specWith([arrayParam(c.items)]))
      defaulted = await fastifyClient(specWith([arrayParam(c.items, { default: c.defaultValue })]))
    })
    afterAll(async () => {
      await optional.close()
      await defaulted.close()
    })

    it('is boxed and rejected with 400 at the first item, not at the parameter', async () => {
      const res = await optional.get('/listings?values=')
      expect(res.status).toBe(400)
      expect(rejectedField(res.body)).toBe('values/0')
    })

    it('is rejected at the first item instead of applying the default', async () => {
      const res = await defaulted.get('/listings?values=')
      expect(res.status).toBe(400)
      expect(rejectedField(res.body)).toBe('values/0')
    })
  }
)

describe('Fastify router: required array query param', () => {
  let client: Client
  beforeAll(async () => {
    client = await fastifyClient(
      specWith([arrayParam({ type: 'string', enum: ['sold', 'pending'] }, { required: true })])
    )
  })
  afterAll(() => client.close())

  it('accepts one occurrence as a one-element array', async () => {
    expect(await client.get('/listings?values=sold')).toEqual({
      status: 200,
      body: { query: { values: ['sold'] } },
    })
  })

  it('accepts the repeated form', async () => {
    expect(await client.get('/listings?values=sold&values=pending')).toEqual({
      status: 200,
      body: { query: { values: ['sold', 'pending'] } },
    })
  })

  it('rejects an absent parameter with 400', async () => {
    expect((await client.get('/listings')).status).toBe(400)
  })

  it('rejects an empty value at the first item, not at the parameter', async () => {
    const res = await client.get('/listings?values=')
    expect(res.status).toBe(400)
    expect(rejectedField(res.body)).toBe('values/0')
  })
})

describe('Fastify router: array query param next to scalar and renamed params', () => {
  let client: Client
  beforeAll(async () => {
    client = await fastifyClient(
      specWith([
        arrayParam({ type: 'string' }, { name: 'tag-ids' }),
        { name: 'page', in: 'query', required: false, schema: { type: 'integer' } },
        { name: 'q', in: 'query', required: false, schema: { type: 'string' } },
      ])
    )
  })
  afterAll(() => client.close())

  it('boxes a single occurrence read from the raw hyphenated key', async () => {
    expect(await client.get('/listings?tag-ids=a&page=2&q=lamp')).toEqual({
      status: 200,
      body: { query: { tagIds: ['a'], page: 2, q: 'lamp' } },
    })
  })

  it('leaves a scalar parameter as a scalar', async () => {
    expect(await client.get('/listings?page=3')).toEqual({
      status: 200,
      body: { query: { page: 3 } },
    })
  })

  it('still rejects a repeated scalar parameter with 400', async () => {
    expect((await client.get('/listings?q=a&q=b')).status).toBe(400)
  })
})

describe.each(ITEM_CASES)(
  'Hono, Express and Fastify routers: single and empty $label array query value',
  (c) => {
    const spec = specWith([arrayParam(c.items)])
    let hono: Client
    let expressApp: Client
    let fastify: Client
    beforeAll(async () => {
      hono = await honoClient(spec)
      expressApp = await expressClient(spec)
      fastify = await fastifyClient(spec)
    })
    afterAll(async () => {
      await hono.close()
      await expressApp.close()
      await fastify.close()
    })

    it('box one occurrence into a one-element array alike', async () => {
      const url = `/listings?values=${c.first.wire}`
      const expected = { status: 200, body: { query: { values: [c.first.parsed] } } }
      expect(await hono.get(url)).toEqual(expected)
      expect(await expressApp.get(url)).toEqual(expected)
      expect(await fastify.get(url)).toEqual(expected)
    })

    it('Hono and Express box an empty value into a one-element array', async () => {
      const expected = { status: 200, body: { query: { values: [c.emptyItem] } } }
      expect(await hono.get('/listings?values=')).toEqual(expected)
      expect(await expressApp.get('/listings?values=')).toEqual(expected)
    })

    it.runIf(c.itemCheck !== 'fastify')(
      'Fastify answers an empty value with the same status and body',
      async () => {
        const answer = await fastify.get('/listings?values=')
        expect(answer).toEqual(await hono.get('/listings?values='))
        expect(answer).toEqual(await expressApp.get('/listings?values='))
      }
    )

    it.runIf(c.itemCheck === 'fastify')(
      'Fastify rejects the boxed empty item where Hono and Express accept it',
      async () => {
        const res = await fastify.get('/listings?values=')
        expect(res.status).toBe(400)
        expect(rejectedField(res.body)).toBe('values/0')
      }
    )
  }
)

describe.each(ITEM_CASES.filter((c) => c.itemCheck === 'all'))(
  'Hono, Express and Fastify routers: invalid $label array item',
  (c) => {
    const spec = specWith([arrayParam(c.items)])
    let hono: Client
    let expressApp: Client
    let fastify: Client
    beforeAll(async () => {
      hono = await honoClient(spec)
      expressApp = await expressClient(spec)
      fastify = await fastifyClient(spec)
    })
    afterAll(async () => {
      await hono.close()
      await expressApp.close()
      await fastify.close()
    })

    it('is rejected at the same field, with each framework convention for the status', async () => {
      const url = `/listings?values=${c.invalidWire}`
      const [honoRes, expressRes, fastifyRes] = [
        await hono.get(url),
        await expressApp.get(url),
        await fastify.get(url),
      ]
      expect([honoRes.status, expressRes.status, fastifyRes.status]).toEqual([422, 422, 400])
      expect(rejectedField(honoRes.body)).toBe('values/0')
      expect(rejectedField(expressRes.body)).toBe('values/0')
      expect(rejectedField(fastifyRes.body)).toBe('values/0')
    })
  }
)

describe('Fastify router with array query params typechecks', () => {
  it('compiles with every item type, a default and a renamed key', () => {
    const spec = specWith([
      arrayParam({ type: 'string', enum: ['sold', 'pending'] }, { name: 'statuses' }),
      arrayParam({ type: 'integer' }, { name: 'counts', default: [1] }),
      arrayParam({ type: 'boolean' }, { name: 'flags' }),
      arrayParam({ type: 'string', format: 'uuid' }, { name: 'ref-ids' }),
    ])
    const opts = { schemaNames: new Set<string>(), schemaImportPath: './schemas.js' }
    const diagnostics = compileGeneratedFiles({
      'service.ts': generateFastifyTypedService(spec, opts).content,
      'router.ts': generateFastifyRouter(spec, opts).content,
      '_shared/errors.ts': emitSharedErrorsFile().content,
    })
    assertNoTsDiagnostics(diagnostics, 'Fastify array query single occurrence')
  })
})
