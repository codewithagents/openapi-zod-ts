import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, expect, it, vi } from 'vitest'
import Fastify, { type FastifyPluginAsync } from 'fastify'
import express from 'express'
import type { Hono } from 'hono'
import {
  generateClient,
  generateClientConfig,
  generateTypes,
  generateZodSchemas,
  parseSpec,
} from 'openapi-zod-ts'
import { generateService } from '../plugins/service.js'
import { generateFastifyTypes, generateFastifyTypedService } from '../plugins/fastify-service.js'
import { generateExpressRouter, generateFastifyRouter, generateRouter } from '../plugins/router.js'
import { emitSharedErrorsFile } from '../plugins/errors-emitter.js'
import { cleanupRuntimeScratch, loadGeneratedModule } from './runtime-helpers.js'
import { assertNoTsDiagnostics, compileGeneratedFiles } from './ts-compile-helpers.js'

const spec = await parseSpec(join(__dirname, '../../../integration/spec/streaming.yaml'))
const options = {
  schemaNames: new Set(['ReadingSchema', 'ObservationEventSchema', 'FollowAlertsItemSchema']),
  schemaImportPath: './schemas.js',
  emitResponseValidation: true,
}
const generators = {
  hono: generateRouter,
  fastify: generateFastifyRouter,
  express: generateExpressRouter,
}
const frameworks = ['hono', 'fastify', 'express'] as const
const models = generateTypes(spec).content
const schemas = generateZodSchemas(spec).content
afterAll(cleanupRuntimeScratch)

function filesFor(framework: (typeof frameworks)[number], enhanced: boolean) {
  const typed = enhanced && framework === 'fastify'
  const generated: Record<string, string> = {
    '_shared/errors.ts': emitSharedErrorsFile().content,
    'models.ts': models,
    'router.ts': generators[framework](spec, enhanced ? { ...options, zeroCast: typed } : {})
      .content,
    'service.ts': typed
      ? generateFastifyTypedService(spec, options).content
      : generateService(spec).content,
  }
  if (enhanced) generated['schemas.ts'] = schemas
  if (typed)
    generated['schema-types.ts'] = generateFastifyTypes(
      options.schemaNames,
      options.schemaImportPath
    ).content
  return generated
}

it('typechecks the generated clients, routers and services with and without Zod', () => {
  const files: Record<string, string> = {
    'client.ts': generateClient(spec, options).content,
    'client-config.ts': generateClientConfig({}).content,
    'models.ts': models,
    'schemas.ts': schemas,
  }
  for (const framework of frameworks) {
    for (const enhanced of [false, true]) {
      const generated = filesFor(framework, enhanced)
      expect(generated['service.ts']).toContain('AsyncIterable<Reading>')
      expect(generated['service.ts']).toContain('signal: AbortSignal')
      for (const [file, text] of Object.entries(generated)) {
        files[framework + '-' + enhanced + '/' + file] = text
      }
    }
  }
  assertNoTsDiagnostics(compileGeneratedFiles(files), 'streaming responses')
})

type Client = {
  watchStationItems(
    station: string,
    config: { baseUrl: string; fetch: typeof fetch }
  ): AsyncGenerator<{ value: number }>
  listReadingsItems(config: {
    baseUrl: string
    fetch: typeof fetch
  }): AsyncGenerator<{ value: number }>
}
const client = await loadGeneratedModule<Client>(
  {
    'client.ts': generateClient(spec, options).content,
    'client-config.ts': generateClientConfig({}).content,
    'schemas.ts': schemas,
  },
  'client.ts'
)

async function serve(framework: (typeof frameworks)[number], service: object) {
  const files = filesFor(framework, true)
  if (framework === 'hono') {
    const { createRouter } = await loadGeneratedModule<{ createRouter(s: object): Hono }>(files)
    const app = createRouter(service)
    const request: typeof fetch = async (input, init) => app.request(String(input), init)
    return { baseUrl: 'http://localhost', fetch: request, close: async () => {} }
  }
  if (framework === 'fastify') {
    const { createRouter } = await loadGeneratedModule<{
      createRouter(s: object): FastifyPluginAsync
    }>(files)
    // After the producer has confirmed cancellation, dispose of any spare
    // sockets opened by the HTTP client's connection pool on Linux.
    const app = Fastify({ forceCloseConnections: true })
    await app.register(createRouter(service))
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' })
    return { baseUrl, fetch, close: () => app.close() }
  }
  const { createRouter } = await loadGeneratedModule<{ createRouter(s: object): express.Router }>(
    files
  )
  const app = express()
  app.use(createRouter(service))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: 'http://127.0.0.1:' + port,
    fetch,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

it.each(frameworks)(
  '%s streams generated JSONL and SSE end to end and wakes a waiting producer on disconnect',
  async (framework) => {
    const ended = Promise.withResolvers<boolean>()
    const service = {
      async *watchStation(
        input: string | { params: { station: string }; signal: AbortSignal },
        positional?: AbortSignal
      ) {
        const station = typeof input === 'string' ? input : input.params.station
        const signal = typeof input === 'string' ? positional! : input.signal
        try {
          yield {
            event: 'reading',
            id: '42',
            retry: 500,
            data: JSON.stringify({ value: Number(station) }),
          }
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true })
            )
        } finally {
          ended.resolve(signal.aborted)
        }
      },
      async *listReadings() {
        yield { value: 1 }
        yield { value: 2 }
      },
      async *followAlerts() {
        yield { limit: 0.1 }
      },
      async getLatest() {
        return { value: 5 }
      },
    }
    const server = await serve(framework, service)
    try {
      expect(await Array.fromAsync(client.listReadingsItems(server))).toEqual([
        { value: 1 },
        { value: 2 },
      ])
      const response = await server.fetch(server.baseUrl + '/alerts', { method: 'POST' })
      expect(response.status).toBe(201)
      expect(response.headers.get('content-type')).toMatch(/^application\/x-ndjson/)
      expect(await response.text()).toBe('{"limit":0.1}\n')
      expect(await (await server.fetch(server.baseUrl + '/latest')).json()).toEqual({ value: 5 })
      const events = client.watchStationItems('12', server)
      try {
        expect((await events.next()).value).toEqual({ value: 12 })
      } finally {
        await events.return(undefined)
      }
      expect(await ended.promise).toBe(true)
    } finally {
      await server.close()
    }
  }
)

it('pulls only on demand, frames every data line and closes the iterator on cancellation', async () => {
  const { createRouter } = await loadGeneratedModule<{ createRouter(s: object): Hono }>(
    filesFor('hono', false)
  )
  const next = vi.fn(async () => ({ value: { id: '5', data: 'one\rtwo\r\nthree\n' }, done: false }))
  const stop = vi.fn()
  const app = createRouter({
    watchStation: () => ({ [Symbol.asyncIterator]: () => ({ next, return: stop }) }),
  })
  const response = await app.request('/stations/5/events')
  expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/)
  expect(next).not.toHaveBeenCalled()
  const reader = response.body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(
    'id: 5\ndata: one\ndata: two\ndata: three\ndata: \n\n'
  )
  expect(next).toHaveBeenCalledOnce()
  await reader.cancel()
  expect(stop).toHaveBeenCalledOnce()
})

it('does not send invalid JSONL, invalid event fields or malformed JSON data', async () => {
  const { createRouter } = await loadGeneratedModule<{ createRouter(s: object): Hono }>(
    filesFor('hono', true)
  )
  const valid = { event: 'reading', data: '{"value":1}' }
  for (const item of [
    { ...valid, id: 'a\nid: b' },
    { ...valid, id: 'a\0' },
    { ...valid, retry: 0.5 },
    { ...valid, data: '{}' },
    { ...valid, event: 'unknown' },
    { ...valid, data: 'invalid' },
  ]) {
    const app = createRouter({
      async *watchStation() {
        yield item
      },
    })
    const response = await app.request('/stations/1/events')
    await expect(response.text()).rejects.toThrow('Response stream failed')
  }
  const closed = vi.fn()
  const app = createRouter({
    async *listReadings() {
      try {
        yield { value: 1 }
        yield { value: -1 }
      } finally {
        closed()
      }
    },
  })
  const body = (await app.request('/readings')).body!.getReader()
  expect(new TextDecoder().decode((await body.read()).value)).toEqual('{"value":1}\n')
  await expect(body.read()).rejects.toThrow('Response stream failed')
  expect(closed).toHaveBeenCalledOnce()
})
