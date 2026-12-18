import { beforeAll, expect, it } from 'vitest'
import type { ZodType } from 'zod'
import { makeSpec } from './helpers.js'
import { compileValidators } from './recursive-validators.js'

const label = `won't "fix" \\ \n\`\${NodeSchema} z.lazy(() => NodeSchema)`
// Keep the arbitrary JSON inside a record value: Zod strips direct __proto__ record keys.
const metadata = { payload: { ['__proto__']: { label }, values: [label, null, false] } }
const spec = makeSpec({
  components: {
    schemas: {
      State: { type: 'string', enum: ['open', 1, []] },
      Node: {
        type: 'object',
        default: { metadata },
        properties: {
          child: { $ref: '#/components/schemas/Node' },
          state: { type: 'string', enum: [label, null] },
          code: { type: 'string', pattern: String.raw`^NodeSchema/\d+\.\("x'"\)$` },
          metadata: { type: 'object', additionalProperties: true, default: metadata },
        },
      },
    },
  },
})

let stateSchema: ZodType
let schema: ZodType<{ metadata: typeof metadata }>
beforeAll(async () => {
  const generated = await compileValidators(spec)
  schema = generated.NodeSchema
  stateSchema = generated.StateSchema
})

it('preserves escaped string enum members and the defensive stringification of null', () => {
  for (const state of [label, 'null']) {
    expect(schema.parse({ child: { state } })).toMatchObject({ child: { state } })
  }
  for (const state of [null, 'other']) {
    expect(schema.safeParse({ child: { state } }).success).toBe(false)
  }
})

it('preserves regex escapes and literal punctuation on recursive edges', () => {
  const code = `NodeSchema/42.("x'")`
  expect(schema.parse({ child: { code } })).toMatchObject({ child: { code } })
  expect(schema.safeParse({ child: { code: code.replace('.', '!') } }).success).toBe(false)
})

it('keeps __proto__ as own JSON data in root and nested defaults without expanding the cycle', () => {
  const root = schema.parse(undefined)
  expect(Object.hasOwn(root.metadata.payload, '__proto__')).toBe(true)
  expect(Object.getPrototypeOf(root.metadata.payload)).toBe(Object.prototype)
  expect(root).toStrictEqual({ metadata })
  expect(schema.parse({ child: {} })).toStrictEqual({ metadata, child: { metadata } })
})

it('excludes non-string enum members rather than producing empty strings', () => {
  expect(stateSchema.parse('open')).toBe('open')
  for (const value of ['', '1', 1, []]) expect(stateSchema.safeParse(value).success).toBe(false)
})
