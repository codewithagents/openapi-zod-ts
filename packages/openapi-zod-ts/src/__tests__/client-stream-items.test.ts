import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import ts from 'typescript'
import { generateClientConfig } from '../plugins/client-config.js'
import { generateClient, generateClientFiles } from '../plugins/client.js'
import { generateServer } from '../plugins/server.js'
import { generateTypes } from '../plugins/types.js'
import { generateZodSchemas } from '../plugins/zod.js'
import { parseSpec } from '../parser.js'
import { assertNoTsDiagnostics, compileFiles, makeSpec } from './helpers.js'

const fixture = join(__dirname, '../../../integration/spec/streaming.yaml')
const encoder = new TextEncoder()
const config = generateClientConfig({})
const legacy = makeSpec({
  components: { securitySchemes: { auth: { type: 'http', scheme: 'bearer' } } },
  security: [{ auth: [] }],
  paths: {
    '/progress': {
      get: {
        operationId: 'watchProgress',
        parameters: [{ in: 'header', name: 'Last-Event-ID', schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Live job progress',
            content: {
              'text/event-stream': {
                ...{
                  'x-itemSchema': {
                    type: 'object',
                    required: ['data'],
                    properties: {
                      data: {
                        type: 'string',
                        contentMediaType: 'application/json',
                        contentSchema: { type: 'integer' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/logs': {
      get: {
        operationId: 'logs',
        responses: {
          '200': { description: 'Logs', content: { 'application/jsonl': {} } },
          '205': { description: 'Reset' },
        },
      },
    },
    '/other': { get: { operationId: 'logsItems', responses: { '204': { description: 'Empty' } } } },
  },
})

type Options = { fetch: typeof fetch; signal?: AbortSignal; headers?: Record<string, string> }
type Client = {
  parseJsonLines: (body: ReadableStream<Uint8Array>, limit?: number) => AsyncGenerator<unknown>
  listReadingsItems: (config: Options) => AsyncGenerator<{ value: number }>
  followAlertsItems: (config: Options) => AsyncGenerator<{ limit: number }>
  watchStationEvents: (station: string, config: Options) => AsyncGenerator<{ data: string }>
  watchStationItems: (station: string, config: Options) => AsyncGenerator<{ value: number }>
}
let client: Client
let old: {
  watchProgressEvents: (
    params: { lastEventId: string },
    config: Options & { token: () => Promise<string> }
  ) => AsyncGenerator<{ id?: string; parsedData: number }>
  logs: (config: Options) => Promise<Blob | undefined>
  logsItems_2: (config: Options) => AsyncGenerator<unknown>
}
let dir: string

beforeAll(async () => {
  // Resolve the package's real Zod peer in the transpiled test modules.
  dir = await mkdtemp(join(__dirname, '.stream-items-'))
  const spec = await parseSpec(fixture)
  const files = [
    config,
    generateZodSchemas(spec),
    ...generateClientFiles(spec, {
      schemaNames: new Set(['ReadingSchema', 'ObservationEventSchema', 'FollowAlertsItemSchema']),
      schemaImportPath: './schemas.js',
    }),
    { filename: 'legacy.ts', content: generateClient(legacy).content },
  ]
  for (const file of files) {
    const js = ts.transpileModule(file.content, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText
    await writeFile(join(dir, file.filename.replace(/\.ts$/, '.js')), js)
  }
  client = await import(pathToFileURL(join(dir, 'client.js')).href)
  old = await import(pathToFileURL(join(dir, 'legacy.js')).href)
})
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

it('compiles flat and split clients with type-checked consumers', async () => {
  const spec = await parseSpec(fixture)
  const consumer = `
    import { createServerClient } from './server.js'
    const api = createServerClient({ baseUrl: '/v1' })
    api.watchStationEvents('a').next()
    api.listReadingsItems().next()
    import { watchStationEvents, watchStationItems, listReadingsItems, followAlertsItems } from './client.js'
    async function read() {
      for await (const event of watchStationEvents('a')) {
        const name: 'reading' = event.event
        const data: string = event.data
        const value: number = event.parsedData.value
      }
      for await (const item of watchStationItems('a')) item.value.toFixed()
      for await (const item of listReadingsItems()) item.value.toFixed()
      for await (const item of followAlertsItems()) item.limit.toFixed()
    }
  `
  assertNoTsDiagnostics(
    compileFiles({
      'models.ts': generateTypes(legacy).content,
      'client-config.ts': config.content,
      'client.ts': generateClient(legacy).content,
      'server.ts': generateServer(legacy).content,
      'consumer.ts': `
      import { watchProgressItems } from './client.js'
      import { createServerClient } from './server.js'
      const api = createServerClient({ token: 'test-token' })
      api.watchProgressEvents({lastEventId:'17'}).next()
      api.logsItems_2().next()
      async function read() {
        for await (const n of watchProgressItems({lastEventId:'17'})) n.toFixed()
      }`,
    }),
    '3.1 streaming client'
  )
  for (const splitByTag of [true, false]) {
    const files = [
      config,
      generateTypes(spec),
      generateServer(spec),
      ...generateClientFiles(spec, { splitByTag }),
    ]
    assertNoTsDiagnostics(
      compileFiles({
        ...Object.fromEntries(files.map((file) => [file.filename, file.content])),
        'consumer.ts': consumer,
      }),
      'stream clients'
    )
  }
}, 30_000)

function bodyOf(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    },
  })
}

it('reads arbitrary UTF-8 chunks, CRLF, keepalives, scalar values and a final line without LF', async () => {
  const body = bodyOf(encoder.encode('{"city":"Zürich🏔"}\r\n\n0\nfalse\nnull\n"done"'))
  expect(await Array.fromAsync(client.parseJsonLines(body))).toEqual([
    { city: 'Zürich🏔' },
    0,
    false,
    null,
    'done',
  ])
  expect(body.locked).toBe(false)
})

it('rejects malformed, oversized and truncated records and releases the reader', async () => {
  const body = bodyOf(encoder.encode('1\ninvalid\n'))
  await expect(Array.fromAsync(client.parseJsonLines(body))).rejects.toThrow('line 2')
  expect(body.locked).toBe(false)
  const large = bodyOf(encoder.encode('1234'))
  await expect(Array.fromAsync(client.parseJsonLines(large, 3))).rejects.toThrow(/length limit/)
  const broken = bodyOf(Uint8Array.of(0xf0, 0x9f))
  await expect(Array.fromAsync(client.parseJsonLines(broken))).rejects.toThrow()
})

it('yields before EOF, forwards request settings and cancels on early return', async () => {
  const cancel = vi.fn()
  const signal = new AbortController().signal
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"value":12}\n'))
    },
    cancel,
  })
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('accept')).toBe('application/jsonl')
    expect(new Headers(init?.headers).get('x-request')).toBe('abc')
    expect(init?.signal).toBe(signal)
    return new Response(body)
  })
  for await (const item of client.listReadingsItems({
    fetch,
    signal,
    headers: { 'X-Request': 'abc' },
  })) {
    expect(item.value).toBe(12)
    break
  }
  expect(fetch).toHaveBeenCalledOnce()
  expect(cancel).toHaveBeenCalledOnce()
  expect(body.locked).toBe(false)
})

it('validates each line independently and cancels on Zod errors', async () => {
  const cancel = vi.fn()
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"value":1}\n{"value":-1}\n'))
    },
    cancel,
  })
  const iterator = client.listReadingsItems({ fetch: async () => new Response(body) })
  expect((await iterator.next()).value).toEqual({ value: 1 })
  await expect(iterator.next()).rejects.toMatchObject({ name: 'ZodError' })
  expect(cancel).toHaveBeenCalledOnce()
  expect(body.locked).toBe(false)
  await expect(
    client.followAlertsItems({ fetch: async () => new Response('{"limit":"bad"}') }).next()
  ).rejects.toMatchObject({ name: 'ZodError' })
})

it('keeps event data as a string, decoding and validating it in the Items reader', async () => {
  const config = {
    fetch: async () => new Response('event: reading\nid: 42\ndata: {"value":3}\n\n'),
  }
  expect(await Array.fromAsync(client.watchStationEvents('north', config))).toEqual([
    { event: 'reading', id: '42', data: '{"value":3}', parsedData: { value: 3 } },
  ])
  expect(await Array.fromAsync(client.watchStationItems('north', config))).toEqual([{ value: 3 }])
  for (const invalid of ['event: typo\ndata: {"value":3}\n\n', 'event: reading\ndata: {}\n\n']) {
    await expect(
      client.watchStationItems('n', { fetch: async () => new Response(invalid) }).next()
    ).rejects.toMatchObject({ name: 'ZodError' })
  }
})

it('resumes an authenticated 3.1 x-itemSchema stream through the normal request pipeline', async () => {
  const controller = new AbortController()
  const token = vi.fn(async () => 'test-token')
  const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    expect(headers.get('accept')).toBe('text/event-stream')
    expect(headers.get('last-event-id')).toBe('17')
    expect(headers.get('authorization')).toBe('Bearer test-token')
    expect(init?.signal).toBe(controller.signal)
    return new Response('id: 18\ndata: 42\n\n')
  })
  const events = old.watchProgressEvents(
    { lastEventId: '17' },
    { fetch, token, signal: controller.signal }
  )
  expect(await Array.fromAsync(events)).toEqual([{ id: '18', data: '42', parsedData: 42 }])
  expect(fetch).toHaveBeenCalledOnce()
  expect(token).toHaveBeenCalledOnce()
})

it('rejects invalid event JSON without copying payload text into errors', async () => {
  const events = client.watchStationItems('n', {
    fetch: async () => new Response('event: reading\ndata: sensitive-invalid-text\n\n'),
  })
  await expect(events.next()).rejects.toThrow(/^Invalid JSON in event data$/)
})

it('preserves HTTP errors, empty statuses, legacy Blob methods and operation names', async () => {
  await expect(
    client.listReadingsItems({ fetch: async () => new Response(null, { status: 403 }) }).next()
  ).rejects.toMatchObject({ name: 'ApiError', status: 403 })
  const empty = { fetch: async () => new Response(null, { status: 205 }) }
  expect(await old.logs(empty)).toBeUndefined()
  expect(await Array.fromAsync(old.logsItems_2(empty))).toEqual([])
  const config = { fetch: async () => new Response('1\n2\n') }
  expect(await (await old.logs(config))?.text()).toBe('1\n2\n')
  expect(await Array.fromAsync(old.logsItems_2(config))).toEqual([1, 2])
})
