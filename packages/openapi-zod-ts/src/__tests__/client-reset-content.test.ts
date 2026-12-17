import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { generateClient } from '../plugins/client.js'
import { generateClientConfig } from '../plugins/client-config.js'
import { makeSpec } from './helpers.js'

const json = {
  description: 'Current value',
  content: { 'application/json': { schema: { type: 'string' as const } } },
}
const reset = { description: 'Reset Content' }
const spec = makeSpec({
  paths: {
    '/value': {
      get: { operationId: 'readValue', responses: { '200': json, '205': reset } },
      post: { operationId: 'resetValue', responses: { '205': reset } },
      put: {
        operationId: 'updateValue',
        responses: { '200': json, '204': { description: 'No Content' }, '205': reset },
      },
      patch: { operationId: 'patchValue', responses: { '200': json } },
    },
  },
})
const client = generateClient(spec)

it('widens only body returns with a declared empty alternative', () => {
  expect(client.content).toMatch(/function readValue\(.*\): Promise<string \| undefined>/)
  expect(client.content).toMatch(/function resetValue\(.*\): Promise<void>/)
  expect(client.content).toMatch(/function patchValue\(.*\): Promise<string>/)
})

it('parses JSON but skips body reads on declared 205 and 204 responses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ozt-reset-'))
  try {
    for (const { filename, content } of [client, generateClientConfig({})]) {
      const js = ts.transpileModule(content, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText
      await writeFile(join(dir, filename.replace(/\.ts$/, '.js')), js)
    }
    type Operation = (config: { baseUrl: string; fetch: typeof fetch }) => Promise<unknown>
    const api = (await import(pathToFileURL(join(dir, 'client.js')).href)) as {
      readValue: Operation
      resetValue: Operation
      updateValue: Operation
    }
    const respond = (response: Response) => ({
      baseUrl: 'https://example.test',
      fetch: async () => response,
    })
    const resetResponse = respond(new Response(null, { status: 205 }))
    await expect(api.readValue(resetResponse)).resolves.toBeUndefined()
    await expect(api.readValue(respond(Response.json('ready')))).resolves.toBe('ready')
    await expect(api.resetValue(resetResponse)).resolves.toBeUndefined()
    await expect(api.updateValue(resetResponse)).resolves.toBeUndefined()
    await expect(
      api.updateValue(respond(new Response(null, { status: 204 })))
    ).resolves.toBeUndefined()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
