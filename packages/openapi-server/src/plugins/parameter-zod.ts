import type { OpenAPIV3_1 } from 'openapi-types'
import {
  parameterType,
  isRef,
  resolveSchemaRef,
  exclusiveBound,
  numericEnum,
  stringEnum,
  hasMixedEnum,
  NUMERIC_LITERAL,
  INTEGER_WIRE,
  type QueryParam,
} from './shared.js'
import type { HeaderParam } from './operation-ir.js'

function formatToZodModifier(format: string): string | undefined {
  switch (format) {
    case 'uuid':
      return 'z.uuid()'
    case 'email':
      return 'z.email()'
    case 'uri':
    case 'url':
      return 'z.url()'
    case 'date-time':
      return 'z.iso.datetime({ offset: true })'
    default:
      return undefined
  }
}

/** Append .min/.max/.regex string constraints in a stable order. */
export function stringConstraintSuffix(p: {
  minLength?: number
  maxLength?: number
  pattern?: string
}): string {
  let s = ''
  if (typeof p.minLength === 'number' && Number.isFinite(p.minLength)) s += `.min(${p.minLength})`
  if (typeof p.maxLength === 'number' && Number.isFinite(p.maxLength)) s += `.max(${p.maxLength})`
  if (typeof p.pattern === 'string') {
    try {
      s += `.regex(/${new RegExp(p.pattern).source}/)`
    } catch {
      // Ignore an invalid regex, retaining the other constraints and routes.
    }
  }
  return s
}

/** Append .min/.max/.gt/.lt numeric constraints in a stable order. */
export function numberConstraintSuffix(p: {
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number | boolean
  exclusiveMaximum?: number | boolean
}): string {
  let s = ''
  if (typeof p.minimum === 'number' && Number.isFinite(p.minimum)) s += `.min(${p.minimum})`
  if (typeof p.maximum === 'number' && Number.isFinite(p.maximum)) s += `.max(${p.maximum})`
  const min = exclusiveBound(p.minimum, p.exclusiveMinimum),
    max = exclusiveBound(p.maximum, p.exclusiveMaximum)
  if (Number.isFinite(min)) s += '.gt(' + min + ')'
  if (Number.isFinite(max)) s += '.lt(' + max + ')'
  return s
}

// Number('') is 0. Check the wire syntax before coercion or enum membership.
function numericCheck(members?: number[], wire = false): string {
  if (!members) return ''
  if (!members.length) return '.refine(() => false)'
  const value = wire ? 'Number(v)' : 'v'
  const guard = wire ? NUMERIC_LITERAL + '.test(v) && ' : ''
  return '.refine((v) => ' + guard + JSON.stringify(members) + '.includes(' + value + '))'
}

/** Keep the bracket parser static; the parameter name is only a runtime argument. */
export function emitBracketQueryHelper(
  lines: string[],
  operations: { queryParams: QueryParam[] }[]
): void {
  if (!operations.some((op) => op.queryParams.some((q) => q.isDeepObject))) return
  lines.push(
    'function _bracketQuery(query: Record<string, unknown>, name: string, first: boolean | string[], includeDirect = false) {',
    '  if (includeDirect && Object.hasOwn(query, name)) return query[name]',
    "  const prefix = name + '['",
    '  return Object.fromEntries(Object.entries(query)',
    "    .filter(([key]) => key.startsWith(prefix) && key.endsWith(']'))",
    '    .map(([key, value]) => [key.slice(prefix.length, -1), (first === true || (first && !first.includes(key.slice(prefix.length, -1)))) && Array.isArray(value) ? value[0] : value]))',
    '}',
    ''
  )
}

// Check integrality in decimal before Number can round a fractional wire value.
// A positive exponent moves the point right; trailing zeros absorb negative shifts.
export function emitIntegerInput(
  lines: string[],
  operations: { queryParams: QueryParam[] }[]
): void {
  const needsCheck = (q: QueryParam): boolean =>
    !!(
      q.integer ||
      (!q.delimiterStyle && q.itemConstraints?.integer) ||
      q.deepObjectProperties?.some(needsCheck)
    )
  if (!operations.some((op) => op.queryParams.some(needsCheck))) return
  lines.push(
    'function _integerInput(value: unknown) {',
    "  if (typeof value !== 'string') return typeof value === 'number' ? value : NaN",
    '  const text = value.trim()',
    '  if (!' + NUMERIC_LITERAL + '.test(text)) return NaN',
    "  const [mantissa = '', exponent = '0'] = text.split(/[eE]/)",
    "  const [whole = '', fraction = ''] = mantissa.split('.')",
    "  const digits = (whole + fraction).replace(/^[+-]/, '')",
    '  let end = digits.length',
    "  while (end && digits[end - 1] === '0') end--",
    '  return end === 0 || fraction.length - (digits.length - end) <= Number(exponent) ? value : NaN',
    '}',
    ''
  )
}

function numericParamExpr(
  members: number[] | undefined,
  constraints: string,
  integer?: boolean
): string {
  const base =
    (members ? 'z.coerce.number<string>()' : 'z.coerce.number()') +
    constraints +
    (integer ? '.int()' : '')
  const expr = members
    ? 'z.string().regex(' + NUMERIC_LITERAL + ').pipe(' + base + numericCheck(members) + ')'
    : base
  return integer ? 'z.preprocess(_integerInput, ' + expr + ')' : expr
}

/** Preserve the original wire string and compare integer bounds without Number rounding. */
function integerWireExpr(
  members: number[] | undefined,
  p: Parameters<typeof numberConstraintSuffix>[0]
): string {
  const checks: string[] = []
  const bounds = [
    ['>=', p.minimum],
    ['<=', p.maximum],
    ['>', exclusiveBound(p.minimum, p.exclusiveMinimum)],
    ['<', exclusiveBound(p.maximum, p.exclusiveMaximum)],
  ] as const
  for (const [operator, bound] of bounds) {
    if (Number.isFinite(bound)) checks.push('n ' + operator + ' ' + bound)
  }
  if (members?.length === 0) return 'z.never()'
  if (members) checks.push(JSON.stringify(members) + '.some(m => BigInt(m) === n)')
  const syntax = INTEGER_WIRE.toString()
  const base = 'z.string().regex(' + syntax + ')'
  if (!checks.length) return base
  return (
    base +
    '.refine(v => { if (!' +
    syntax +
    '.test(v)) return false; const n = BigInt(v.split(".")[0]!); return ' +
    checks.join(' && ') +
    ' })'
  )
}

/** Check numeric ranges without changing the service-facing string. */
function numericWireExpr(members: number[] | undefined, bounds: string): string {
  const base = 'z.string()' + numericCheck(members, true)
  if (members) return base
  if (!bounds) return base
  return (
    base +
    '.regex(' +
    NUMERIC_LITERAL +
    ').refine(v => z.number()' +
    bounds +
    '.safeParse(Number(v)).success)'
  )
}

function numericAlternative(schema: OpenAPIV3_1.SchemaObject): string {
  return schema.type === 'integer'
    ? integerWireExpr(undefined, schema)
    : numericWireExpr(undefined, numberConstraintSuffix(schema) + '.finite()')
}

/** Apply string checks before narrowing to an enum: ZodEnum has no string methods. */
function stringParamExpr(p: Omit<HeaderParam, 'required' | 'rawName' | 'default'>): string {
  const base = (formatToZodModifier(p.format ?? '') ?? 'z.string()') + stringConstraintSuffix(p)
  if (p.enum?.length === 0) return 'z.never()'
  if (!p.enum) {
    let expr = base + numericCheck(p.numericEnum, true)
    if (p.allowBooleanWire) expr += '.or(z.enum(["true", "false"]))'
    if (p.numberAlternative) expr += '.or(' + numericAlternative(p.numberAlternative) + ')'
    return expr
  }
  const values = 'z.enum([' + p.enum.map((v) => JSON.stringify(v)).join(', ') + '])'
  return base === 'z.string()' ? values : base + '.pipe(' + values + ')'
}

// A union can name structured types yet only permit scalar enum members.
// Intersect the two constraints before opting out of scalar validation.
function allowsStructuredPath(
  s: OpenAPIV3_1.SchemaObject,
  spec: OpenAPIV3_1.Document,
  visited = new WeakSet<object>()
): boolean {
  const types = [s.type].flat()
  if (s.enum?.length) {
    return s.enum.some((value: unknown) => {
      if (value === null || typeof value !== 'object') return false
      return s.type === undefined || types.includes(Array.isArray(value) ? 'array' : 'object')
    })
  }
  return (
    types.includes('object') ||
    types.includes('array') ||
    (s.type === undefined &&
      ('properties' in s ||
        'items' in s ||
        'additionalProperties' in s ||
        [s.oneOf, s.anyOf, s.allOf].some(
          (branches) =>
            Array.isArray(branches) &&
            branches.some((branch) => {
              // Each original edge has fixed siblings. Traverse it once, even if a
              // reference resolves to a fresh merged object on each visit.
              if (!branch || typeof branch !== 'object' || visited.has(branch)) return false
              visited.add(branch)
              const child = resolveSchemaRef(branch, spec)
              return !!child && !isRef(child) && allowsStructuredPath(child, spec, visited)
            })
        )))
  )
}

export function pathSchemaExpr(
  s: OpenAPIV3_1.SchemaObject,
  param: OpenAPIV3_1.ParameterObject,
  spec: OpenAPIV3_1.Document
): string {
  // Structured segments are opaque: exploded matrix objects use property
  // names instead of the parameter name (e.g. ;role=admin).
  if (allowsStructuredPath(s, spec)) return 'z.string()'
  const scalar = pathScalarExpr(s)
  const prefix =
    param.style === 'matrix' ? ';' + param.name + '=' : param.style === 'label' ? '.' : ''
  if (!prefix) return scalar
  if (param.style === 'matrix') {
    const bare = JSON.stringify(prefix.slice(0, -1))
    return `z.string().refine(v => (v === ${bare} || v.startsWith(${JSON.stringify(prefix)})) && ${scalar}.safeParse(v.slice(${prefix.length})).success)`
  }
  // Validate the scalar payload but forward the original serialized segment.
  return `z.string().startsWith(${JSON.stringify(prefix)}).refine(v => ${scalar}.safeParse(v.slice(${prefix.length})).success)`
}

function pathScalarExpr(s: OpenAPIV3_1.SchemaObject): string {
  const type = parameterType(s.type, s.enum)
  const values = stringEnum(s)
  if (type === 'boolean') return stringParamExpr({ enum: values ?? ['true', 'false'] })
  if (type === 'integer') return integerWireExpr(numericEnum(s.enum, s), s)
  if (type === 'number') {
    return numericWireExpr(numericEnum(s.enum, s), numberConstraintSuffix(s) + '.finite()')
  }
  if (hasMixedEnum(s)) return stringParamExpr({ enum: values })
  if (type !== 'string' && !values) return 'z.string()'
  return stringParamExpr({ ...s, enum: values })
}

export function wireParamZodExpr(p: HeaderParam): string {
  const expr = p.numericSchema
    ? parameterType(p.numericSchema.type) === 'integer'
      ? integerWireExpr(p.numericEnum, p.numericSchema)
      : numericWireExpr(p.numericEnum, numberConstraintSuffix(p.numericSchema) + '.finite()')
    : stringParamExpr(p)
  if (p.default !== undefined) return expr + '.default(' + JSON.stringify(p.default) + ')'
  return expr + (p.required ? '' : '.optional()')
}

const QUERY_BOOL_EXPR = "z.enum(['true', 'false']).transform((v) => v === 'true')"

function booleanParamExpr(base: string, members?: string[]): string {
  if (!members) return base
  if (!members.length) return 'z.never()'
  return base + '.refine(v => ' + JSON.stringify(members) + '.includes(String(v)))'
}

type BooleanInput = 'parsed' | 'raw'
function queryParamItemExpr(param: QueryParam, bool: string): string {
  if (param.itemsTsType === 'number') {
    const constraints = param.itemConstraints ?? {}
    const bounds = numberConstraintSuffix(constraints)
    if (!param.delimiterStyle)
      return numericParamExpr(param.numericItemsEnum, bounds, constraints.integer)
    return constraints.integer
      ? integerWireExpr(param.numericItemsEnum, constraints)
      : numericWireExpr(param.numericItemsEnum, bounds + '.finite()')
  }
  if (param.itemsTsType === 'boolean' && !param.delimiterStyle)
    return booleanParamExpr(bool, param.itemsEnum)
  return stringParamExpr({ ...param.itemConstraints, enum: param.itemsEnum })
}

function queryParamBaseExpr(param: QueryParam, input: BooleanInput): string {
  const bool = input === 'raw' ? QUERY_BOOL_EXPR : 'z.boolean()'
  if (param.isDeepObject === true && param.deepObjectProperties !== undefined) {
    const propFields = param.deepObjectProperties.map((p) => {
      const base = queryParamBaseExpr(p, 'raw')
      const coerced = p.isArray
        ? 'z.preprocess(v => typeof v === "string" ? [v] : v, ' + base + ')'
        : base
      const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(p.name) ? p.name : JSON.stringify(p.name)
      return `${key}: ${coerced}${p.required ? '' : '.optional()'}`
    })
    return `z.object({ ${propFields.join(', ')} })`
  }
  if (param.isArray || param.delimiterStyle) {
    return `z.array(${queryParamItemExpr(param, bool)})`
  }
  if (param.tsType === 'number')
    return numericParamExpr(param.numericEnum, numberConstraintSuffix(param), param.integer)
  if (param.tsType === 'boolean') return booleanParamExpr(bool, param.enum)
  return stringParamExpr(param)
}

export function queryParamZodExpr(param: QueryParam, input: BooleanInput): string {
  const base = queryParamBaseExpr(param, input)
  // Empty bracket maps denote absence. Preserve the legacy {} for optional
  // objects with only optional children; otherwise validate presence explicitly.
  if (
    param.isDeepObject &&
    (param.required ||
      param.tsType === 'never' ||
      param.deepObjectProperties?.some((p) => p.required))
  ) {
    const validator = param.required ? base : base + '.optional()'
    return `z.preprocess(v => v && typeof v === 'object' && !Object.keys(v).length ? undefined : v, ${validator})`
  }
  if (!param.required && param.default !== undefined) {
    return `${base}.default(${JSON.stringify(param.default)})`
  }
  return param.required ? base : base + '.optional()'
}
