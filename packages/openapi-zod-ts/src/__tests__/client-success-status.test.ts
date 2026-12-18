import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { beforeAll, expect, it } from 'vitest'
import { generateClient } from '../plugins/client.js'
import { generateClientConfig } from '../plugins/client-config.js'
import { generateTypes } from '../plugins/types.js'
import { assertNoTsDiagnostics, compileFiles, makeSpec } from './helpers.js'

const accepted = {
  description: 'Accepted',
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Receipt' } } },
}

const spec = makeSpec({
  components: {
    responses: { Empty: { description: 'Already done' } },
    schemas: {
      Receipt: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    },
  },
  paths: {
    '/exports': {
      post: {
        operationId: 'startExport',
        responses: {
          '202': accepted,
        },
      },
      put: {
        operationId: 'retryExport',
        responses: {
          '200': { $ref: '#/components/responses/Empty' },
          '202': accepted,
          '203': { description: 'No update', content: {} },
        },
      },
      get: {
        operationId: 'downloadPart',
        responses: {
          '206': { description: 'Partial content', content: { 'application/octet-stream': {} } },
        },
      },
    },
  },
})
const config = generateClientConfig({})

it('types 202 as Receipt and 206 as Blob', () => {
  const diagnostics = compileFiles({
    'models.ts': generateTypes(spec).content,
    'client-config.ts': config.content,
    'client.ts': generateClient(spec).content,
    'consumer.ts': `
      import { startExport, downloadPart } from './client.js'
      import type { Receipt } from './models.js'
      const receipt: Promise<Receipt> = startExport()
      const part: Promise<Blob> = downloadPart()
    `,
  })
  assertNoTsDiagnostics(diagnostics, 'success response types')
})

const respond = (response: Response) => ({
  baseUrl: 'https://example.test',
  fetch: async () => response,
})
type Operation = (config: ReturnType<typeof respond>) => Promise<unknown>
let api: { startExport: Operation; retryExport: Operation; downloadPart: Operation }

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), '.ozt-success-'))
  try {
    const client = generateClient(spec, {
      schemaNames: new Set(['ReceiptSchema']),
      schemaImportPath: './schemas.js',
    })
    await writeFile(
      join(dir, 'schemas.js'),
      `
      export const ReceiptSchema = {
        parse(value) {
          if (typeof value.id !== 'string') throw new TypeError('Invalid receipt id')
          return value
        }
      }
    `
    )
    for (const { filename, content } of [client, config]) {
      const js = ts.transpileModule(content, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText
      await writeFile(join(dir, filename.replace(/\.ts$/, '.js')), js)
    }
    api = (await import(pathToFileURL(join(dir, 'client.js')).href)) as typeof api
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('returns the accepted receipt', async () => {
  const receipt = { id: 'export-7' }
  await expect(api.startExport(respond(Response.json(receipt, { status: 202 })))).resolves.toEqual(
    receipt
  )
})

it('rejects an invalid 202 receipt with the referenced schema', async () => {
  const response = Response.json({ id: 7 }, { status: 202 })
  await expect(api.startExport(respond(response))).rejects.toThrow('Invalid receipt id')
})

it('reads 206 partial content as a Blob', async () => {
  const part = await api.downloadPart(respond(new Response('chunk', { status: 206 })))
  expect(part).toBeInstanceOf(Blob)
  await expect((part as Blob).text()).resolves.toBe('chunk')
})

it('keeps the first usable body and does not borrow validation from later statuses', () => {
  const ok = {
    description: 'OK',
    content: { 'application/json': { schema: { type: 'string' as const } } },
  }
  const created = {
    description: 'Created',
    content: { 'application/json': { schema: { type: 'number' as const } } },
  }
  const mixed = makeSpec({
    ...spec,
    paths: {
      '/jobs': {
        get: { operationId: 'readJob', responses: { '200': ok, '201': created, '202': accepted } },
        post: { operationId: 'createJob', responses: { '201': created, '202': accepted } },
        put: {
          operationId: 'updateJob',
          responses: { '204': accepted, '205': accepted, '207': ok },
        },
        delete: { operationId: 'deleteJob', responses: { '2XX': accepted, default: accepted } },
      },
    },
  })
  const { content } = generateClient(mixed, {
    schemaNames: new Set(['ReceiptSchema']),
    schemaImportPath: './schemas.js',
  })
  expect(content).toMatch(/function readJob\(.*\): Promise<string>/)
  expect(content).toMatch(/function createJob\(.*\): Promise<number>/)
  expect(content).toMatch(/function updateJob\(.*\): Promise<string \| undefined>/)
  expect(content).toMatch(/function deleteJob\(.*\): Promise<void>/)
  expect(content).not.toContain('ReceiptSchema')
})

it('skips empty alternatives before and after the JSON receipt', async () => {
  for (const status of [200, 203]) {
    await expect(api.retryExport(respond(new Response(null, { status })))).resolves.toBeUndefined()
  }
  await expect(api.retryExport(respond(Response.json({ id: 7 }, { status: 202 })))).rejects.toThrow(
    'Invalid receipt id'
  )
  const receipt = { id: 'retry-7' }
  await expect(api.retryExport(respond(Response.json(receipt, { status: 202 })))).resolves.toEqual(
    receipt
  )
  expect(generateClient(spec).content).toMatch(
    /function retryExport\(.*\): Promise<Receipt \| undefined>/
  )
})
