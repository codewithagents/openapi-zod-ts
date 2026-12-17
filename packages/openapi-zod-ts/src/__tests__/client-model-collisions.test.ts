import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { expect, it } from 'vitest'
import { generate } from '../generator.js'
import { assertNoTsDiagnostics, compileFiles, makeSpec } from './helpers.js'

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const json = (name: string) => ({ content: { 'application/json': { schema: ref(name) } } })
const spec = makeSpec({
  components: {
    schemas: {
      ApiError: { type: 'string' },
      ApiErrorModel: { type: 'boolean' },
      ClientConfig: { type: 'number' },
      EventStreamMessage: {
        type: 'object',
        required: ['payload'],
        properties: { payload: { type: 'string' } },
      },
    },
  },
  paths: {
    '/submit': {
      post: {
        operationId: 'submit',
        tags: ['forms'],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['ApiError', 'config'],
                properties: {
                  ApiError: ref('ApiError'),
                  config: ref('ClientConfig'),
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'ok', ...json('EventStreamMessage') },
          '400': { description: 'invalid', ...json('ApiError') },
        },
      },
    },
    '/events': {
      post: {
        operationId: 'watch',
        tags: ['feeds'],
        requestBody: json('EventStreamMessage'),
        responses: {
          '200': { description: 'events', content: { 'text/event-stream': {} } },
          '409': { description: 'conflict', ...json('ClientConfig') },
        },
      },
    },
  },
})

it.each([false, true])(
  'compiles colliding models through the barrel (split_by_tag=%s)',
  async (split_by_tag) => {
    const dir = await mkdtemp(join(tmpdir(), 'ozt-collisions-'))
    try {
      await writeFile(join(dir, 'spec.json'), JSON.stringify(spec))
      await writeFile(
        join(dir, 'openapi-zod-ts.config.json'),
        JSON.stringify({ input_openapi: 'spec.json', output: 'out', split_by_tag })
      )
      await generate(dir)
      const out = join(dir, 'out')
      const files: Record<string, string> = {}
      for (const name of await readdir(out, { recursive: true })) {
        if (name.endsWith('.ts'))
          files[name.split(sep).join('/')] = await readFile(join(out, name), 'utf8')
      }
      files['usage.ts'] = `
      import { ApiError, submit, watchEvents, type SubmitError, type WatchError,
        type ApiErrorModel, type ApiErrorModel_2, type ClientConfigModel, type EventStreamMessageModel,
        type ClientConfig, type EventStreamMessage } from './index.js'
      export async function run(config: ClientConfig, error: SubmitError, conflict: WatchError) {
        const existing: ApiErrorModel = true
        const message: ApiErrorModel_2 = error.body
        // @ts-expect-error strictNullChecks: error.body is a required string, never null.
        const invalid: ApiErrorModel_2 = null
        const region: ClientConfigModel = conflict.body
        const response: EventStreamMessageModel = await submit({ ApiError: message, config: region }, config)
        for await (const event of watchEvents(response, config)) {
          const parsed: EventStreamMessage = event
          if (parsed.data !== response.payload) throw new ApiError(400, message)
        }
        return existing
      }
    `
      assertNoTsDiagnostics(compileFiles(files), 'client model collisions')
      const modelImports = (name: string) =>
        files[name]!.match(/import type \{[^}]+\} from ['"]\.\.?\/models\.js['"]/g)?.map((line) =>
          line.replace(/\s+/g, ' ').replace(', }', ' }').replaceAll('"', "'")
        )
      const shared =
        'ClientConfig as ClientConfigModel, EventStreamMessage as EventStreamMessageModel'
      expect(modelImports(split_by_tag ? 'client/forms.ts' : 'client.ts')).toEqual([
        `import type { ApiError as ApiErrorModel_2, ${shared} } from '${split_by_tag ? '..' : '.'}/models.js'`,
      ])
      if (split_by_tag) {
        expect(modelImports('client/feeds.ts')).toEqual([
          `import type { ${shared} } from '../models.js'`,
        ])
      }
      expect(files['index.ts']).toContain('ApiError as ApiErrorModel_2')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  30000
)
