import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseSpec } from '../parser.js'
import { generateTypes } from '../plugins/types.js'
import { generateZodSchemas } from '../plugins/zod.js'
import { collectResponseStreams } from '../utils/response-streams.js'
import { makeSpec } from './helpers.js'

const fixture = join(__dirname, '../../../integration/spec/streaming.yaml')
const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function parse(doc: unknown) {
  const dir = await mkdtemp(join(tmpdir(), 'openapi-streams-'))
  dirs.push(dir)
  await writeFile(join(dir, 'item.yaml'), 'type: integer\nminimum: 10\n')
  const file = join(dir, 'api.json')
  await writeFile(file, JSON.stringify(doc))
  return parseSpec(file)
}

describe('streaming media types', () => {
  it('resolves reusable responses and media without changing the document', async () => {
    const doc = await parseSpec(fixture)
    expect(doc.openapi).toBe('3.2.0')
    const streams = collectResponseStreams(doc)
    expect(streams.get('/stations/{station}/events', 'get')).toMatchObject({
      kind: 'event-stream',
      itemType: 'ObservationEvent',
      dataType: 'Reading',
    })
    expect(streams.get('/readings', 'get')).toMatchObject({
      kind: 'jsonl',
      mediaType: 'application/jsonl',
      itemType: 'Reading',
    })
    expect(streams.get('/latest', 'get')).toBeUndefined()
    expect(streams.get('/alerts', 'post')).toMatchObject({
      status: 201,
      itemType: 'FollowAlertsItem',
    })
    expect(generateTypes(doc).content).toContain('FollowAlertsItem')
    expect(generateZodSchemas(doc).content).toContain('FollowAlertsItemSchema')
    expect(doc.components?.schemas).not.toHaveProperty('FollowAlertsItem')
  })

  it.each(['3.0.3', '3.1.0', '3.2.0'])('bundles relative refs for %s', async (openapi) => {
    const key = openapi === '3.2.0' ? 'itemSchema' : 'x-itemSchema'
    const doc = await parse({
      ...makeSpec(),
      openapi,
      paths: {
        '/feed': {
          get: {
            operationId: 'read',
            responses: {
              '200': {
                description: 'feed',
                content: {
                  'Application/NDJSON; charset=utf-8': { [key]: { $ref: './item.yaml' } },
                },
              },
            },
          },
        },
      },
      components: { schemas: { ReadItem: { type: 'string' } } },
    })
    const streams = collectResponseStreams(doc)
    expect(streams.get('/feed', 'get')?.itemType).toBe('ReadItem2')
    expect(streams.inline.ReadItem2).toEqual({ type: 'integer', minimum: 10 })
  })

  it('still rejects invalid roots, unsupported versions and numeric versions', async () => {
    const full = makeSpec({ openapi: '3.2.0' })
    await expect(parse({ ...full, paths: undefined, components: undefined })).rejects.toThrow(
      /paths/
    )
    await expect(parse({ ...full, info: { title: 'api', version: 1 } })).rejects.toThrow(/version/)
    await expect(parse({ ...full, openapi: '3.3.0' })).rejects.toThrow(/Unsupported/)
    await expect(parse({ ...full, openapi: 3.2 })).rejects.toThrow(/string/)
    expect(await parse({ ...full, paths: undefined })).toMatchObject({ openapi: '3.2.0' })
  })

  it('applies depth limits to inline itemSchema and contentSchema', async () => {
    let deep: object = { type: 'string' }
    for (let i = 0; i < 102; i++) deep = { type: 'array', items: deep }
    for (const itemSchema of [deep, { type: 'string', contentSchema: deep }]) {
      await expect(
        parse({
          ...makeSpec(),
          openapi: '3.2.0',
          components: { mediaTypes: { Stream: { itemSchema } } },
        })
      ).rejects.toThrow(/nesting/)
    }
  })
})
