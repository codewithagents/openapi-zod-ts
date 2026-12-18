import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { parseSpec } from '../parser.js'
import { generateTypes } from '../plugins/types.js'
import { generateZodSchemas } from '../plugins/zod.js'
import type { SchemaNode } from '../utils/schema-node.js'
import { assertBoundedDepth } from '../utils/schema-depth.js'
import { compileSingleFile, makeSpec } from './helpers.js'

const pair = {
  type: 'array',
  prefixItems: [{ $ref: '#/components/schemas/Label' }, true],
  minItems: 2,
  items: false,
}
const innerTuple = {
  type: 'array',
  prefixItems: [{ $ref: '#/components/schemas/Flagged' }],
  items: false,
}
const closed = { type: 'array', prefixItems: [{ type: 'string' }], items: false }
const alternatives = [{ $ref: '#/components/schemas/Empty' }, { type: 'array' }]
const openPrefix = { type: 'array', prefixItems: [{ type: 'string' }], oneOf: [true, false] }
const schemas = {
  Deep: {
    type: 'object',
    properties: {
      box: { type: 'object', properties: { innerTuple } },
      outer: { type: 'array', prefixItems: [innerTuple] },
    },
  },
  Anything: true,
  PositiveIfNumeric: { $ref: '#/components/schemas/Anything', exclusiveMinimum: 0 },
  Score: { type: ['number', 'string'], exclusiveMinimum: 0 },
  Node: {
    type: 'object',
    properties: { child: { $ref: '#/components/schemas/Node' } },
    default: {},
  },
  ParentTree: {
    type: 'object',
    required: ['branch'],
    properties: {
      children: { type: 'array', items: { $ref: '#/components/schemas/ParentTree' } },
      branch: { $ref: '#/components/schemas/Branch' },
    },
  },
  Branch: {
    type: 'object',
    properties: {
      children: { type: 'array', items: { $ref: '#/components/schemas/Branch' } },
      score: { $ref: '#/components/schemas/Score' },
    },
    default: { children: [] },
  },
  Left: {
    type: 'object',
    properties: { right: { $ref: '#/components/schemas/Right' } },
    default: {},
  },
  Bridge: {
    type: 'object',
    properties: { back: { $ref: '#/components/schemas/Left' } },
  },
  Right: {
    type: 'object',
    properties: {
      left: { $ref: '#/components/schemas/Left' },
      bridge: { $ref: '#/components/schemas/Bridge' },
      branch: { $ref: '#/components/schemas/Branch' },
      limit: { type: 'number', exclusiveMinimum: 0, default: 1 },
    },
    default: {},
  },
  BadScores: { type: 'array', items: { type: 'number', exclusiveMinimum: 0 }, default: [0] },
  GoodScores: { type: 'array', items: { $ref: '#/components/schemas/Score' }, default: [1] },
  BadRecord: {
    type: 'object',
    properties: { score: { $ref: '#/components/schemas/Score' } },
    default: { score: 0 },
  },
  GoodRecord: {
    type: 'object',
    properties: { score: { $ref: '#/components/schemas/Score' } },
    default: { score: 1 },
  },
  ScoreTuple: {
    type: 'array',
    prefixItems: [{ oneOf: [false, { $ref: '#/components/schemas/Score', exclusiveMaximum: 2 }] }],
    items: false,
  },
  Nothing: false,
  Pair: pair,
  NamedOuter: {
    type: 'object',
    properties: {
      list: { type: 'array', prefixItems: [{ $ref: '#/components/schemas/NamedTuple' }] },
    },
  },
  MixedArray: {
    type: 'array',
    items: { anyOf: [{ $ref: '#/components/schemas/Pair' }, { type: 'string' }] },
  },
  CompositeTuple: {
    type: 'array',
    prefixItems: [{ anyOf: [{ $ref: '#/components/schemas/Flagged' }, { type: 'string' }] }],
    items: false,
  },
  Boxed: {
    type: 'object',
    properties: {
      box: { type: 'object', properties: { named: { $ref: '#/components/schemas/NamedTuple' } } },
    },
  },
  Dict: {
    type: 'object',
    additionalProperties: { $ref: '#/components/schemas/Anything', type: 'string' },
  },
  FlagDict: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Flagged' } },
  DictTuple: { ...innerTuple, prefixItems: [{ $ref: '#/components/schemas/FlagDict' }] },
  Unsatisfiable: { allOf: [{ anyOf: [{ type: 'string' }, { type: 'number' }] }, false] },
  NestedImpossible: {
    allOf: [{ anyOf: [{ type: 'string' }, { type: 'number' }] }, { allOf: [false] }],
  },
  Identity: { ...closed, allOf: [true] },
  Intersected: { ...closed, allOf: [true, { type: 'array' }] },
  WriteTuple: { ...innerTuple, allOf: [true, { type: 'array' }] },
  OpenPrefix: openPrefix,
  OpenMinimum: { ...openPrefix, minItems: 2 },
  Disjoint: { type: 'string', anyOf: [false, { type: 'integer' }] },
  DisjointAll: { type: 'string', allOf: [true, { type: 'integer' }] },
  Overlap: { type: 'string', oneOf: [true, { type: 'string' }] },
  UnrestrictedUnion: { ...closed, anyOf: [true, false] },
  EmptyUnion: { ...closed, anyOf: [false, false] },
  FlagAlias: { $ref: '#/components/schemas/Flagged' },
  AliasTuple: {
    type: 'array',
    prefixItems: [{ $ref: '#/components/schemas/FlagAlias' }],
    items: false,
  },
  ObjectTuple: {
    type: 'array',
    prefixItems: [
      { type: 'object', properties: { child: { $ref: '#/components/schemas/Flagged' } } },
    ],
    items: false,
  },
  NamedHolder: {
    type: 'object',
    properties: { list: { $ref: '#/components/schemas/NamedTuple' } },
  },
  WithRest: {
    minItems: 1,
    type: 'array',
    prefixItems: [{ type: 'string' }],
    items: { $ref: '#/components/schemas/Flagged' },
  },
  NamedTuple: {
    type: 'array',
    prefixItems: [{ $ref: '#/components/schemas/Flagged' }],
    items: false,
  },
  NonemptyImpossible: { type: 'array', items: false, minItems: 1 },
  Either: { anyOf: [true, false] },
  NestedExclusive: { oneOf: [{ anyOf: [true, false] }, { type: 'string' }] },
  IdentityExclusive: { oneOf: [{ allOf: [true] }, { type: 'string' }] },
  ReferencedExclusive: { oneOf: [{ $ref: '#/components/schemas/Either' }, { type: 'string' }] },
  Exclusive: { oneOf: [true, { type: 'string' }] },
  NestedHolder: {
    type: 'object',
    properties: {
      list: {
        type: ['array', 'null'],
        items: {
          type: 'array',
          prefixItems: [{ $ref: '#/components/schemas/Flagged' }],
          items: false,
        },
      },
    },
  },
  Holder: {
    type: 'object',
    properties: {
      tuple: {
        type: ['array', 'null'],
        prefixItems: [{ $ref: '#/components/schemas/Flagged' }],
        items: false,
      },
    },
  },
  Rejected: {
    type: 'object',
    required: ['x'],
    properties: { x: { $ref: '#/components/schemas/Nothing', readOnly: true }, value: true },
  },
  Flagged: {
    type: 'object',
    properties: { serial: { $ref: '#/components/schemas/Anything', readOnly: true }, value: true },
    additionalProperties: { $ref: '#/components/schemas/Nothing' },
  },
  Strings: { type: 'array', items: { $ref: '#/components/schemas/Anything', type: 'string' } },
  Alias: { $ref: '#/components/schemas/Anything', description: 'extra' },
  ViaAlias: {
    type: 'array',
    prefixItems: [{ type: 'string' }],
    items: { $ref: '#/components/schemas/Alias' },
  },
  Nested: {
    type: 'array',
    items: { type: ['array', 'null'], items: { type: 'array', items: false } },
  },
  Described: {
    type: 'array',
    prefixItems: [{ type: 'string' }],
    items: { $ref: '#/components/schemas/Anything', description: 'extra' },
  },
  RecursiveAlias: {
    $ref: '#/components/schemas/Anything',
    type: 'array',
    prefixItems: [{ $ref: '#/components/schemas/RecursiveAlias' }],
    items: false,
  },
  Wrapper: {
    type: 'array',
    prefixItems: [{ $ref: '#/components/schemas/RecursiveAlias' }],
    items: false,
  },
  Constrained: {
    type: 'array',
    prefixItems: [{ $ref: '#/components/schemas/Anything', type: 'string' }],
    items: false,
  },
  ByRef: {
    type: 'array',
    prefixItems: [{ type: 'string' }],
    items: { $ref: '#/components/schemas/Nothing' },
  },
  Matrix: { type: 'array', items: { type: ['array', 'null'], items: false } },
  Single: { type: 'array', prefixItems: [true, false] },
  PartialPair: { ...pair, minItems: 1 },
  Short: { type: 'array', prefixItems: pair.prefixItems, items: false, maxItems: 1 },
  Impossible: { ...pair, minItems: 3 },
  Conflicting: { ...pair, items: true, minItems: 4, maxItems: 3 },
  Chain: {
    type: 'array',
    prefixItems: [true, { $ref: '#/components/schemas/Chain' }],
    items: false,
  },
  Label: { type: 'string' },
  Empty: { type: 'array', items: false },
  ExclusiveEmpty: { type: 'array', items: false, oneOf: alternatives },
  ExclusiveOpen: { type: 'array', items: true, oneOf: alternatives },
  Values: { type: 'array', items: true },
  OpenPair: { ...pair, items: true },
  Open: { type: 'array', prefixItems: [{ type: 'string' }], items: true },
  Bounded: { ...pair, items: true, minItems: 3, maxItems: 4 },
  Packet: {
    type: 'object',
    required: ['data'],
    properties: {
      data: true,
      blocked: false,
      id: { type: 'string', readOnly: true },
      prohibited: { type: 'array', prefixItems: [false], items: { type: 'string' } },
      legacy: { type: 'array', prefixItems: [{ type: 'string' }] },
      pair,
    },
    additionalProperties: false,
  },
  Choice: { anyOf: [false, { type: 'integer' }] },
}

it('parses boolean schemas and compiles and runs the generated models and validators', async () => {
  // Keep the emitted module under the package so both tsc and Node resolve real Zod.
  const dir = mkdtempSync(join(process.cwd(), '.boolean-schemas-'))
  try {
    const input = join(dir, 'spec.json')
    writeFileSync(input, JSON.stringify({ ...makeSpec(), components: { schemas } }))
    const spec = await parseSpec(input)
    const models = generateTypes(spec).content
    const validators = generateZodSchemas(spec).content
    expect(models).toContain('type Matrix = (never[] | null)[]')
    expect(models).toContain('type ByRef = [(string)?]')
    expect(models).toContain('type Constrained = [(string)?]')
    expect(models).toContain('type Nested = (never[][] | null)[]')
    expect(models).toContain('type Strings = string[]')
    expect(models).toContain('interface FlaggedWritable {\n  value?: unknown\n}')
    expect(models).toContain('list?: [(FlaggedWritable)?][] | null')
    expect(models).toContain('type WithRestWritable = [string, ...FlaggedWritable[]]')
    expect(models).toContain('tuple?: [(FlaggedWritable)?] | null')
    expect(models).toContain('interface RejectedWritable {\n  value?: unknown\n}')
    expect(models).toContain('type NamedTupleWritable = [(FlaggedWritable)?]')
    expect(models).toContain('list?: NamedTupleWritable')
    expect(models).toContain('type NonemptyImpossible = never')
    expect(models).toContain('type AliasTupleWritable = [(FlaggedWritable)?]')
    expect(models).toContain('child?: FlaggedWritable')
    expect(models).toContain('innerTuple?: [(FlaggedWritable)?]')
    expect(models).toContain('outer?: [([(FlaggedWritable)?])?, ...unknown[]]')
    expect(models).toContain('type CompositeTupleWritable = [(FlaggedWritable | string)?]')
    expect(models).toContain('named?: NamedTupleWritable')
    expect(models).toContain('type Dict = Record<string, string>')
    expect(models).toContain('list?: [(NamedTupleWritable)?, ...unknown[]]')
    expect(models).toContain('type MixedArray = (Pair | string)[]')
    expect(models).toContain('type Anything = unknown')
    expect(models).toContain('type Nothing = never')
    expect(models).toContain('type Empty = never[]')
    expect(models).toContain('type Values = unknown[]')
    expect(models).toContain('type Pair = [Label, unknown]')
    expect(models).toContain('type PartialPair = [Label, (unknown)?]')
    expect(models).toContain('type Short = [(Label)?]')
    expect(models).toContain('type Impossible = never')
    expect(models).toContain('type Conflicting = never')
    expect(models).toContain('type OpenPair = [Label, unknown, ...unknown[]]')
    expect(models).toContain('type Open = [(string)?, ...unknown[]]')
    expect(models).toContain(
      'type Bounded = ([Label, unknown, ...unknown[]] & { 2: unknown; 4?: never })'
    )
    expect(models).toContain('legacy?: unknown[]')
    expect(models.match(/prohibited\?: \[\]/g)).toHaveLength(2)
    expect(models).toContain('type Single = [(unknown)?]')
    expect(models).toContain('data: unknown')
    expect(models).toContain('blocked?: never')
    expect(models.match(/pair\?: \[Label, unknown\]/g)).toHaveLength(2)

    const paths = [join(dir, 'models.ts'), join(dir, 'schemas.ts')]
    writeFileSync(
      paths[0]!,
      models +
        `
      // @ts-expect-error false rules out even the first union alternative
      const impossible: Unsatisfiable = 'no'
      type Expect<T extends true> = T
      type NestedRejects = Expect<[NestedImpossible | EmptyUnion] extends [never] ? true : false>
      type Closed = Intersected | UnrestrictedUnion
      type RejectsWrongItems = Expect<[1] extends Closed ? false : true>
      type RejectsRest = Expect<['ok', 2] extends Closed ? false : true>
      const empty: Intersected & UnrestrictedUnion = []
      const singleton: Intersected & UnrestrictedUnion = ['ok']
      type DisjointRejects = Expect<[Disjoint | DisjointAll] extends [never] ? true : false>
      type RejectsScalar = Expect<42 extends WriteTupleWritable ? false : true>
      type RejectsReadOnly = Expect<[{ serial: string }] extends WriteTupleWritable ? false : true>
      type RejectsExtra = Expect<[{}, {}] extends WriteTupleWritable ? false : true>
      const noItems: WriteTupleWritable & OpenPrefix = []
      const writableItem: WriteTupleWritable = [{ value: 1 }]
      const openTail: OpenPrefix & OpenMinimum = ['ok', 1]
      // @ts-expect-error allOf true preserves the tuple constraint
      const nonArray: Identity = 42
      const valid: Bounded = ['ok', 1, 2]
      // @ts-expect-error below minItems
      const short: Bounded = ['ok', 1]
      // @ts-expect-error above maxItems
      const long: Bounded = ['ok', 1, 2, 3, 4]
    `
    )
    writeFileSync(paths[1]!, validators)
    const program = ts.createProgram(paths, {
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      skipLibCheck: true,
      types: [],
    })
    expect(ts.getPreEmitDiagnostics(program).map((d) => d.messageText)).toEqual([])
    expect(program.emit().emitSkipped).toBe(false)
    const generated = await import(pathToFileURL(join(dir, 'schemas.js')).href)
    expect(models).toContain('type FlagDictWritable = Record<string, FlaggedWritable>')
    expect(models).toContain('type DictTupleWritable = [(FlagDictWritable)?]')
    expect(models).toContain('type Identity = [(string)?]')
    expect(generated.NodeSchema.parse(undefined)).toEqual({})
    expect(generated.NodeSchema.parse({})).toEqual({})
    expect(generated.NodeSchema.parse({ child: {} })).toEqual({ child: {} })
    // A one-way edge between independent cycles still uses the target's public default.
    const branch = { children: [] }
    expect(generated.ParentTreeSchema.parse({})).toEqual({ branch })
    expect(generated.ParentTreeSchema.parse({ children: [{}] })).toEqual({
      branch,
      children: [{ branch }],
    })
    expect(generated.ParentTreeSchema.safeParse({ branch: { score: 0 } }).success).toBe(false)
    // Neither side of a mutual cycle expands the other by default. Ordinary defaults remain.
    expect(generated.LeftSchema.parse(undefined)).toEqual({})
    expect(generated.BridgeSchema.parse({})).toEqual({})
    expect(generated.BridgeSchema.parse({ back: { right: {} } })).toEqual({
      back: { right: { branch, limit: 1 } },
    })
    expect(generated.RightSchema.parse(undefined)).toEqual({ branch, limit: 1 })
    expect(generated.LeftSchema.parse({ right: { left: {} } })).toEqual({
      right: { left: {}, branch, limit: 1 },
    })
    expect(generated.LeftSchema.safeParse({ right: { limit: 0 } }).success).toBe(false)
    for (const value of [undefined, [0]]) {
      expect(generated.BadScoresSchema.safeParse(value).success).toBe(false)
    }
    for (const value of [undefined, { score: 0 }]) {
      expect(generated.BadRecordSchema.safeParse(value).success).toBe(false)
    }
    expect(generated.GoodScoresSchema.parse(undefined)).toEqual([1])
    expect(generated.GoodRecordSchema.parse(undefined)).toEqual({ score: 1 })
    for (const value of ['ok', 1]) {
      expect(generated.PositiveIfNumericSchema.safeParse(value).success).toBe(true)
      expect(generated.ScoreTupleSchema.safeParse([value]).success).toBe(true)
    }
    expect(generated.PositiveIfNumericSchema.safeParse(0).success).toBe(false)
    for (const invalid of [[0], [2], [1, 1]]) {
      expect(generated.ScoreTupleSchema.safeParse(invalid).success).toBe(false)
    }
    expect(generated.UnsatisfiableSchema.safeParse('no').success).toBe(false)
    expect(generated.NestedImpossibleSchema.safeParse('no').success).toBe(false)
    expect(generated.EmptyUnionSchema.safeParse([]).success).toBe(false)
    for (const validator of [
      generated.DisjointSchema,
      generated.DisjointAllSchema,
      generated.OverlapSchema,
    ]) {
      expect(validator.safeParse(1).success).toBe(false)
      expect(validator.safeParse('text').success).toBe(false)
    }
    expect(generated.OpenPrefixSchema.safeParse([]).success).toBe(true)
    expect(generated.OpenPrefixSchema.safeParse(['ok', 1]).success).toBe(true)
    expect(generated.OpenPrefixSchema.safeParse([1]).success).toBe(false)
    expect(generated.OpenMinimumSchema.safeParse(['ok']).success).toBe(false)
    expect(generated.OpenMinimumSchema.safeParse(['ok', 1]).success).toBe(true)
    for (const validator of [
      generated.IdentitySchema,
      generated.ByRefSchema,
      generated.IntersectedSchema,
      generated.UnrestrictedUnionSchema,
    ]) {
      expect(validator.safeParse([]).success).toBe(true)
      expect(validator.safeParse(['ok']).success).toBe(true)
      expect(validator.safeParse(42).success).toBe(false)
      expect(validator.safeParse([1]).success).toBe(false)
      expect(validator.safeParse(['ok', 1]).success).toBe(false)
    }
    expect(generated.AnythingSchema).toBeInstanceOf(z.ZodUnknown)
    expect(generated.NothingSchema).toBeInstanceOf(z.ZodNever)
    expect(generated.SingleSchema.safeParse([]).success).toBe(true)
    expect(generated.SingleSchema.safeParse([1]).success).toBe(true)
    expect(generated.SingleSchema.safeParse([1, 2]).success).toBe(false)
    expect(generated.ByRefSchema.safeParse([]).success).toBe(true)
    expect(generated.ByRefSchema.safeParse(['ok', 1]).success).toBe(false)
    expect(generated.ConstrainedSchema.safeParse([1]).success).toBe(false)
    expect(generated.DescribedSchema.safeParse([]).success).toBe(true)
    expect(generated.WrapperSchema.safeParse([[[]]]).success).toBe(true)
    expect(generated.ViaAliasSchema.safeParse([]).success).toBe(true)
    expect(generated.StringsSchema.safeParse([1]).success).toBe(false)
    expect(generated.FlaggedSchema.safeParse({ unlisted: 1 }).success).toBe(false)
    for (const validator of [
      generated.ExclusiveSchema,
      generated.NestedExclusiveSchema,
      generated.IdentityExclusiveSchema,
      generated.ReferencedExclusiveSchema,
    ]) {
      expect(validator.safeParse('overlap').success).toBe(false)
      expect(validator.safeParse(42).success).toBe(true)
    }
    expect(generated.DeepSchema.safeParse({ outer: [] }).success).toBe(true)
    expect(generated.DeepSchema.safeParse({ outer: [[], 1] }).success).toBe(true)
    expect(generated.DeepSchema.safeParse({ outer: [[{}, {}]] }).success).toBe(false)
    expect(generated.EmptySchema.parse([])).toEqual([])
    expect(generated.EmptySchema.safeParse([1]).success).toBe(false)
    expect(generated.ExclusiveEmptySchema.safeParse([]).success).toBe(false)
    expect(generated.ExclusiveOpenSchema.safeParse([]).success).toBe(false)
    expect(generated.ExclusiveOpenSchema.safeParse([1]).success).toBe(true)
    expect(generated.ValuesSchema.parse([null, 1])).toEqual([null, 1])
    expect(generated.PacketSchema.safeParse({ data: null }).success).toBe(true)
    expect(generated.PacketSchema.safeParse({ data: 1, blocked: 0 }).success).toBe(false)
    expect(generated.ChoiceSchema.safeParse('no').success).toBe(false)
    expect(generated.PairSchema.safeParse(['ok', 1]).success).toBe(true)
    expect(generated.PairSchema.safeParse(['ok']).success).toBe(false)
    expect(generated.PairSchema.safeParse([1, 2]).success).toBe(false)
    expect(generated.PairSchema.safeParse(['ok', 1, 2]).success).toBe(false)
    expect(generated.PartialPairSchema.safeParse([]).success).toBe(false)
    expect(generated.PartialPairSchema.safeParse(['ok']).success).toBe(true)
    expect(generated.ShortSchema.safeParse([]).success).toBe(true)
    expect(generated.ShortSchema.safeParse(['ok', 1]).success).toBe(false)
    expect(generated.ImpossibleSchema.safeParse(['ok', 1]).success).toBe(false)
    expect(generated.OpenSchema.safeParse([]).success).toBe(true)
    expect(generated.OpenSchema.safeParse([1]).success).toBe(false)
    expect(generated.BoundedSchema.safeParse(['ok', 1]).success).toBe(false)
    expect(generated.BoundedSchema.safeParse(['ok', 1, 2]).success).toBe(true)
    expect(generated.BoundedSchema.safeParse(['ok', 1, 2, 3, 4]).success).toBe(false)
    expect(generated.OpenPairSchema.safeParse(['ok', 1, 2]).success).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

it.each([false, true])(
  'rejects impossible inline responses with unrelated component: %s',
  async (named) => {
    const dir = mkdtempSync(join(process.cwd(), '.boolean-schemas-'))
    try {
      const schema = { type: ['string', 'null'], allOf: [false] }
      const response = {
        description: 'result',
        content: { 'application/json': { schema: schema as never } },
      }
      const operation = {
        operationId: 'readTest',
        parameters: [null as never],
        responses: { 200: response },
      }
      const spec = makeSpec({ paths: { '/test': { get: operation } } })
      if (named) spec.components = { schemas: { Unrelated: true as never } }
      else delete spec.components
      const file = join(dir, 'schemas.mjs')
      writeFileSync(file, generateZodSchemas(spec).content)
      const { ReadTestSchema } = await import(pathToFileURL(file).href)
      expect(ReadTestSchema.safeParse('text').success).toBe(false)
      expect(ReadTestSchema.safeParse(null).success).toBe(false)
      expect(schema.allOf).toEqual([false])
      expect(schema.type).toEqual(['string', 'null'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

it('keeps definition pointers on the original component through composition and rejection', () => {
  const spec = makeSpec({
    components: {
      schemas: {
        Container: {
          ...closed,
          allOf: [true, { type: 'array' }],
          $defs: { Label: { type: 'string' } },
        } as never,
        Rejected: { allOf: [false], definitions: { Count: { type: 'integer' } } } as never,
        Box: {
          type: 'object',
          properties: { label: { type: 'string' }, denied: { type: 'string', allOf: [false] } },
          oneOf: [true, false],
        } as never,
        BoxText: { $ref: '#/components/schemas/Box/properties/label' },
        BoxDenied: { $ref: '#/components/schemas/Box/properties/denied' },
        Text: { $ref: '#/components/schemas/Container/$defs/Label' },
        Size: { $ref: '#/components/schemas/Rejected/definitions/Count' },
      },
    },
  })
  const models = generateTypes(spec).content
  expect(models).toContain('type Label = string')
  expect(models).toContain('type Count = number')
  expect(
    compileSingleFile(
      'models.ts',
      models +
        `
    const text: Text = 'ok'
    const size: Size = 2
    const label: BoxText = 'ok'
    // @ts-expect-error a pointer into a composed object still denotes a string
    const invalidLabel: BoxText = 1
    // @ts-expect-error the containing object keeps its own validation
    const invalidBox: Box = { label: 1 }
    type Expect<T extends true> = T
    type NestedTargetIsNormalized = Expect<[BoxDenied] extends [never] ? true : false>
    type NoNumber = Expect<number extends Text ? false : true>
    type NoString = Expect<string extends Size ? false : true>
  `
    )
  ).toEqual([])
})

it('counts tuple nesting before recursive walks even with boolean leaves', () => {
  let node: unknown = false
  for (let i = 0; i < 101; i++) {
    node = { type: 'array', prefixItems: [node], items: false }
  }
  expect(() =>
    assertBoundedDepth({ $ref: '#/components/schemas/Anything', items: node } as SchemaNode)
  ).toThrow('maximum supported depth')
  expect(() => assertBoundedDepth(node as SchemaNode)).toThrow('maximum supported depth')
})

it('rejects malformed tuple bounds before rendering', () => {
  const spec = makeSpec({
    components: { schemas: { Bad: { ...pair, items: true, maxItems: 'invalid' } as never } },
  })
  expect(() => generateTypes(spec)).toThrow('maxItems')
  expect(() => generateZodSchemas(spec)).toThrow('maxItems')
})
