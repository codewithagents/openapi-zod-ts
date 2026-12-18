/**
 * Parameter schema constraints in the generated routers.
 *
 * A parameter's `schema` may be a `$ref` to `#/components/schemas/...`, and the constraints a
 * parameter carries (format, enum, default) used to be read from an inline schema only. Most
 * tests drive the generated router through a real request (Fastify `inject()`, Hono
 * `request()`, Express over HTTP). Three kinds assert on the generated source or typecheck it
 * instead, because a request cannot tell the outputs apart: a default the emitted schema cannot
 * carry still answers at runtime but does not compile, and the service interface is a type.
 *
 * Cycle tests run against a lookup budget, so a resolver without a visited set fails at once
 * instead of looping.
 */
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { OpenAPIV3_1 } from 'openapi-types'
import { synthesizeResponseSchemaExpr } from '../plugins/fastify-type-provider.js'
import { generateZodSchemas, parseSpec } from 'openapi-zod-ts'
import express from 'express'
import Fastify, { type FastifyPluginAsync } from 'fastify'
import { generateFastifyRouter, generateRouter, generateExpressRouter } from '../plugins/router.js'
import { generateFastifyTypedService } from '../plugins/fastify-service.js'
import { generateService } from '../plugins/service.js'
import { emitSharedErrorsFile } from '../plugins/errors-emitter.js'
import { resolveParam, resolveSchemaRef } from '../plugins/shared.js'
import { cleanupRuntimeScratch, loadGeneratedModule } from './runtime-helpers.js'
import { assertNoTsDiagnostics, compileGeneratedFiles } from './ts-compile-helpers.js'

afterAll(() => cleanupRuntimeScratch())

type ParameterObject = OpenAPIV3_1.ParameterObject

const PET_ID = '3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b'

const ref = (name: string): OpenAPIV3_1.ReferenceObject => ({
  $ref: `#/components/schemas/${name}`,
})

const SCHEMAS: Record<string, OpenAPIV3_1.SchemaObject | OpenAPIV3_1.ReferenceObject> = {
  PetStatus: { type: 'string', enum: ['available', 'pending', 'sold'] },
  PetId: { type: 'string', format: 'uuid' },
  PetName: { type: 'string' },
  Rank: { type: 'integer', enum: [1, 2, 3] },
  PageSize: { type: 'integer', default: 10 },
  NoMembers: { type: 'string', enum: [] },
  StatusAlias: ref('PetStatus'),
  StatusAliasOfAlias: ref('StatusAlias'),
  LabelledAlias: { ...ref('PetId'), description: 'a pet id', format: 'email' },
  CycleA: ref('CycleB'),
  CycleB: ref('CycleA'),
  Loop: ref('Loop'),
}

const JSON_OK = {
  '200': {
    description: 'ok',
    content: { 'application/json': { schema: { type: 'object' as const } } },
  },
}

function makeSpec(paths: OpenAPIV3_1.PathsObject): OpenAPIV3_1.Document {
  return {
    openapi: '3.1.0',
    info: { title: 'Pet Registry', version: '1.0.0' },
    paths,
    components: { schemas: SCHEMAS },
  }
}

function listPetsSpec(parameters: ParameterObject[]): OpenAPIV3_1.Document {
  return makeSpec({
    '/pets': { get: { operationId: 'listPets', parameters, responses: JSON_OK } },
  })
}

/** The spec with extra component schemas next to the shared ones. */
function withSchemas(
  spec: OpenAPIV3_1.Document,
  extra: Record<string, OpenAPIV3_1.SchemaObject | OpenAPIV3_1.ReferenceObject>
): OpenAPIV3_1.Document {
  return { ...spec, components: { ...spec.components, schemas: { ...SCHEMAS, ...extra } } }
}

const LOOKUP_BUDGET = 1000

/**
 * The spec with its component schemas behind a lookup budget. A resolver without a visited set
 * follows a $ref cycle forever in a synchronous loop that no test timeout can interrupt: the
 * budget turns that into a failure at once.
 */
function withLookupBudget(spec: OpenAPIV3_1.Document): OpenAPIV3_1.Document {
  let lookups = 0
  const schemas = new Proxy(spec.components?.schemas ?? {}, {
    get(target, key, receiver) {
      if (typeof key === 'string' && ++lookups > LOOKUP_BUDGET) {
        throw new Error(`more than ${LOOKUP_BUDGET} component schema lookups: a $ref cycle goes on`)
      }
      return Reflect.get(target, key, receiver)
    },
  })
  return { ...spec, components: { ...spec.components, schemas } }
}

function query(
  name: string,
  schema: OpenAPIV3_1.SchemaObject | OpenAPIV3_1.ReferenceObject
): ParameterObject {
  return { name, in: 'query', required: false, schema: schema as ParameterObject['schema'] }
}

type RouterModule = {
  createRouter: (service: unknown) => FastifyPluginAsync
}

/** Echo service: every operation returns the `input` object the router built for it. */
const echoService = new Proxy({}, { get: () => async (input: unknown) => input })

async function call(
  spec: OpenAPIV3_1.Document,
  method: 'GET' | 'PUT',
  url: string
): Promise<{ status: number; body: unknown }> {
  const mod = await loadGeneratedModule<RouterModule>({
    'router.ts': generateFastifyRouter(spec).content,
  })
  const app = Fastify()
  await app.register(mod.createRouter(echoService))
  const res = await app.inject({ method, url })
  await app.close()
  return { status: res.statusCode, body: res.json() }
}

const SERVICE_OPTIONS = { schemaNames: new Set<string>(), schemaImportPath: './schemas.js' }

/** Compile the generated Fastify service and router for `spec`, plus any extra files. */
function compileFastify(spec: OpenAPIV3_1.Document, extra: Record<string, string> = {}) {
  return compileGeneratedFiles({
    'service.ts': generateFastifyTypedService(spec, SERVICE_OPTIONS).content,
    'router.ts': generateFastifyRouter(spec, SERVICE_OPTIONS).content,
    '_shared/errors.ts': emitSharedErrorsFile().content,
    ...extra,
  })
}

describe('resolveSchemaRef', () => {
  const spec = makeSpec({})

  it('returns the component schema a #/components/schemas $ref points to', () => {
    expect(resolveSchemaRef(ref('PetStatus'), spec)).toBe(SCHEMAS.PetStatus)
  })

  it('uses exact own schema keys and rejects non-object targets and containers', () => {
    const raw = { type: 'integer' }
    const schemas = { 'pet.id-v2': raw, PetIdV2: {}, bad: [], primitive: 'bad', 'nested/id': {} }
    const doc = { ...spec, components: { schemas } } as unknown as OpenAPIV3_1.Document
    expect(resolveSchemaRef(ref('pet.id-v2'), doc)).toBe(raw)
    for (const key of ['bad', 'primitive', 'nested/id']) {
      const start = ref(key)
      expect(resolveSchemaRef(start, doc)).toBe(start)
    }
    const index = ref('0')
    const arrayDoc = { ...spec, components: { schemas: [raw] } } as unknown as OpenAPIV3_1.Document
    expect(resolveSchemaRef(index, arrayDoc)).toBe(index)
  })

  it('returns an inline schema unchanged', () => {
    const inline: OpenAPIV3_1.SchemaObject = { type: 'string' }
    expect(resolveSchemaRef(inline, spec)).toBe(inline)
    expect(resolveSchemaRef(undefined, spec)).toBeUndefined()
  })

  it('returns the $ref unchanged when it does not point into components/schemas', () => {
    // components/headers/ is as long as components/schemas/, so only the prefix check keeps this
    // ref from resolving to the PetStatus schema.
    const headers = { $ref: '#/components/headers/PetStatus' }
    const parameters = { $ref: '#/components/parameters/PetStatus' }
    const external = { $ref: 'other.yaml#/components/schemas/PetStatus' }
    expect(resolveSchemaRef(headers, spec)).toBe(headers)
    expect(resolveSchemaRef(parameters, spec)).toBe(parameters)
    expect(resolveSchemaRef(external, spec)).toBe(external)
  })

  it.each(['toString', 'constructor', 'hasOwnProperty', '__proto__'])(
    'returns the $ref unchanged when the name (%s) is a member of Object.prototype',
    (name) => {
      const start = ref(name)
      expect(resolveSchemaRef(start, spec)).toBe(start)
      const withSibling = { ...start, default: 'x' }
      expect(resolveSchemaRef(withSibling, spec)).toBe(withSibling)
    }
  )

  it('returns the $ref unchanged when the component is not an object (an empty YAML entry)', () => {
    const withEmptyEntry: OpenAPIV3_1.Document = {
      ...spec,
      components: { schemas: { Empty: null as unknown as OpenAPIV3_1.SchemaObject } },
    }
    const start = ref('Empty')
    expect(resolveSchemaRef(start, withEmptyEntry)).toBe(start)
  })

  it('returns the $ref unchanged when the component is missing', () => {
    const missing = ref('Missing')
    expect(resolveSchemaRef(missing, spec)).toBe(missing)
    const noComponents = ref('PetStatus')
    const emptySpec: OpenAPIV3_1.Document = { openapi: '3.1.0', info: spec.info, paths: {} }
    expect(resolveSchemaRef(noComponents, emptySpec)).toBe(noComponents)
  })

  it('follows a chain of $refs to the final schema', () => {
    expect(resolveSchemaRef(ref('StatusAlias'), spec)).toBe(SCHEMAS.PetStatus)
    expect(resolveSchemaRef(ref('StatusAliasOfAlias'), spec)).toBe(SCHEMAS.PetStatus)
  })

  it('returns the original $ref when a chain ends in a missing component or another section', () => {
    const dangling = ref('Dangling')
    const toHeader = ref('ToHeader')
    const headerRef: OpenAPIV3_1.ReferenceObject = { $ref: '#/components/headers/PetStatus' }
    const withBrokenChains: OpenAPIV3_1.Document = {
      ...spec,
      components: {
        schemas: {
          ...SCHEMAS,
          Dangling: ref('Missing'),
          ToHeader: headerRef,
        },
      },
    }
    expect(resolveSchemaRef(dangling, withBrokenChains)).toBe(dangling)
    expect(resolveSchemaRef(toHeader, withBrokenChains)).toBe(toHeader)
  })

  it.each(['CycleA', 'CycleB', 'Loop'])(
    'stops at a $ref cycle (%s) and returns the original $ref',
    (name) => {
      const start = ref(name)
      expect(resolveSchemaRef(start, withLookupBudget(spec))).toBe(start)
    }
  )

  it('lets keywords next to a $ref override the target, without touching the component', () => {
    const withDefault = { ...ref('PetStatus'), default: 'sold' }
    expect(resolveSchemaRef(withDefault, spec)).toEqual({
      type: 'string',
      enum: ['available', 'pending', 'sold'],
      default: 'sold',
    })
    expect(SCHEMAS.PetStatus).not.toHaveProperty('default')
  })

  describe('keywords next to a $ref, by OpenAPI version', () => {
    const withDefault = { ...ref('PetStatus'), default: 'sold' }

    it.each(['3.1.0', '3.1.1', '3.2.0', '4.0.0', '10.0.0'])('are taken in %s', (openapi) => {
      expect(resolveSchemaRef(withDefault, { ...spec, openapi })).toEqual({
        type: 'string',
        enum: ['available', 'pending', 'sold'],
        default: 'sold',
      })
    })

    it.each(['3.0.0', '3.0.3'])('are ignored in %s: the target comes back as it is', (openapi) => {
      expect(resolveSchemaRef(withDefault, { ...spec, openapi })).toBe(SCHEMAS.PetStatus)
    })

    it.each(['unknown', 'v3.1.0', ''])(
      'are ignored when the document has no version number (%j)',
      (openapi) => {
        expect(resolveSchemaRef(withDefault, { ...spec, openapi })).toBe(SCHEMAS.PetStatus)
      }
    )

    it('are ignored on every ref of a chain in 3.0, not only the outermost', () => {
      const labelled = { ...ref('LabelledAlias'), format: 'uri' }
      expect(resolveSchemaRef(labelled, { ...spec, openapi: '3.0.3' })).toBe(SCHEMAS.PetId)
    })
  })

  it('lets the outermost $ref win over the refs further down a chain', () => {
    // LabelledAlias sets format email, PetId (its target) sets format uuid.
    const outer = { ...ref('LabelledAlias'), format: 'uri' }
    expect(resolveSchemaRef(outer, spec)).toEqual({
      type: 'string',
      format: 'uri',
      description: 'a pet id',
    })
    expect(resolveSchemaRef(ref('LabelledAlias'), spec)).toEqual({
      type: 'string',
      format: 'email',
      description: 'a pet id',
    })
  })
})

describe('resolveParam', () => {
  const petIdParam: ParameterObject = {
    name: 'petId',
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }
  const spec: OpenAPIV3_1.Document = {
    ...makeSpec({}),
    components: {
      schemas: SCHEMAS,
      parameters: {
        PetIdParam: petIdParam,
        PetIdAlias: { $ref: '#/components/parameters/PetIdParam' },
      },
    },
  }
  const resolve = (entry: unknown, from = spec) => resolveParam(entry as ParameterObject, from)

  it('returns an inline parameter as it is', () => {
    expect(resolve(petIdParam)).toBe(petIdParam)
  })

  it.each([
    ['null (an empty YAML entry)', null],
    ['a string', 'petId'],
    ['a number', 5],
    ['an array', [petIdParam]],
  ])('returns undefined for an entry that is %s', (_label, entry) => {
    expect(resolve(entry)).toBeUndefined()
  })

  it('resolves a $ref to a component parameter', () => {
    expect(resolve({ $ref: '#/components/parameters/PetIdParam' })).toBe(petIdParam)
  })

  it('returns undefined for a $ref the document cannot answer', () => {
    const missing = { $ref: '#/components/parameters/Missing' }
    expect(resolve(missing)).toBeUndefined()
    expect(resolve({ $ref: '#/components/parameters/PetIdAlias' })).toBe(petIdParam)
    expect(resolve(missing, makeSpec({}))).toBeUndefined()
    const noComponents: OpenAPIV3_1.Document = { openapi: '3.1.0', info: spec.info, paths: {} }
    expect(resolve(missing, noComponents)).toBeUndefined()
  })
})

describe('Fastify router: path param schemas', () => {
  const petId = (schema: ParameterObject['schema']): ParameterObject => ({
    name: 'petId',
    in: 'path',
    required: true,
    schema,
  })

  it('validates a path param whose schema is a $ref to a uuid component', async () => {
    const spec = makeSpec({
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [petId(ref('PetId'))],
          responses: JSON_OK,
        },
      },
    })
    expect(generateFastifyRouter(spec).content).toContain('petId: z.uuid()')
    expect((await call(spec, 'GET', '/pets/not-a-uuid')).status).toBe(400)
    expect(await call(spec, 'GET', `/pets/${PET_ID}`)).toEqual({
      status: 200,
      body: { params: { petId: PET_ID } },
    })
  })

  const sharedSpec = makeSpec({
    '/pets/{petId}': {
      parameters: [petId({ type: 'string', format: 'uuid' })],
      get: { operationId: 'getPet', responses: JSON_OK },
      put: { operationId: 'replacePet', responses: JSON_OK },
    },
  })

  it('applies path-item-level path params to every operation on the path', async () => {
    expect((await call(sharedSpec, 'GET', '/pets/not-a-uuid')).status).toBe(400)
    expect((await call(sharedSpec, 'PUT', '/pets/not-a-uuid')).status).toBe(400)
    expect((await call(sharedSpec, 'PUT', `/pets/${PET_ID}`)).status).toBe(200)
  })

  it('lets an operation-level path param override the path-item-level one', async () => {
    const spec = makeSpec({
      '/pets/{petId}': {
        parameters: [petId({ type: 'string', format: 'uuid' })],
        get: { operationId: 'getPet', responses: JSON_OK },
        put: {
          operationId: 'replacePet',
          parameters: [petId({ type: 'string' })],
          responses: JSON_OK,
        },
      },
    })
    expect((await call(spec, 'GET', '/pets/rex')).status).toBe(400)
    expect((await call(spec, 'PUT', '/pets/rex')).status).toBe(200)
  })

  it('ignores path-item parameters that are not a list and reads the operation-level ones', async () => {
    const spec = makeSpec({
      '/pets/{petId}': {
        parameters: { name: 'petId' } as unknown as ParameterObject[],
        get: { operationId: 'getPet', parameters: [petId(ref('PetId'))], responses: JSON_OK },
      },
    })
    expect((await call(spec, 'GET', '/pets/not-a-uuid')).status).toBe(400)
    expect((await call(spec, 'GET', `/pets/${PET_ID}`)).status).toBe(200)
  })

  it('is not overridden by a query param of the same name', async () => {
    const spec = makeSpec({
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [
            petId({ type: 'string' }),
            query('petId', { type: 'string', format: 'uuid' }),
          ],
          responses: JSON_OK,
        },
      },
    })
    expect((await call(spec, 'GET', '/pets/rex')).status).toBe(200)
  })

  it('treats a path param that declares no schema, or no declaration at all, as a plain string', async () => {
    const noSchema = makeSpec({
      '/pets/{petId}': {
        get: {
          operationId: 'getPet',
          parameters: [{ name: 'petId', in: 'path', required: true }],
          responses: JSON_OK,
        },
      },
    })
    const undeclared = makeSpec({
      '/pets/{petId}': { get: { operationId: 'getPet', responses: JSON_OK } },
    })
    for (const spec of [noSchema, undeclared]) {
      expect(generateFastifyRouter(spec).content).toContain('petId: z.string()')
      expect(await call(spec, 'GET', '/pets/rex')).toEqual({
        status: 200,
        body: { params: { petId: 'rex' } },
      })
    }
  })

  describe('a $ref to a component', () => {
    const getPetSpec = (schema: ParameterObject['schema'], extra = {}) =>
      withSchemas(
        makeSpec({
          '/pets/{petId}': {
            get: { operationId: 'getPet', parameters: [petId(schema)], responses: JSON_OK },
          },
        }),
        extra
      )

    const formats = [
      { format: 'uuid', valid: PET_ID, invalid: 'not-a-uuid' },
      { format: 'email', valid: 'rex@example.com', invalid: 'rex' },
      { format: 'uri', valid: 'https://example.com/rex', invalid: 'rex' },
      { format: 'url', valid: 'https://example.com/rex', invalid: 'rex' },
      { format: 'date-time', valid: '2026-01-02T03:04:05Z', invalid: 'yesterday' },
    ]

    it.each(formats)(
      'carries format $format of a string schema',
      async ({ format, valid, invalid }) => {
        const spec = getPetSpec(ref('Tagged'), { Tagged: { type: 'string', format } })
        expect((await call(spec, 'GET', `/pets/${encodeURIComponent(invalid)}`)).status).toBe(400)
        expect(await call(spec, 'GET', `/pets/${encodeURIComponent(valid)}`)).toEqual({
          status: 200,
          body: { params: { petId: valid } },
        })
      }
    )

    it.each([
      { label: 'an integer', schema: { type: 'integer', format: 'uuid' } },
      { label: 'no type', schema: { format: 'uuid' } },
    ] as Array<{ label: string; schema: OpenAPIV3_1.SchemaObject }>)(
      'does not carry a format of a schema that is $label, not a string',
      async ({ schema }) => {
        const spec = getPetSpec(ref('Untyped'), { Untyped: schema })
        expect((await call(spec, 'GET', '/pets/42')).status).toBe(200)
      }
    )

    it('does not read a format written next to a $ref that does not resolve', async () => {
      const spec = getPetSpec({ ...ref('Missing'), type: 'string', format: 'uuid' })
      expect(generateFastifyRouter(spec).content).not.toContain('z.uuid()')
      expect((await call(spec, 'GET', '/pets/rex')).status).toBe(200)
    })
  })
})

describe('an empty entry in a parameters list', () => {
  const FIXTURE = join(import.meta.dirname, '../__fixtures__/empty-parameter-entry.yaml')

  async function loadFixture(): Promise<OpenAPIV3_1.Document> {
    return parseSpec(FIXTURE)
  }

  /** The fixture with the empty entry moved from the path item to the operation. */
  async function loadFixtureWithEmptyEntryOnOperation(): Promise<OpenAPIV3_1.Document> {
    const spec = await loadFixture()
    const pathItem = spec.paths?.['/pets/{petId}']
    const [empty, petId] = pathItem?.parameters ?? []
    if (pathItem?.get === undefined) throw new Error('fixture has no GET operation')
    pathItem.get.parameters = [empty, ...(pathItem.get.parameters ?? [])] as ParameterObject[]
    pathItem.parameters = [petId] as ParameterObject[]
    return spec
  }

  const generators: Array<[string, (spec: OpenAPIV3_1.Document) => { content: string }]> = [
    ['service', generateService],
    ['Hono router', generateRouter],
    ['Express router', generateExpressRouter],
    ['Fastify router', generateFastifyRouter],
    ['Fastify service', (spec) => generateFastifyTypedService(spec, SERVICE_OPTIONS)],
  ]

  it('parses from YAML to null', async () => {
    expect((await loadFixture()).paths?.['/pets/{petId}']?.parameters?.[0]).toBeNull()
  })

  it.each(generators)('%s generation skips it on the path item', async (_label, generate) => {
    expect(generate(await loadFixture()).content).toContain('getPet')
  })

  it.each(generators)('%s generation skips it on the operation', async (_label, generate) => {
    expect(generate(await loadFixtureWithEmptyEntryOnOperation()).content).toContain('getPet')
  })

  it('leaves the path param and the query param next to it validated on Fastify', async () => {
    const spec = await loadFixture()
    expect(generateFastifyRouter(spec).content).toContain('petId: z.uuid()')
    expect((await call(spec, 'GET', '/pets/not-a-uuid')).status).toBe(400)
    expect(await call(spec, 'GET', `/pets/${PET_ID}`)).toEqual({
      status: 200,
      body: { params: { petId: PET_ID }, query: { verbose: false } },
    })
  })

  it('typechecks the generated router against the generated service', async () => {
    assertNoTsDiagnostics(compileFastify(await loadFixture()), 'Fastify empty parameter entry')
  })
})

describe('Fastify router: query param constraints', () => {
  it('validates a query param declared with format uuid', async () => {
    const spec = listPetsSpec([query('ownerId', { type: 'string', format: 'uuid' })])
    expect((await call(spec, 'GET', '/pets?ownerId=nobody')).status).toBe(400)
    expect(await call(spec, 'GET', `/pets?ownerId=${PET_ID}`)).toEqual({
      status: 200,
      body: { query: { ownerId: PET_ID } },
    })
  })

  const uuidFormatCases: Array<{
    label: string
    schema: OpenAPIV3_1.SchemaObject
    status: number
  }> = [
    { label: 'type string', schema: { type: 'string', format: 'uuid' }, status: 400 },
    {
      label: 'the nullable form type [string, null]',
      schema: { type: ['string', 'null'], format: 'uuid' },
      status: 400,
    },
    {
      label: 'a type that also allows integers',
      schema: { type: ['string', 'integer'], format: 'uuid' },
      status: 200,
    },
    { label: 'no type', schema: { format: 'uuid' }, status: 200 },
    {
      label: 'a type that only allows null',
      schema: { type: ['null'], format: 'uuid' },
      status: 200,
    },
  ]

  it.each(uuidFormatCases)(
    'format uuid with $label: a value that is no uuid gets $status',
    async ({ schema, status }) => {
      // A query param carries its format for type string and for the nullable form
      // [string, null], and for nothing else. A path param carries it for type string only: its
      // value is a URL segment, never null, so the nullable form stays a plain z.string() there.
      const spec = listPetsSpec([query('ownerId', schema)])
      expect((await call(spec, 'GET', '/pets?ownerId=nobody')).status).toBe(status)
      expect((await call(spec, 'GET', `/pets?ownerId=${PET_ID}`)).status).toBe(200)
    }
  )

  it('validates a query param whose schema is a $ref to a uuid component', async () => {
    const spec = listPetsSpec([query('breederId', ref('PetId'))])
    expect((await call(spec, 'GET', '/pets?breederId=nobody')).status).toBe(400)
    expect((await call(spec, 'GET', `/pets?breederId=${PET_ID}`)).status).toBe(200)
  })

  it('validates a query param whose schema is a $ref to an enum component', async () => {
    const spec = listPetsSpec([query('status', ref('PetStatus'))])
    expect((await call(spec, 'GET', '/pets?status=adopted')).status).toBe(400)
    expect(await call(spec, 'GET', '/pets?status=sold')).toEqual({
      status: 200,
      body: { query: { status: 'sold' } },
    })
  })

  it('validates a query param whose $ref goes through another $ref', async () => {
    const spec = listPetsSpec([query('status', ref('StatusAliasOfAlias'))])
    expect((await call(spec, 'GET', '/pets?status=adopted')).status).toBe(400)
    expect((await call(spec, 'GET', '/pets?status=sold')).status).toBe(200)
  })

  it('treats a $ref cycle as a plain string param', async () => {
    const spec = withLookupBudget(
      listPetsSpec([query('a', ref('CycleA')), query('b', ref('Loop'))])
    )
    expect(await call(spec, 'GET', '/pets?a=x&b=y')).toEqual({
      status: 200,
      body: { query: { a: 'x', b: 'y' } },
    })
  })

  it('does not read a $ref to another section of components as a schema', async () => {
    // components/headers/PetStatus is as long as components/schemas/PetStatus.
    const spec = listPetsSpec([query('status', { $ref: '#/components/headers/PetStatus' })])
    expect(generateFastifyRouter(spec).content).not.toContain('z.enum')
    expect((await call(spec, 'GET', '/pets?status=adopted')).status).toBe(200)
  })

  it('treats a query param that declares no schema as a plain string', async () => {
    const spec = listPetsSpec([{ name: 'q', in: 'query' }])
    expect(await call(spec, 'GET', '/pets?q=x')).toEqual({
      status: 200,
      body: { query: { q: 'x' } },
    })
  })

  it('reads an array query param that declares no items as an array of strings', async () => {
    const spec = listPetsSpec([query('tags', { type: 'array' } as OpenAPIV3_1.ArraySchemaObject)])
    expect(await call(spec, 'GET', '/pets?tags=a&tags=b')).toEqual({
      status: 200,
      body: { query: { tags: ['a', 'b'] } },
    })
  })

  it('does not read an enum written next to an array item $ref that does not resolve', async () => {
    const spec = withLookupBudget(
      listPetsSpec([
        query('kinds', { type: 'array', items: { ...ref('CycleA'), enum: ['x', 'y'] } }),
      ])
    )
    expect(generateFastifyRouter(spec).content).not.toContain('z.enum')
    expect((await call(spec, 'GET', '/pets?kinds=anything&kinds=else')).status).toBe(200)
  })

  describe('keywords next to a $ref', () => {
    it.each([
      {
        openapi: '3.0.3',
        body: { query: {} },
        optional: 'status?: "available" | "pending" | "sold"',
      },
      {
        openapi: '3.1.0',
        body: { query: { status: 'sold' } },
        optional: 'status: "available" | "pending" | "sold"',
      },
    ])(
      'a sibling default is carried only from OpenAPI 3.1: $openapi',
      async ({ openapi, body, optional }) => {
        const spec = {
          ...listPetsSpec([query('status', { ...ref('PetStatus'), default: 'sold' })]),
          openapi,
        }
        expect(await call(spec, 'GET', '/pets')).toEqual({ status: 200, body })
        expect(generateFastifyTypedService(spec, SERVICE_OPTIONS).content).toContain(optional)
        expect((await call(spec, 'GET', '/pets?status=adopted')).status).toBe(400)
      }
    )

    const unresolved: Array<[string, OpenAPIV3_1.ReferenceObject & Record<string, unknown>]> = [
      ['a $ref cycle', { ...ref('CycleA'), enum: ['x', 'y'], default: 'x' }],
      ['a component that does not exist', { ...ref('Missing'), default: 'x' }],
      [
        'another section of components',
        { $ref: '#/components/headers/PetStatus', enum: ['p', 'q'], default: 'p' },
      ],
      ['a name from Object.prototype', { ...ref('toString'), default: 'x' }],
    ]

    it.each(unresolved)('are not taken when the $ref is %s', async (_label, schema) => {
      const spec = withLookupBudget(listPetsSpec([query('s', schema)]))
      const { content } = generateFastifyRouter(spec)
      expect(content).not.toContain('.default(')
      expect(content).not.toContain('z.enum')
      expect(generateFastifyTypedService(spec, SERVICE_OPTIONS).content).toContain('s?: string')
      expect(await call(spec, 'GET', '/pets')).toEqual({ status: 200, body: { query: {} } })
      expect((await call(spec, 'GET', '/pets?s=anything')).status).toBe(200)
    })

    it('takes a sibling default', async () => {
      const spec = listPetsSpec([query('status', { ...ref('PetStatus'), default: 'sold' })])
      expect(await call(spec, 'GET', '/pets')).toEqual({
        status: 200,
        body: { query: { status: 'sold' } },
      })
      expect((await call(spec, 'GET', '/pets?status=adopted')).status).toBe(400)
    })

    it('takes a sibling enum over the target enum', async () => {
      const spec = listPetsSpec([
        query('status', { ...ref('PetStatus'), enum: ['available', 'sold'] }),
      ])
      expect((await call(spec, 'GET', '/pets?status=pending')).status).toBe(400)
      expect((await call(spec, 'GET', '/pets?status=sold')).status).toBe(200)
    })

    it('takes a sibling format over the target format', async () => {
      const added = listPetsSpec([query('petName', { ...ref('PetName'), format: 'uuid' })])
      expect((await call(added, 'GET', '/pets?petName=rex')).status).toBe(400)
      const replaced = listPetsSpec([query('petId', { ...ref('PetId'), format: 'email' })])
      expect(generateFastifyRouter(replaced).content).not.toContain('z.uuid()')
      expect((await call(replaced, 'GET', '/pets?petId=rex')).status).toBe(400)
    })
  })

  it('validates every item of an array query param whose items are an enum', async () => {
    const spec = listPetsSpec([query('statuses', { type: 'array', items: ref('PetStatus') })])
    expect(await call(spec, 'GET', '/pets?statuses=sold&statuses=pending')).toEqual({
      status: 200,
      body: { query: { statuses: ['sold', 'pending'] } },
    })
    expect((await call(spec, 'GET', '/pets?statuses=sold&statuses=adopted')).status).toBe(400)
  })

  it('accepts the strings true and false as boolean array items', async () => {
    const spec = listPetsSpec([query('flags', { type: 'array', items: { type: 'boolean' } })])
    expect(await call(spec, 'GET', '/pets?flags=true&flags=false')).toEqual({
      status: 200,
      body: { query: { flags: [true, false] } },
    })
    expect((await call(spec, 'GET', '/pets?flags=true&flags=maybe')).status).toBe(400)
  })

  describe('declared default', () => {
    const defaultParams = [
      query('limit', { type: 'integer', minimum: 1, maximum: 100, default: 20 }),
      query('sort', { type: 'string', enum: ['name', 'age'], default: 'name' }),
      query('offset', { type: 'integer', default: 0 }),
      query('archived', { type: 'boolean', default: false }),
      query('tags', { type: 'array', items: { type: 'string' }, default: ['dog'] }),
    ]
    const spec = listPetsSpec(defaultParams)

    it('reaches the handler when the param is omitted', async () => {
      expect(await call(spec, 'GET', '/pets')).toEqual({
        status: 200,
        body: { query: { limit: 20, sort: 'name', offset: 0, archived: false, tags: ['dog'] } },
      })
    })

    it('yields to a supplied value, which is still validated', async () => {
      const supplied = await call(
        spec,
        'GET',
        '/pets?limit=5&sort=age&archived=true&tags=cat&tags=bird'
      )
      expect(supplied.body).toEqual({
        query: { limit: 5, sort: 'age', offset: 0, archived: true, tags: ['cat', 'bird'] },
      })
      expect((await call(spec, 'GET', '/pets?limit=500')).status).toBe(400)
    })

    it('is not applied to a required param: a missing value is still a 400', async () => {
      const required = listPetsSpec([
        { ...query('limit', { type: 'integer', default: 20 }), required: true },
      ])
      expect((await call(required, 'GET', '/pets')).status).toBe(400)
      expect((await call(required, 'GET', '/pets?limit=5')).body).toEqual({ query: { limit: 5 } })
    })

    it('is carried next to an empty enum, which constrains nothing', async () => {
      const emptyEnum = listPetsSpec([query('sort', { type: 'string', enum: [], default: 'name' })])
      expect(await call(emptyEnum, 'GET', '/pets')).toEqual({
        status: 200,
        body: { query: { sort: 'name' } },
      })
    })

    it('reaches the handler for a comma-delimited array param omitted from the query', async () => {
      const csvSpec = listPetsSpec([
        {
          ...query('ids', { type: 'array', items: { type: 'string' }, default: ['a', 'b'] }),
          style: 'form',
          explode: false,
        },
      ])
      expect((await call(csvSpec, 'GET', '/pets')).body).toEqual({ query: { ids: ['a', 'b'] } })
      expect((await call(csvSpec, 'GET', '/pets?ids=x,y')).body).toEqual({
        query: { ids: ['x', 'y'] },
      })
    })

    // A consumer of the generated service interface that reads every param as a plain value.
    const CONSUMER = `
      import type { PetRegistryService } from './service.js'
      type Query = Parameters<PetRegistryService['listPets']>[0]['query']
      export const read = (q: Query): [number, 'name' | 'age', number, boolean, string[]] => [
        q.limit, q.sort, q.offset, q.archived, q.tags,
      ]
    `

    it('makes the params non-optional in the service interface', () => {
      assertNoTsDiagnostics(
        compileGeneratedFiles({
          'service.ts': generateFastifyTypedService(spec, SERVICE_OPTIONS).content,
          'consumer.ts': CONSUMER,
        }),
        'Fastify service query defaults read as plain values'
      )
    })

    it('would flag an optional param: the same consumer fails against a spec without defaults', () => {
      const withoutDefaults = listPetsSpec(
        defaultParams.map((p) => ({ ...p, schema: { ...p.schema, default: undefined } }))
      )
      const diagnostics = compileGeneratedFiles({
        'service.ts': generateFastifyTypedService(withoutDefaults, SERVICE_OPTIONS).content,
        'consumer.ts': CONSUMER,
      })
      expect(diagnostics.map((d) => d.code)).toContain(2322)
    })

    it('typechecks the generated router against the generated service', () => {
      assertNoTsDiagnostics(compileFastify(spec), 'Fastify query defaults')
    })
  })
})

describe('Fastify router: constraints the emitted schema cannot carry are left out', () => {
  const spec = listPetsSpec([
    query('rank', ref('Rank')),
    query('pageSize', ref('PageSize')),
    query('ranks', { type: 'array', items: ref('Rank'), default: [1, 2] }),
    query('order', { type: 'string', enum: ['name', 'age'], default: 'weight' }),
    query('kinds', { type: 'array', items: ref('PetStatus'), default: ['adopted'] }),
    {
      ...query('sizes', { type: 'array', items: { type: 'integer' }, default: [10] }),
      style: 'form',
      explode: false,
    },
  ])

  it('does not copy an enum that is not made of strings', async () => {
    const { content } = generateFastifyRouter(spec)
    expect(content).not.toContain('z.enum([1')
    expect((await call(spec, 'GET', '/pets?rank=2')).status).toBe(200)
  })

  it('keeps only members compatible with a declared string type', async () => {
    const mixed = withSchemas(listPetsSpec([query('mix', ref('Mixed'))]), {
      Mixed: { type: 'string', enum: ['a', 1] },
    })
    expect(generateFastifyRouter(mixed).content).toContain('z.enum(["a"])')
    expect((await call(mixed, 'GET', '/pets?mix=anything')).status).toBe(400)
  })

  it('does not copy a list default that has a member that is not a string, on a delimited param', () => {
    const delimited = listPetsSpec([
      {
        ...query('ids', { type: 'array', items: { type: 'string' }, default: ['a', 1] }),
        style: 'form',
        explode: false,
      },
    ])
    expect(generateFastifyRouter(delimited).content).not.toContain('.default(')
    assertNoTsDiagnostics(compileFastify(delimited), 'Fastify delimited param with a mixed default')
  })

  it('does not copy a default the param schema cannot carry', () => {
    const { content } = generateFastifyRouter(spec)
    expect(content).toContain('.default(10)')
    expect(content).toContain('.default([1,2])')
    expect(content).toContain('.default(["10"])')
    expect(content.match(/\.default\(/g)).toHaveLength(3)
  })

  it('typechecks the generated router against the generated service', () => {
    assertNoTsDiagnostics(
      compileFastify(spec),
      'Fastify $ref params with non-string enum and mismatched default'
    )
  })

  it('does not carry a default on a deepObject param, which always arrives as an object', async () => {
    // A string default on an object schema is malformed, but a z.object().default('none') does
    // not compile. The preValidation hook hands the schema an object (empty when no bracket key
    // is present), so a default could never apply anyway.
    const deep = listPetsSpec([
      {
        ...query('filter', {
          type: 'object',
          properties: { gte: { type: 'number' } },
          default: 'none',
        }),
        style: 'deepObject',
      },
    ])
    expect(generateFastifyRouter(deep).content).not.toContain('.default(')
    expect(await call(deep, 'GET', '/pets')).toEqual({
      status: 200,
      body: { query: { filter: {} } },
    })
    expect(await call(deep, 'GET', '/pets?filter[gte]=3')).toEqual({
      status: 200,
      body: { query: { filter: { gte: 3 } } },
    })
    assertNoTsDiagnostics(compileFastify(deep), 'Fastify deepObject param with a string default')
  })

  it('keeps a string default on a deepObject param that is emitted as a string', () => {
    // Only an inline object schema with properties becomes an object. A deepObject param whose
    // schema is a $ref, or has no properties, is a z.string() like any other param, and its
    // string default fits.
    const asString = listPetsSpec([
      {
        ...query('byRef', { ...ref('PetName'), default: 'none' } as OpenAPIV3_1.SchemaObject),
        style: 'deepObject',
      },
      { ...query('bare', { type: 'object', default: 'none' }), style: 'deepObject' },
    ])
    const { content } = generateFastifyRouter(asString)
    expect(content).toContain('byRef: z.string().default("none")')
    expect(content).toContain('bare: z.string().default("none")')
    assertNoTsDiagnostics(compileFastify(asString), 'Fastify deepObject params emitted as strings')
  })
})

describe('Fastify router: non-finite numeric defaults', () => {
  const FIXTURE = join(import.meta.dirname, '../__fixtures__/non-finite-default.yaml')

  async function loadFixture(): Promise<OpenAPIV3_1.Document> {
    return parseSpec(FIXTURE)
  }

  it('parses from YAML to the values JSON.stringify would write as null', async () => {
    const parameters = (await loadFixture()).paths?.['/pets']?.get?.parameters as ParameterObject[]
    expect(parameters.map((p) => (p.schema as OpenAPIV3_1.SchemaObject).default)).toEqual([
      Infinity,
      -Infinity,
      NaN,
      [1, Infinity],
      20,
    ])
  })

  it('leaves them out of the router and keeps the finite default', async () => {
    const spec = await loadFixture()
    const { content } = generateFastifyRouter(spec)
    expect(content).not.toContain('default(null)')
    expect(content).not.toContain('default([null')
    expect(content.match(/\.default\(/g)).toHaveLength(1)
    expect(content).toContain(
      'limit: z.preprocess(_integerInput, z.coerce.number().int()).default(20)'
    )
    expect(await call(spec, 'GET', '/pets')).toEqual({
      status: 200,
      body: { query: { limit: 20 } },
    })
  })

  it('typechecks the generated router against the generated service', async () => {
    assertNoTsDiagnostics(compileFastify(await loadFixture()), 'Fastify non-finite YAML defaults')
  })
})

describe('Hono and Express routers: enum reached through a $ref', () => {
  const spec = listPetsSpec([query('status', ref('PetStatus'))])

  it('Hono rejects a value outside the enum with 422', async () => {
    type HonoModule = {
      createRouter: (service: unknown) => { request: (url: string) => Promise<Response> }
    }
    const mod = await loadGeneratedModule<HonoModule>({ 'router.ts': generateRouter(spec).content })
    const app = mod.createRouter({ listPets: async (query: unknown) => ({ query }) })
    expect((await app.request('/pets?status=adopted')).status).toBe(422)
    expect((await app.request('/pets?status=sold')).status).toBe(200)
  })

  it('Express rejects a value outside the enum with 422', async () => {
    const mod = await loadGeneratedModule<{ createRouter: (service: unknown) => express.Router }>({
      'router.ts': generateExpressRouter(spec).content,
    })
    const app = express()
    app.use(mod.createRouter({ listPets: async (query: unknown) => ({ query }) }))
    const server = app.listen(0)
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    try {
      const { port } = server.address() as AddressInfo
      const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`)).status
      expect(await get('/pets?status=adopted')).toBe(422)
      expect(await get('/pets?status=sold')).toBe(200)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('an empty enum reached through a $ref constrains nothing and adds no validation', async () => {
    const empty = listPetsSpec([query('status', ref('NoMembers'))])
    expect(generateRouter(empty).content).not.toContain('_qv')
    expect(generateExpressRouter(empty).content).not.toContain('_qv')
    expect((await call(empty, 'GET', '/pets?status=anything')).status).toBe(200)
  })

  it.each([
    ['Hono', generateRouter],
    ['Express', generateExpressRouter],
  ] as const)('%s output typechecks', (label, gen) => {
    assertNoTsDiagnostics(
      compileGeneratedFiles({
        'service.ts': generateService(spec).content,
        'router.ts': gen(spec).content,
        '_shared/errors.ts': emitSharedErrorsFile().content,
      }),
      `${label} $ref enum query param`
    )
  })
})

describe('effective operation parameters', () => {
  const quotedFilter = `pet's-\\"kind`
  const context = { contextType: 'unknown' }
  const bounded: OpenAPIV3_1.SchemaObject = {
    type: ['string', 'integer'],
    enum: ['auto', 'x', 0, 1, 2, 3, 10],
    minimum: 1,
    exclusiveMaximum: 3,
    minLength: 2,
  }
  // openapi-types models only object schemas, even for 3.1 documents.
  const booleanSchema = (value: boolean) => value as unknown as OpenAPIV3_1.SchemaObject
  const rank: OpenAPIV3_1.SchemaObject = { type: 'integer', enum: [1, 2] }
  const mixedDefaults = Object.entries({
    unsafe: 9007199254740992,
    safe: 7,
    exact: '9007199254740992',
  }).flatMap(([name, value]) => {
    const items: OpenAPIV3_1.SchemaObject = {
      type: ['string', 'integer'],
      enum: ['auto', 7, 9007199254740992, '9007199254740992'],
    }
    const array: OpenAPIV3_1.SchemaObject = { type: 'array', items, default: [value] }
    return [
      query(name, { ...items, default: value }),
      query(name + 'List', array),
      { ...query(name + 'Csv', array), explode: false },
    ]
  })
  const matrix = (
    operationId: string,
    schema: OpenAPIV3_1.SchemaObject
  ): OpenAPIV3_1.PathItemObject => ({
    parameters: [
      {
        in: 'path',
        name: 'id',
        required: true,
        style: 'matrix',
        explode: true,
        schema: schema as ParameterObject['schema'],
      },
    ],
    get: { operationId, responses: JSON_OK },
  })
  const paramRef = (name: string) => ({ $ref: `#/components/parameters/${name}` })
  const spec = withSchemas(
    makeSpec({
      '/context': {
        parameters: [query('optional', { type: 'string' })],
        get: { operationId: 'readContext', responses: JSON_OK },
      },
      '/roles/{role}': {
        parameters: [
          {
            in: 'path',
            name: 'role',
            required: true,
            schema: {
              type: ['string', 'object'],
              enum: ['admin'],
            } as unknown as ParameterObject['schema'],
          },
        ],
        get: { operationId: 'readRole', responses: JSON_OK },
      },
      '/composed/{id}': matrix('readComposed', {
        oneOf: [{ type: 'object', properties: { role: { type: 'string' } }, required: ['role'] }],
      }),
      '/recursive/{id}': matrix('readRecursive', ref('RecursiveShape')),
      '/branches/{id}': matrix('readBranches', {
        oneOf: [
          { ...ref('Shape'), type: 'string' },
          { ...ref('Shape'), type: 'object' },
        ],
      }),
      '/nested/{class}': {
        parameters: [
          { in: 'path', name: 'class', required: true, schema: { type: 'string' } },
          query('filter', { type: 'string' }),
          {
            ...query('filter[advanced]', {
              type: 'object',
              properties: { color: { type: 'string', enum: ['red'] } },
            }),
            style: 'deepObject',
            required: true,
          },
        ],
        get: { operationId: 'readNested', responses: JSON_OK },
      },
      '/extra/{id}': matrix('readExtra', { additionalProperties: { type: 'string' } }),
      '/empty/{id}': matrix('readEmpty', { type: 'string', enum: ['', 'abc'] }),
      '/nonempty/{id}': matrix('readNonempty', { type: 'string', minLength: 1 }),
      '/rules/{params}': {
        parameters: [
          { in: 'path', name: 'params', required: true, schema: { type: 'string' } },
          ...mixedDefaults,
          query('ids', { type: 'array', items: rank }),
          query('rank', rank),
          query('mode', { type: 'string', enum: ['old', 'new', 'x'], minLength: 2 }),
          query('numeric', { enum: [1, 2] }),
          query('mixedRank', { type: ['string', 'integer'], pattern: '^abc', minimum: 1 }),
          query('mixedRate', { type: ['string', 'number'], pattern: '^abc', maximum: 2 }),
          query('union', { type: ['string', 'boolean'], minLength: 3, pattern: '^abc' }),
          {
            ...query('hidden', { type: 'object', properties: { color: { type: 'string' } } }),
            style: 'deepObject',
          },
          query('price', { type: 'number' }),
          query('label', { type: 'string', enum: ['a'] }),
          query('label[]', { type: 'string', enum: ['b'] }),
          query('nullable', { type: ['string', 'null'], enum: ['abc', null] }),
          query('direct', { type: 'string', enum: ['old'] }),
          query('alias', { type: 'string', enum: ['old'] }),
          query('deny', booleanSchema(true)),
          query('blocked', ref('Allow')),
          {
            ...query('filter', {
              type: 'object',
              required: ['color'],
              properties: { color: { type: 'string' }, size: { type: 'string' } },
            }),
            style: 'deepObject',
          },
          {
            ...query('switches', { type: 'array', items: ref('Switch'), default: [true] }),
            explode: false,
          },
          { in: 'header', name: 'X-Tier', schema: ref('Switch') },
          { in: 'cookie', name: 'tier', schema: ref('Switch') },
        ],
        get: {
          operationId: 'readRules',
          parameters: [
            query('direct', booleanSchema(true)),
            query('alias', ref('Allow')),
            { ...query('hidden', ref('Deny')), style: 'deepObject' },
            { ...query('disabled', booleanSchema(false)), style: 'deepObject' },
            query('deny', booleanSchema(false)),
            query('blocked', ref('Deny')),
          ],
          responses: JSON_OK,
        },
      },
      '/matrix/{id}': {
        parameters: [
          {
            in: 'path',
            name: 'id',
            required: true,
            style: 'matrix',
            explode: true,
            schema: { type: 'object', properties: { role: { type: 'string' } } },
          },
        ],
        get: { operationId: 'readMatrix', responses: JSON_OK },
      },
      '/styles/{simple}/{matrix}/{label}': {
        parameters: (['simple', 'matrix', 'label'] as const).map((style) => ({
          in: 'path' as const,
          name: style,
          style,
          required: true,
          schema: { type: 'integer' as const },
        })),
        get: { operationId: 'readStyles', responses: JSON_OK },
      },
      '/pets/{id}/{rank}/{level}/{active}/{serial}': {
        parameters: [
          paramRef('companyId'),
          {
            in: 'path',
            name: 'serial',
            required: true,
            schema: { type: 'integer', format: 'int64' },
          },
          query('bounded', { ...bounded, default: 0 }),
          query('collision', { ...bounded, enum: ['auto', '0', 0], minLength: 1, default: 0 }),
          ...Object.entries({
            unsafeCsv: [9007199254740992],
            safeCsv: [42],
            exactCsv: ['9007199254740993'],
          }).map(([name, values]) => ({
            ...query(name, { type: 'array', items: { type: 'integer' }, default: values }),
            explode: false,
          })),
          query('unsafe', { type: 'integer', default: 9007199254740992 }),
          query('unsafeList', {
            type: 'array',
            items: { type: 'integer' },
            default: [9007199254740992],
          }),
          {
            ...query('overflow', { type: 'array', items: { type: 'number' }, default: ['1e999'] }),
            explode: false,
          },
          ...[true, false].flatMap((explode) => {
            const name = explode ? 'repeated' : 'delimited'
            const array = { type: 'array', items: ref('Bounded') } as const
            return [
              { ...query(name, { ...array, default: ['auto', 2] }), explode },
              { ...query(name + 'Invalid', { ...array, default: ['auto', 0] }), explode },
              { ...query(name + 'Mismatch', { ...array, default: ['auto', '2'] }), explode },
            ]
          }),
          query('offsets', { type: 'array', items: ref('Start') }),
          query('choice', { type: ['string', 'number'], enum: ['auto', 1, true], default: true }),
          query('countChoice', {
            type: ['string', 'integer'],
            enum: ['auto', 1, 1.5],
            default: 1.5,
          }),
          query('pages', { type: 'array', items: { type: 'integer' }, default: [2] }),
          {
            ...query('serials', {
              type: 'array',
              items: { type: 'integer', maximum: 9007199254740992 },
              default: ['9007199254740993'],
            }),
            explode: false,
          },
          paramRef('missingSchema'),
          paramRef('list'),
          { in: 'path', name: 'active', required: true, schema: ref('Flag') },
          query('mail', { type: 'string', format: 'email', default: 'a@b.c' }),
          query('bits', ref('FlagList')),
          query('start', ref('Start')),
          query('end', ref('End')),
          query('window', ref('Level')),
          query('owner', { ...ref('PetId'), default: 'bad' }),
          {
            ...query('badScores', { type: 'array', items: ref('Score'), default: ['invalid'] }),
            explode: false,
          },
          { in: 'header', name: 'X-Score', schema: ref('Score') },
          { in: 'cookie', name: 'score', schema: ref('Score') },
          { in: 'path', name: 'rank', required: true, schema: ref('NullableRank') },
          { in: 'path', name: 'level', required: true, schema: ref('Level') },
          { ...query('plain', { type: 'integer' }), required: true },
          query('mode', { enum: ['auto', 1, null], default: 1 }),
          query("user's-flags", ref('FlagList')),
          query('enabled', ref('Enabled')),
          query('names', ref('Labels')),
          { ...query('counts', { type: 'array', items: { type: 'integer' } }), explode: false },
          query('codes', { type: 'array', items: ref('code.v2-id') }),
          {
            ...query(quotedFilter, { type: 'object', properties: { tag: { type: 'string' } } }),
            style: 'deepObject',
          },
          query('scores', { type: 'array', items: ref('Score') }),
          query('uuids', { type: 'array', items: ref('PetId') }),
          query('multi', { type: ['string', 'number', 'null'], enum: [1, 2, null] }),
          {
            ...query('ranks', {
              type: 'array',
              items: { type: 'integer', enum: [4, 5] },
              default: ['3'],
            }),
            explode: false,
          },
          query('levels', { type: 'array', items: ref('Level') }),
          query('absent', { type: 'string', enum: [null] }),
          {
            ...query('filter', {
              type: ['object', 'null'],
              properties: { color: { type: 'string', enum: ['blue', 'red'] } },
            }),
            style: 'deepObject',
          },
          query('limit', { type: 'string', enum: ['old'] }),
          query('flag[]', { type: 'boolean' }),
          query('flags[]', ref('Flags')),
          { ...query('toggles[]', ref('Flags')), explode: false },
          { ...query('labels', ref('Labels')), style: 'pipeDelimited' },
          query('tier', ref('Tier')),
          { in: 'header', name: 'X-Tier', required: true, schema: ref('Tier') },
          { in: 'cookie', name: 'tier', required: true, schema: ref('Tier') },
        ],
        get: {
          operationId: 'getPet',
          parameters: [
            paramRef('page_size'),
            paramRef('broken'),
            {
              ...query('filter', {
                type: 'object',
                properties: { color: { type: 'string', pattern: '[' } },
              }),
              style: 'deepObject',
            },
            query('names[]', ref('Labels')),
            { name: 'plain', in: 'query' },
            query('tier', { type: 'string', enum: 'bad' } as unknown as OpenAPIV3_1.SchemaObject),
            query('flags[]', { type: 'array', properties: {}, items: ref('Missing') }),
            query('tier', ref('Missing')),
            query('tier', ref('CycleA')),
            query('tier', {
              type: 'integer',
              exclusiveMinimum: 'bad',
            } as unknown as OpenAPIV3_1.SchemaObject),
            query('tier', { type: 'string', pattern: '[' }),
            query('tier', {
              type: 'string',
              minLength: 'bad',
            } as unknown as OpenAPIV3_1.SchemaObject),
          ],
          responses: JSON_OK,
        },
      },
    }),
    {
      Shape: {},
      RecursiveShape: { anyOf: [ref('RecursiveShape'), { type: 'object' }] },
      Allow: booleanSchema(true),
      Deny: booleanSchema(false),
      Switch: { type: 'boolean', default: true, minLength: 5, format: 'uuid', pattern: '^x' },
      Bounded: bounded,
      'code.v2-id': { type: 'integer', enum: [0, 2] },
      Tier: {
        type: ['string', 'null'],
        enum: ['ok', 'x', 'no', '1x', 1, null],
        default: 'x',
        minLength: 2,
        maxLength: 3,
        pattern: '^o',
      },
      Limit: { type: ['integer', 'null'], enum: [0, 1, 2, 'other', null], default: 2 },
      Flags: { type: 'array', items: ref('Flag'), default: [false] },
      Enabled: { type: ['boolean', 'null'], enum: [true, null], default: false },
      Flag: { type: 'boolean' },
      FlagList: { type: ['array', 'null'], items: ref('Flag') },
      Level: {
        type: 'integer',
        minimum: 3,
        exclusiveMinimum: true,
        maximum: 5,
        exclusiveMaximum: true,
        default: 3,
      } as unknown as OpenAPIV3_1.SchemaObject,
      Start: { type: 'string', format: 'date-time', default: '2025-02-28T12:00:00+01:00' },
      End: { type: 'string', format: 'date-time', default: '2025-02-30T12:00:00+01:00' },
      Score: { type: 'integer', minimum: 1, default: 2 },
      NullableRank: { type: ['integer', 'null'], enum: [1, 2, null], maximum: 1 },
      Labels: { type: 'array', items: ref('Label') },
      Label: { type: 'string', enum: ['a', 'aa', 'bb', 'cc'], minLength: 2, pattern: '^[ab]' },
    }
  )
  spec.components!.parameters = {
    'pet-id': { in: 'path', name: 'id', required: true, schema: ref('PetId') },
    CompanyId: query('wrongCase', { type: 'string' }),
    companyId: { in: 'path', name: 'id', required: true, schema: ref('PetId') },
    PetId: query('wrong', { type: 'string' }),
    page_size: query('limit', ref('Limit')),
    list: query('list', { type: 'array' } as OpenAPIV3_1.SchemaObject),
    missingSchema: { in: 'query', name: 'missing', required: true, schema: ref('Missing') },
    broken: { name: 'tier', in: 'query' },
  }
  it('only reads exact own parameter targets, skipping malformed entries and cycles', () => {
    const bad = query('tier', { type: 'string' })
    const params = Object.assign(
      Object.create({ Inherited: query('bad', { type: 'string' }) }),
      spec.components!.parameters,
      {
        Null: null,
        Array: [],
        Primitive: 3,
        Empty: {},
        BadStyle: { ...bad, style: 'bogus' },
        BadPath: { name: 'id', in: 'path', required: false, schema: { type: 'string' } },
        BadRequired: { ...bad, required: 'true' },
        BadType: { ...bad, schema: { type: 42 } },
        BadRef: { ...bad, schema: { $ref: null } },
        Wrong: { in: 'query', name: 2 },
        Loop: paramRef('Loop'),
      }
    )
    const malformed = { ...spec, components: { parameters: params } }
    expect(resolveParam(paramRef('pet-id'), malformed)?.name).toBe('id')
    expect(resolveParam(paramRef('companyId'), malformed)?.name).toBe('id')
    for (const entry of [
      ...Object.keys(params)
        .filter((k) => !Object.hasOwn(spec.components!.parameters!, k))
        .map(paramRef),
      ...['broken', 'Inherited', 'toString', 'petId'].map(paramRef),
      { $ref: '#/components/schemas/PetId' },
      { $ref: 'ext.yaml#/components/parameters/PetId' },
      { $ref: null },
      { in: 'header' },
      { in: 'cookie', name: '' },
    ]) {
      expect(resolveParam(entry as ParameterObject, malformed)).toBeUndefined()
    }
  })
  it('validates the inherited companyId path UUID without resolving CompanyId', async () => {
    const doc = makeSpec({
      '/pets/{id}': {
        parameters: [paramRef('companyId')],
        get: { operationId: 'getPet', responses: JSON_OK },
      },
    })
    doc.components = spec.components
    expect((await call(doc, 'GET', '/pets/bad')).status).toBe(400)
    expect((await call(doc, 'GET', '/pets/' + PET_ID)).body).toMatchObject({
      params: { id: PET_ID },
    })
  })
  it('uses the exact companyId component for a query next to malformed entries', async () => {
    const doc = listPetsSpec([
      null,
      false,
      1,
      [],
      paramRef('companyId'),
    ] as unknown as ParameterObject[])
    doc.components!.parameters = {
      companyId: query('companyId', ref('PetId')),
      CompanyId: query('wrong', { type: 'string' }),
    }
    expect((await call(doc, 'GET', '/pets?companyId=bad')).status).toBe(400)
    expect((await call(doc, 'GET', '/pets?companyId=' + PET_ID)).body).toEqual({
      query: { companyId: PET_ID },
    })
  })
  it('bounds path classification by distinct components in a shared schema graph', () => {
    const nodes: Record<string, OpenAPIV3_1.SchemaObject> = { N30: { type: 'string' } }
    for (let i = 0; i < 30; i++)
      nodes['N' + i] = { anyOf: [ref('N' + (i + 1)), ref('N' + (i + 1))] }
    const doc = withLookupBudget(
      withSchemas(makeSpec({ '/graph/{id}': matrix('readGraph', ref('N0')) }), nodes)
    )
    for (const generate of [generateRouter, generateExpressRouter, generateFastifyRouter])
      expect(generate(doc).content).toContain(';id=')
  })
  it('compiles a standalone Express scalar colliding with a bracket-named deepObject', () => {
    const path = '/nested/{class}'
    const doc = makeSpec({ [path]: spec.paths![path]! })
    assertNoTsDiagnostics(
      compileGeneratedFiles({
        'router.ts': generateExpressRouter(doc).content,
        'service.ts': generateService(doc).content,
        '_shared/errors.ts': emitSharedErrorsFile().content,
      }),
      'Express literal deepObject keys'
    )
  })
  it('respects exclusive enum bounds from 3.0', async () => {
    const spec = {
      ...listPetsSpec([
        query('size', {
          type: 'integer',
          enum: [1, 2],
          minimum: 1,
          exclusiveMinimum: true,
        } as unknown as OpenAPIV3_1.SchemaObject),
      ]),
      openapi: '3.0.3',
    }
    expect((await call(spec, 'GET', '/pets?size=1')).status).toBe(400)
    expect((await call(spec, 'GET', '/pets?size=2')).status).toBe(200)
  })
  it('does not emit malformed item constraints or abort other operations', () => {
    const malformed = listPetsSpec([
      query('tags', {
        type: 'array',
        items: { type: 'string', minLength: 'bad', pattern: '[' },
      } as unknown as OpenAPIV3_1.SchemaObject),
    ])
    for (const generate of [generateRouter, generateExpressRouter, generateFastifyRouter]) {
      expect(generate(malformed).content).toContain('z.array(z.string())')
    }
  })
  it.each([
    ['Hono', generateRouter],
    ['Express', generateExpressRouter],
    ['Fastify', generateFastifyRouter],
  ] as const)('%s compiles inherited parameters with operation overrides', (name, generate) => {
    const service =
      name === 'Fastify'
        ? generateFastifyTypedService(spec, SERVICE_OPTIONS)
        : generateService(spec, context)
    expect(service.content).not.toMatch(/tier\?: [^;}]*"1"/)
    expect(service.content).toContain('mode: "auto" | "1"')
    expect(generate(spec).content.match(/\.default\("2"\)/g)).toHaveLength(2)
    expect(service.content).toContain('filter?: { color: string; size?: string }')
    expect(service.content).toContain('limit: number')
    expect(service.content).toContain('flags: boolean[]')
    expect(service.content).toMatch(/choice\?: "auto" \| "1"[;} ]/)
    expect(service.content).not.toContain('"1" | "true"')
    assertNoTsDiagnostics(
      compileGeneratedFiles({
        'service.ts': service.content,
        'router.ts':
          name === 'Fastify'
            ? generateFastifyRouter(spec).content
            : generate(spec, context).content,
        '_shared/errors.ts': emitSharedErrorsFile().content,
      }),
      name
    )
  })
  const serial = '9007199254740992'
  const url = `/pets/${PET_ID}/1/4/true/${serial}?labels=aa%7Cbb&tier=ok&plain=42&list=b`
  const service = {
    readContext: async (params: unknown, ctx: { req?: { method: string }; method?: string }) => ({
      params,
      method: ctx.req?.method ?? ctx.method,
    }),
    readNested: async (kind: string, query: object) => ({ kind, ...query }),
    readRecursive: async (id: string) => ({ id }),
    readBranches: async (id: string) => ({ id }),
    readComposed: async (id: string) => ({ id }),
    readExtra: async (id: string) => ({ id }),
    readEmpty: async (id: string) => ({ id }),
    readNonempty: async (id: string) => ({ id }),
    readRules: async (path: string, query: object) => ({ path, ...query }),
    readRole: async (role: string) => ({ role }),
    readMatrix: async (id: string) => ({ id }),
    readStyles: async (simple: string, matrix: string, label: string) => ({
      simple,
      matrix,
      label,
    }),
    getPet: async (
      _id: string,
      _rank: string,
      _level: string,
      _active: string,
      serial: string,
      query: object
    ) => ({ ...query, serial }),
  }
  type Get = (path: string, header?: string, cookie?: string) => Promise<Response>
  async function checkRules(get: Get, invalid: number) {
    const rules = '/rules/test'
    const request = (suffix: string) => get(rules + suffix, '', '')
    expect.soft((await get(rules, 'true', 'true')).status).toBe(200)
    expect.soft((await get(rules, 'bad', 'true')).status).toBe(invalid)
    expect.soft((await get(rules, 'true', 'bad')).status).toBe(422)
    expect.soft(await (await request('')).json()).toEqual({
      path: 'test',
      safe: '7',
      safeList: ['7'],
      safeCsv: ['7'],
      exact: '9007199254740992',
      exactList: ['9007199254740992'],
      exactCsv: ['9007199254740992'],
      switches: ['true'],
    })
    expect
      .soft(await (await request('?rank=10e-1&ids=0.2e1&ids=1.0')).json())
      .toMatchObject({ rank: 1, ids: [2, 1] })
    expect
      .soft(
        await (
          await request(
            '?rank=1.0&ids=1&ids=2.0&filter[color]=red&direct=new&alias=new&switches=true,false&numeric=2&nullable=abc'
          )
        ).json()
      )
      .toMatchObject({
        rank: 1,
        ids: [1, 2],
        filter: { color: 'red' },
        direct: 'new',
        alias: 'new',
        switches: ['true', 'false'],
        numeric: 2,
        nullable: 'abc',
      })
    for (const q of [
      'disabled[color]=red',
      'hidden[color]=red',
      'hidden=yes',
      'mixedRank=xyz',
      'mixedRank=1.5',
      'mixedRank=0',
      'mixedRate=2.1',
      'mixedRate=1e999',
      'union=x',
      'union=xxx',
      'rank=1.0000000000000001',
      'ids=1&ids=1.0000000000000001',
      'rank=10000000000000001e-16',
      'filter[size]=large',
      'deny=yes',
      'blocked=yes',
      'switches=yes',
      'mode=x',
      'nullable=null',
      'numeric=3',
    ]) {
      expect.soft((await request('?' + q)).status, q).toBe(invalid)
    }
    for (const path of [
      '/recursive/;role=admin',
      '/branches/;role=admin',
      '/composed/;role=admin',
      '/extra/;role=admin',
      '/empty/;id',
      '/empty/;id=abc',
    ])
      expect.soft(await (await get(path)).json(), path).toEqual({ id: path.split('/').pop() })
    for (const path of ['/nonempty/;id', '/empty/;other', '/empty/;id=bad'])
      expect.soft((await get(path)).status, path).toBe(invalid)
  }
  async function check(get: Get, invalid: number) {
    expect
      .soft(await (await get('/rules/test?mixedRank=42&mixedRate=1.5', '', '')).json())
      .toMatchObject({ mixedRank: '42', mixedRate: '1.5' })
    expect.soft((await get('/rules/test?mixedRank=abc', '', '')).status).toBe(200)
    expect.soft((await get('/nested/toys')).status).toBe(invalid)
    expect
      .soft(await (await get('/nested/toys?filter=basic&filter[advanced][color]=red')).json())
      .toEqual({ kind: 'toys', filter: 'basic', filterAdvanced: { color: 'red' } })
    for (const value of ['abc', 'true', 'false'])
      expect.soft((await get('/rules/test?union=' + value, '', '')).status, value).toBe(200)
    expect.soft((await get(url.replace('plain=42', 'plain=0'))).status).toBe(200)
    await checkRules(get, invalid)
    expect.soft(await (await get(url)).json()).toEqual({
      safeCsv: ['42'],
      exactCsv: ['9007199254740993'],
      repeated: ['auto', '2'],
      delimited: ['auto', '2'],
      labels: ['aa', 'bb'],
      plain: 42,
      start: '2025-02-28T12:00:00+01:00',
      list: ['b'],
      mode: '1',
      toggles: ['false'],
      tier: 'ok',
      filter: {},
      petsKind: {},
      pages: [2],
      serial,
      limit: 2,
      flags: [false],
    })
    expect
      .soft(await (await get(url + '&bounded=1&repeated=1&repeated=auto&delimited=1,auto')).json())
      .toMatchObject({ bounded: '1', repeated: ['1', 'auto'], delimited: ['1', 'auto'] })
    expect
      .soft(await (await get(url + '&unsafeCsv=9007199254740993')).json())
      .toMatchObject({ unsafeCsv: ['9007199254740993'] })
    if (invalid === 422)
      expect(await (await get('/context?optional=yes')).json()).toEqual({
        params: { optional: 'yes' },
        method: 'GET',
      })
    expect(await (await get('/roles/admin')).json()).toEqual({ role: 'admin' })
    expect(await (await get('/matrix/;role=admin')).json()).toEqual({ id: ';role=admin' })
    expect
      .soft(await (await get('/styles/42/;matrix=42/.42')).json())
      .toEqual({ simple: '42', matrix: ';matrix=42', label: '.42' })
    const time = '2025-02-28T12:00:00+01:00'
    const offset = encodeURIComponent(time)
    expect(
      await (
        await get(
          url + '&start=' + offset + '&offsets=' + offset + '&choice=auto&serials=' + serial
        )
      ).json()
    ).toMatchObject({ start: time, offsets: [time], choice: 'auto', serials: [serial] })
    expect(await (await get(url + '&choice=1')).json()).toMatchObject({ choice: '1' })
    const key = encodeURIComponent(quotedFilter)
    expect(await (await get(url + '&' + key + '[tag]=ok&codes=0&codes=2')).json()).toMatchObject({
      petsKind: { tag: 'ok' },
      codes: [0, 2],
    })
    expect(await (await get(url + '&flags=true')).json()).toMatchObject({ flags: [false] })
    expect(await (await get(url + '&names[]=aa&names=bb')).json()).toMatchObject({
      names: ['bb'],
      names_2: ['aa'],
    })
    expect((await get(url.replace('&tier=ok', ''))).status).toBe(200)
    expect((await get(url + '&filter[color]=red&window=4')).status).toBe(200)
    const flags = await get(
      url + '&flag[]=true&flags[]=true&flags[]=false&limit=1&toggles[]=false,true'
    )
    expect
      .soft(await flags.json())
      .toMatchObject({ flag: true, toggles: ['false', 'true'], flags: [true, false], limit: 1 })
    for (const path of [
      '/roles/guest',
      '/styles/no/;matrix=42/.42',
      '/styles/42/;matrix=no/.42',
      '/styles/42/;matrix=42/.no',
      url.replace(PET_ID, 'bad'),
      url.replace('/1/', '/3/'),
      url.replace('/1/', '/2/'),
      url.replace('/4/', '/6/'),
      url.replace('/true/', '/yes/'),
      url.replace(serial, '1.5'),
      url + '&serials=9007199254740993',
      url + '&bounded=0',
      url + '&bounded=10',
      url + '&bounded=x',
      url + '&unsafe=' + serial,
      url + '&unsafeList=' + serial,
      url + '&overflow=1e999',
      url + '&repeated=auto&repeated=0',
      url + '&delimited=auto,3',
      url + '&choice=true',
      url + '&countChoice=1.5',
      url + '&offsets=2025-02-30T12:00:00%2B01:00',
      url + '&codes=2&codes=3',
      url + '&codes=',
      url + '&levels=6',
      url + '&levels=3',
      url + '&window=5',
      url.replace('/4/', '/0x4/'),
      url.replace('/4/', '/%20/'),
      url + '&end=2025-02-30T12:00:00Z',
      url + '&absent=anything',
      url + '&filter[color]=green',
      url.replace('aa%', 'a%'),
      url + '&names=a',
      url + '&names=cc',
      url + '&flags[]=true&flags[]=yes',
      url + '&toggles[]=true,no',
      url + '&toggles[]=true&toggles[]=bad',
      url + '&limit=',
      url + '&limit=%20',
      url + '&limit=3',
      url + '&scores=-1',
      url + '&scores=1.5',
      url + '&scores=1.0000000000000001',
      url.replace('plain=42', 'plain='),
      url.replace('plain=42', 'plain=%20'),
      url + '&scores=',
      url.replace('plain=42', 'plain=42.0000000000000001'),
      url + '&counts=1,bogus',
      url + '&uuids=bad',
      url.replace('&plain=42', ''),
      url + '&multi=other',
      url + '&enabled=false',
      url + '&mode=other',
      url.replace('tier=ok', 'tier=no'),
      url.replace('tier=ok', 'tier=oh'),
    ]) {
      expect.soft((await get(path)).status, path).toBe(invalid)
    }
    expect((await get(url, 'bad')).status).toBe(invalid)
    expect((await get(url, 'ok', 'bad')).status).toBe(422)
  }
  it('validates inherited Hono inputs', async () => {
    const mod = await loadGeneratedModule<{ createRouter: (s: unknown) => import('hono').Hono }>({
      'router.ts': generateRouter(spec, context).content,
    })
    const app = mod.createRouter(service)
    await check(
      async (path, header = 'ok', cookie = 'ok') =>
        app.request(path, {
          headers: header ? { 'X-Tier': header, cookie: `tier=${cookie}` } : {},
        }),
      422
    )
  })
  it.each(['simple', 'extended'])(
    'validates inherited Express inputs with %s parsing',
    async (parser) => {
      const mod = await loadGeneratedModule<{ createRouter: (s: unknown) => express.Router }>({
        'router.ts': generateExpressRouter(spec, context).content,
      })
      const app = express().set('query parser', parser)
      const ownKeys = listPetsSpec([
        query('toString', { type: 'array', items: { type: 'string' }, default: ['fallback'] }),
        query('valueOf', { type: 'array', items: { type: 'string' } }),
      ])
      const own = await loadGeneratedModule<{ createRouter: (s: unknown) => express.Router }>({
        'router.ts': generateExpressRouter(ownKeys).content,
      })
      app.use(own.createRouter({ listPets: async (q: unknown) => q }))
      app.use((req, _res, next) => {
        req.url = req.url
          .replace('ids=1&mode=old', 'ids=2&mode=new')
          .replace('ids=2&mode=old', 'ids=3&mode=new')
        req.cookies = { tier: req.headers.cookie?.slice(5) }
        next()
      })
      const readNested = vi.fn(service.readNested)
      app.use(mod.createRouter({ ...service, readNested }))
      const server = app.listen(0, '127.0.0.1')
      try {
        await new Promise<void>((r) => server.once('listening', r))
        const { port } = server.address() as AddressInfo
        const get = (path: string, header = 'ok', cookie = 'ok') =>
          fetch(`http://127.0.0.1:${port}${path}`, {
            headers: header ? { 'X-Tier': header, cookie: 'tier=' + cookie } : {},
          })
        const key = '/nested/toys?filter[advanced][color]='
        for (const pair of [
          ['bad', 'red'],
          ['red', 'bad'],
        ])
          expect.soft((await get(key + pair.join('&filter[advanced][color]='))).status).toBe(422)
        expect.soft(readNested).not.toHaveBeenCalled()
        expect((await get(key + 'red')).status).toBe(200)
        expect(readNested).toHaveBeenCalledTimes(1)
        const rewritten = (suffix: string) => get('/rules/test?' + suffix, '', '')
        expect(
          await (await rewritten('label=a&label[]=b&ids[]=1&ids=2&ids[]=1')).json()
        ).toMatchObject({ label: 'a', label_2: 'b', ids: [1, 2, 1] })
        expect
          .soft(await (await rewritten('ids=1&mode=old')).json())
          .toMatchObject({ ids: [2], mode: 'new' })
        expect.soft((await rewritten('ids=2&mode=old')).status).toBe(422)
        if (parser === 'extended') {
          expect((await rewritten('price[]=1')).status).toBe(422)
          for (const key of ['mode[]', 'mode[0]', 'mode[nested]'])
            expect.soft((await rewritten(key + '=old')).status, key).toBe(422)
        }
        expect(await (await get('/pets')).json()).toEqual({ toString: ['fallback'] })
        expect(await (await get('/pets?toString=ok')).json()).toEqual({ toString: ['ok'] })
        if (parser === 'extended') expect((await get('/pets?toString[foo]=bad')).status).toBe(422)
        expect(await (await get(url + '&scores[]=1&scores[]=2')).json()).toMatchObject({
          scores: [1, 2],
        })
        if (parser === 'extended') {
          expect.soft((await get(url + '&scores[foo]=bad')).status).toBe(422)
          expect.soft((await get(url + '&pages[foo]=bad')).status).toBe(422)
          expect(await (await get(url + '&scores[1]=2&scores[0]=1')).json()).toMatchObject({
            scores: [1, 2],
          })
        }
        expect((await get(url + '&enabled=true&enabled=invalid')).status).toBe(422)
        expect((await get(url + '&bits=true&bits=false&bits[]=invalid')).status).toBe(422)
        await check(get, 422)
      } finally {
        await new Promise<void>((r) => server.close(() => r()))
      }
    }
  )
  it('validates inherited Fastify inputs', async () => {
    const mod = await loadGeneratedModule<RouterModule>({
      'router.ts': generateFastifyRouter(spec).content,
    })
    const app = Fastify()
    app.addHook('onRequest', async (req) => {
      Object.assign(req, { cookies: { tier: req.headers.cookie?.slice(5) } })
    })
    try {
      await app.register(
        mod.createRouter({
          readNested: async (input: { params: { class: string }; query: object }) => ({
            kind: input.params.class,
            ...input.query,
          }),
          readRecursive: async (input: { params: object }) => input.params,
          readBranches: async (input: { params: object }) => input.params,
          readComposed: async (input: { params: object }) => input.params,
          readExtra: async (input: { params: object }) => input.params,
          readEmpty: async (input: { params: object }) => input.params,
          readNonempty: async (input: { params: object }) => input.params,
          readRules: async (input: {
            params: { params: string }
            query: object
            headers: Record<string, string>
            cookies: Record<string, string>
          }) => {
            expect(input.headers['x-tier']).toBe('true')
            expect(input.cookies.tier).toBe('true')
            return { path: input.params.params, ...input.query }
          },
          readRole: async (input: { params: object }) => input.params,
          readMatrix: async (input: { params: object }) => input.params,
          readStyles: async (input: { params: object }) => input.params,
          getPet: async (input: {
            query: object
            params: { serial: string }
            headers: Record<string, string>
            cookies: Record<string, string>
          }) => {
            expect(input.headers['x-score']).toBe('2')
            expect(input.cookies.score).toBe('2')
            return { ...input.query, serial: input.params.serial }
          },
        })
      )
      await check(async (path, header = 'ok', cookie = 'ok') => {
        const res = await app.inject({
          method: 'GET',
          url: path,
          headers: header ? { 'X-Tier': header, cookie: `tier=${cookie}` } : {},
        })
        return new Response(res.body, { status: res.statusCode })
      }, 400)
    } finally {
      await app.close()
    }
  })
})

describe('exclusive numeric bounds', () => {
  it('does not let an omitted input bypass an exclusive bound via a default', async () => {
    const score = { type: 'number' as const, exclusiveMinimum: 0, default: 0 }
    const spec = withSchemas(listPetsSpec([query('score', ref('Score'))]), { Score: score })
    const { ScoreSchema } = await loadGeneratedModule<{
      ScoreSchema: { safeParse(value: unknown): { success: boolean } }
    }>({ 'schemas.ts': generateZodSchemas(spec).content }, 'schemas.ts')
    expect(ScoreSchema.safeParse(undefined).success).toBe(false)
    // As with other incompatible parameter defaults, omit rather than forward it.
    expect(await call(spec, 'GET', '/pets')).toEqual({ status: 200, body: { query: {} } })
    expect((await call(spec, 'GET', '/pets?score=0')).status).toBe(400)
    expect((await call(spec, 'GET', '/pets?score=1')).status).toBe(200)
  })

  it.each([
    {
      version: '3.1.0',
      bounds: { minimum: -1, maximum: 2, exclusiveMinimum: 0, exclusiveMaximum: 3 },
      accepted: [1, 2],
    },
    {
      version: '3.1.0',
      bounds: { minimum: -2, maximum: 1, exclusiveMinimum: -3, exclusiveMaximum: 0 },
      accepted: [-2, -1],
    },
    {
      version: '3.0.3',
      bounds: { minimum: 0, maximum: 2, exclusiveMinimum: true, exclusiveMaximum: false },
      accepted: [1, 2],
    },
    {
      version: '3.0.3',
      bounds: { minimum: -2, maximum: 0, exclusiveMinimum: false, exclusiveMaximum: true },
      accepted: [-2, -1],
    },
  ])(
    'executes $version component and inline response validators for $bounds',
    async ({ version, bounds, accepted }) => {
      const schema = { type: 'number' as const, ...bounds }
      const spec = { ...makeSpec({}), openapi: version, components: { schemas: { Score: schema } } }
      type Validator = { safeParse(value: number): { success: boolean } }
      const { ScoreSchema, response } = await loadGeneratedModule<{
        ScoreSchema: Validator
        response: Validator
      }>(
        {
          'schemas.ts':
            generateZodSchemas(spec).content +
            `\nexport const response = ${synthesizeResponseSchemaExpr(schema)}`,
        },
        'schemas.ts'
      )
      for (const validator of [ScoreSchema, response]) {
        expect([-3, -2, -1, 0, 1, 2, 3].filter((n) => validator.safeParse(n).success)).toEqual(
          accepted
        )
      }
    }
  )

  it('retains resolved component array and deepObject contracts', async () => {
    const spec = withSchemas(
      listPetsSpec([
        query('tags', ref('Tags')),
        { ...query('filter', ref('Filter')), style: 'deepObject' },
      ]),
      {
        Tags: { type: 'array', items: { type: 'string' } },
        Filter: { type: 'object', properties: { tag: { type: 'string' } } },
      }
    )
    expect(await call(spec, 'GET', '/pets?tags=cat&filter[tag]=dog')).toEqual({
      status: 200,
      body: { query: { tags: ['cat'], filter: { tag: 'dog' } } },
    })
  })

  it('validates repeated values when the array itself is a component reference', async () => {
    const spec = withSchemas(listPetsSpec([query('scores', ref('Scores'))]), {
      Scores: { type: 'array', items: { type: 'number', exclusiveMinimum: 0 } },
    })
    expect(await call(spec, 'GET', '/pets?scores=1&scores=2')).toEqual({
      status: 200,
      body: { query: { scores: [1, 2] } },
    })
    expect((await call(spec, 'GET', '/pets?scores=1&scores=0')).status).toBe(400)
    for (const generate of [generateRouter, generateExpressRouter]) {
      expect(generate(spec).content).toContain('z.array(z.coerce.number().gt(0))')
    }
  })

  it('checks each repeated, delimited and deepObject numeric value', async () => {
    const item = { type: 'number' as const, exclusiveMinimum: 0 }
    const spec = listPetsSpec([
      query('scores', { type: 'array', items: item }),
      { ...query('csv', { type: 'array', items: ref('Score') }), explode: false },
      { ...query('filter', ref('Filter')), style: 'deepObject' },
    ])
    spec.components = {
      schemas: { Score: item, Filter: { type: 'object', properties: { 'min-score': item } } },
    }
    assertNoTsDiagnostics(compileFastify(spec), 'bounded numeric collection params')
    for (const qs of ['scores=1&scores=0', 'csv=1,0', 'filter[min-score]=0']) {
      expect((await call(spec, 'GET', '/pets?' + qs)).status).toBe(400)
    }
    expect(
      (await call(spec, 'GET', '/pets?scores=1&scores=2&csv=1,2&filter[min-score]=1')).body
    ).toEqual({ query: { scores: [1, 2], csv: ['1', '2'], filter: { 'min-score': 1 } } })
    for (const generate of [generateRouter, generateExpressRouter]) {
      expect(generate(spec).content).toContain('"min-score": z.coerce.number().gt(0)')
      expect(generate(spec).content.match(/z\.(?:coerce\.)?number\(\)\.gt\(0\)/g)).toHaveLength(3)
    }
  })

  it('enforces simultaneous 3.1 bounds through numeric parameter references', async () => {
    const spec = withSchemas(listPetsSpec([query('score', ref('Score'))]), {
      Score: { type: 'number', minimum: -1, exclusiveMinimum: 0, maximum: 2, exclusiveMaximum: 3 },
    })
    expect((await call(spec, 'GET', '/pets?score=0')).status).toBe(400)
    expect((await call(spec, 'GET', '/pets?score=3')).status).toBe(400)
    expect((await call(spec, 'GET', '/pets?score=2')).body).toEqual({ query: { score: 2 } })
    assertNoTsDiagnostics(compileFastify(spec), 'bounded numeric query reference')
  })

  it('validates 3.0 query and path bounds without converting path strings in the service', async () => {
    const schema = {
      type: 'integer' as const,
      minimum: 0,
      maximum: 2,
      exclusiveMinimum: true,
      exclusiveMaximum: false,
    }
    const spec = makeSpec({
      '/pets/{score}': {
        get: {
          operationId: 'getPet',
          parameters: [
            { name: 'score', in: 'path', required: true, schema },
            query('limit', schema),
          ],
          responses: JSON_OK,
        },
      },
    })
    spec.openapi = '3.0.3'
    assertNoTsDiagnostics(compileFastify(spec), 'bounded numeric path and query')
    const mod = await loadGeneratedModule<{
      createRouter(service: unknown): { request(url: string): Promise<Response> }
    }>({ 'router.ts': generateRouter(spec).content })
    const app = mod.createRouter(echoService)
    for (const url of ['/pets/0?limit=1', '/pets/1?limit=0', '/pets/1?limit=3']) {
      expect((await app.request(url)).status).toBe(422)
      expect((await call(spec, 'GET', url)).status).toBe(400)
    }
    const url = '/pets/2?limit=2'
    expect((await app.request(url)).status).toBe(200)
    expect(await call(spec, 'GET', url)).toEqual({
      status: 200,
      body: { params: { score: '2' }, query: { limit: 2 } },
    })
    expect(generateExpressRouter(spec).content).toContain('n > 0')
    expect(generateExpressRouter(spec).content).toContain('.max(2).gt(0).int()')
  })
})

describe('bounded reference chains and mixed deepObject queries', () => {
  const score = { ...ref('Alias'), exclusiveMinimum: 0, exclusiveMaximum: 10 }
  const spec = withSchemas(
    makeSpec({
      '/pets/{id}': {
        get: {
          operationId: 'getPet',
          responses: JSON_OK,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: score },
            query('score', score),
            query('scores', { type: 'array', items: score }),
            { ...query('csv', { type: 'array', items: score }), explode: false },
            { ...query('filter', ref('Filter')), style: 'deepObject' },
            { ...query('params', ref('Filter')), style: 'deepObject' },
          ],
        },
      },
    }),
    {
      Score: { type: 'number', exclusiveMinimum: 5, exclusiveMaximum: 9 },
      Alias: { ...ref('Score'), exclusiveMinimum: 2, exclusiveMaximum: 8 },
      Enabled: { type: 'boolean' },
      Tags: { type: 'array', items: { type: 'string' } },
      Status: { type: ['string', 'null'], enum: ['open', 'closed', null] },
      Filter: {
        type: 'object',
        properties: {
          score,
          active: ref('Enabled'),
          labels: ref('Tags'),
          state: ref('Status'),
          enabled: { type: 'boolean' },
          tags: { type: 'array', items: { type: 'string' } },
          status: { type: 'string', enum: ['open', 'closed'] },
        },
      },
    }
  )

  it('intersects inclusive assertions too and ignores 3.0 ref siblings', () => {
    const base = { type: 'number' as const, minimum: 4, maximum: 10 }
    const doc = withSchemas(spec, { Range: base })
    const sibling = { ...ref('Range'), minimum: 1, maximum: 7 }
    expect(resolveSchemaRef(sibling, doc)).toEqual({ ...base, maximum: 7 })
    expect(resolveSchemaRef(sibling, { ...doc, openapi: '3.0.3' })).toBe(base)
  })

  it('compiles all three generated routers against their services', () => {
    assertNoTsDiagnostics(compileFastify(spec), 'Fastify mixed filter')
    for (const generate of [generateRouter, generateExpressRouter]) {
      assertNoTsDiagnostics(
        compileGeneratedFiles({
          'service.ts': generateService(spec).content,
          'router.ts': generate(spec).content,
          '_shared/errors.ts': emitSharedErrorsFile().content,
        }),
        'mixed filter'
      )
    }
  })

  const valid =
    '/pets/6?score=7&scores=6&csv=6,7&filter[score]=6&filter[enabled]=false&filter[tags]=a&filter[tags]=b&filter[status]=open&filter[active]=false&filter[labels]=a&filter[state]=closed&params[score]=6&params[state]=open'
  const queryData = {
    score: 7,
    scores: [6],
    csv: ['6', '7'],
    params: { score: 6, state: 'open' },
    filter: {
      score: 6,
      active: false,
      labels: ['a'],
      state: 'closed',
      enabled: false,
      tags: ['a', 'b'],
      status: 'open',
    },
  }
  const invalid = [5, 8].flatMap((n) => [
    `/pets/${n}`,
    ...['score', 'scores', 'csv', 'filter[score]'].map((key) => `/pets/6?${key}=${n}`),
  ])
  invalid.push(
    '/pets/6?params[score]=5',
    '/pets/6?params[state]=unknown',
    '/pets/6?filter[active]=maybe',
    '/pets/6?filter[state]=unknown',
    '/pets/6?filter[enabled]=maybe',
    '/pets/6?filter[status]=unknown'
  )

  it('rejects a score allowed only by the outer sibling', async () => {
    expect((await call(spec, 'GET', '/pets/6?score=3')).status).toBe(400)
  })

  it('Fastify forwards typed mixed properties and rejects invalid members and endpoints', async () => {
    expect(await call(spec, 'GET', valid)).toEqual({
      status: 200,
      body: { params: { id: '6' }, query: queryData },
    })
    for (const path of invalid) expect((await call(spec, 'GET', path)).status, path).toBe(400)
  })

  const service = { getPet: async (id: string, query: unknown) => ({ id, query }) }
  async function checkRequests(get: (path: string) => Promise<Response>) {
    expect(await (await get(valid)).json()).toEqual({ id: '6', query: queryData })
    expect(await (await get('/pets/6?filter[tags]=one&filter[enabled]=true')).json()).toMatchObject(
      { query: { filter: { tags: ['one'], enabled: true } } }
    )
    for (const path of invalid) expect((await get(path)).status, path).toBe(422)
  }

  it('Hono validates each location and preserves repeated bracket keys', async () => {
    const mod = await loadGeneratedModule<{
      createRouter(service: unknown): { request(url: string): Promise<Response> }
    }>({ 'router.ts': generateRouter(spec).content })
    const app = mod.createRouter(service)
    await checkRequests((path) => app.request(path))
  })

  it('Express validates each location and preserves repeated bracket keys', async () => {
    const mod = await loadGeneratedModule<{ createRouter(service: unknown): express.Router }>({
      'router.ts': generateExpressRouter(spec).content,
    })
    const app = express()
    app.set('query parser', 'extended')
    app.use(mod.createRouter(service))
    const server = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    try {
      const { port } = server.address() as AddressInfo
      await checkRequests((path) => fetch(`http://127.0.0.1:${port}${path}`))
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('bounded referenced filters', () => {
  it.each([true, false])('enforces required=%s on the bracket group', async (required) => {
    const spec = withSchemas(
      listPetsSpec([{ ...query('filter', ref('Filter')), style: 'deepObject', required }]),
      {
        Filter: { type: 'object', properties: { score: { type: 'number', exclusiveMinimum: 0 } } },
      }
    )
    const mod = await loadGeneratedModule<{
      createRouter(service: unknown): { request(url: string): Promise<Response> }
    }>({ 'router.ts': generateRouter(spec).content })
    const app = mod.createRouter(echoService)
    expect((await app.request('/pets')).status).toBe(required ? 422 : 200)
    expect((await app.request('/pets?filter[score]=1')).status).toBe(200)
    expect((await call(spec, 'GET', '/pets')).status).toBe(required ? 400 : 200)
    expect((await call(spec, 'GET', '/pets?filter[score]=1')).status).toBe(200)
    assertNoTsDiagnostics(compileFastify(spec), 'required deepObject')
  })

  it.each(['3.1.0', '3.0.3'])(
    'keeps generated components and query validators consistent under %s',
    async (openapi) => {
      const spec = {
        ...listPetsSpec([query('score', ref('Alias'))]),
        openapi,
        components: {
          schemas: {
            Score: {
              type: 'number' as const,
              ...(openapi === '3.1.0'
                ? { exclusiveMaximum: 9 }
                : { maximum: 9, exclusiveMaximum: true }),
            },
            Alias: { ...ref('Score'), exclusiveMaximum: 8 },
            Filter: {
              type: 'object' as const,
              properties: { score: { ...ref('Score'), exclusiveMaximum: 8 } },
            },
          },
        },
      }
      const files = { 'schemas.ts': generateZodSchemas(spec).content }
      assertNoTsDiagnostics(compileGeneratedFiles(files), 'ref sibling numeric bounds')
      type Validator = { safeParse(value: unknown): { success: boolean } }
      const { AliasSchema, FilterSchema } = await loadGeneratedModule<{
        AliasSchema: Validator
        FilterSchema: Validator
      }>(files, 'schemas.ts')
      for (const n of [7, 8, 9]) {
        const valid = n < (openapi === '3.1.0' ? 8 : 9)
        expect(AliasSchema.safeParse(n).success).toBe(valid)
        expect(FilterSchema.safeParse({ score: n }).success).toBe(valid)
        expect((await call(spec, 'GET', `/pets?score=${n}`)).status).toBe(valid ? 200 : 400)
      }
    }
  )
})
