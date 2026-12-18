import { beforeAll, expect, it } from 'vitest'
import type { ZodType } from 'zod'
import { makeSpec } from './helpers.js'
import { compileValidators } from './recursive-validators.js'

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const keys = Array.from({ length: 10 }, (_, i) => 'branch' + i)
const spec = makeSpec({
  components: {
    schemas: {
      Wide: {
        type: 'object',
        properties: Object.fromEntries(
          keys.map((key) => [key, { type: 'array', items: ref('Wide'), default: [{}] }])
        ),
      },
      Node: {
        type: 'object',
        properties: {
          score: { type: 'integer', minimum: 1 },
          children: { type: 'array', items: ref('Node'), default: [{}] },
        },
      },
      BadNode: {
        type: 'object',
        properties: {
          score: { type: 'integer', minimum: 1 },
          children: { type: 'array', items: ref('BadNode'), default: [{ score: 0 }] },
        },
      },
      Group: {
        type: 'object',
        properties: {
          members: {
            type: 'array',
            items: ref('Member'),
            default: [{ link: { group: {} } }],
          },
        },
      },
      Member: { type: 'object', properties: { link: ref('Link') } },
      Link: { type: 'object', properties: { group: ref('Group') } },
      Forest: {
        type: 'object',
        properties: {
          root: ref('Node'),
          groves: { type: 'array', items: ref('Forest'), default: [{ root: {} }] },
        },
      },
    },
  },
})

let generated: {
  WideSchema: ZodType
  NodeSchema: ZodType
  BadNodeSchema: ZodType
  GroupSchema: ZodType
  ForestSchema: ZodType
}

beforeAll(async () => {
  generated = await compileValidators(spec)
})

it('expands a missing recursive array once', () => {
  expect(generated.NodeSchema.parse({})).toStrictEqual({ children: [{}] })
})

it('gives each supplied child its own expansion and preserves explicit empty arrays', () => {
  expect(generated.NodeSchema.parse({ children: [{}, { children: [] }, {}] })).toStrictEqual({
    children: [{ children: [{}] }, { children: [] }, { children: [{}] }],
  })
})

it('checks numeric bounds even inside the supplied recursive path', () => {
  const result = generated.NodeSchema.safeParse({ children: [{ children: [{ score: 0 }] }] })
  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({ code: 'too_small', path: ['children', 0, 'children', 0, 'score'] })
  )
})

it('validates nested bounds in the default itself rather than returning it unchecked', () => {
  const result = generated.BadNodeSchema.safeParse({})
  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({ code: 'too_small', path: ['children', 0, 'score'] })
  )
})

it('stops a mutual cycle through an intermediate component only on the default path', () => {
  const group = { members: [{ link: { group: {} } }] }
  expect(generated.GroupSchema.parse({})).toStrictEqual(group)
  expect(generated.GroupSchema.parse(group)).toStrictEqual({ members: [{ link: { group } }] })
})

it('still expands an independent recursive default inside a defaulted forest', () => {
  expect(generated.ForestSchema.parse({})).toStrictEqual({
    groves: [{ root: { children: [{}] } }],
  })
})

it('bounds interacting defaults to one layer per supplied node', () => {
  const layer = Object.fromEntries(keys.map((key) => [key, [{}]]))
  expect(generated.WideSchema.parse({})).toStrictEqual(layer)
  expect(generated.WideSchema.parse({ branch0: [{}] })).toStrictEqual({
    ...layer,
    branch0: [layer],
  })
})
