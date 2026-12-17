import type { OpenAPIV3_1 } from 'openapi-types'
import {
  parameterType,
  exclusiveBound,
  numericEnum,
  stringEnum,
  NUMERIC_LITERAL,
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
      return 'z.iso.datetime()'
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

function numericParamExpr(members?: number[], constraints = ''): string {
  const base = (members ? 'z.coerce.number<string>()' : 'z.coerce.number()') + constraints
  return members
    ? 'z.string().regex(' + NUMERIC_LITERAL + ').pipe(' + base + numericCheck(members) + ')'
    : base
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

/** Apply string checks before narrowing to an enum: ZodEnum has no string methods. */
function stringParamExpr(p: Omit<HeaderParam, 'required' | 'rawName' | 'default'>): string {
  const base = (formatToZodModifier(p.format ?? '') ?? 'z.string()') + stringConstraintSuffix(p)
  if (p.enum?.length === 0) return 'z.never()'
  if (!p.enum) return base + numericCheck(p.numericEnum, true)
  const values = 'z.enum([' + p.enum.map((v) => JSON.stringify(v)).join(', ') + '])'
  return base === 'z.string()' ? values : base + '.pipe(' + values + ')'
}

export function pathSchemaExpr(s: OpenAPIV3_1.SchemaObject): string {
  const type = parameterType(s.type, s.enum)
  const values = stringEnum(s.enum, s.type)
  if (type === 'boolean') return stringParamExpr({ enum: values ?? ['true', 'false'] })
  if (type === 'integer' || type === 'number') {
    return numericWireExpr(
      numericEnum(s.enum, s),
      numberConstraintSuffix(s) + (type === 'integer' ? '.int()' : '.finite()')
    )
  }
  if (type !== 'string' && !values) return 'z.string()'
  return stringParamExpr({ ...s, enum: values })
}

export function wireParamZodExpr(p: HeaderParam): string {
  const expr = p.numericSchema
    ? numericWireExpr(
        p.numericEnum,
        numberConstraintSuffix(p.numericSchema) +
          ([p.numericSchema.type].flat().includes('integer') ? '.int()' : '.finite()')
      )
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
    const emit = param.delimiterStyle ? numericWireExpr : numericParamExpr
    const suffix = param.itemConstraints?.integer
      ? '.int()'
      : param.delimiterStyle
        ? '.finite()'
        : ''
    return emit(
      param.numericItemsEnum,
      numberConstraintSuffix(param.itemConstraints ?? {}) + suffix
    )
  }
  if (param.itemsTsType === 'boolean' && !param.delimiterStyle)
    return booleanParamExpr(bool, param.itemsEnum)
  return stringParamExpr({ ...param.itemConstraints, enum: param.itemsEnum })
}

function queryParamBaseExpr(param: QueryParam, input: BooleanInput): string {
  const bool = input === 'raw' ? QUERY_BOOL_EXPR : 'z.boolean()'
  if (param.isDeepObject === true && param.deepObjectProperties !== undefined) {
    const propFields = param.deepObjectProperties.map((p) => {
      const coerced = queryParamBaseExpr(p, 'raw')
      const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(p.name) ? p.name : JSON.stringify(p.name)
      return `${key}: ${coerced}.optional()`
    })
    return `z.object({ ${propFields.join(', ')} })`
  }
  if (param.isArray || param.delimiterStyle) {
    return `z.array(${queryParamItemExpr(param, bool)})`
  }
  if (param.tsType === 'number')
    return numericParamExpr(
      param.numericEnum,
      numberConstraintSuffix(param) + (param.integer ? '.int()' : '')
    )
  if (param.tsType === 'boolean') return booleanParamExpr(bool, param.enum)
  return stringParamExpr(param)
}

export function queryParamZodExpr(param: QueryParam, input: BooleanInput): string {
  const base = queryParamBaseExpr(param, input)
  if (!param.required && param.default !== undefined) {
    return `${base}.default(${JSON.stringify(param.default)})`
  }
  return param.required ? base : base + '.optional()'
}
