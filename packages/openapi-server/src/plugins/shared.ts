import type { OpenAPIV3_1 } from 'openapi-types'
import { toTypeName, resolveBodyRefToWritableName } from 'openapi-zod-ts'

type ReferenceObject = OpenAPIV3_1.ReferenceObject
type ParameterObject = OpenAPIV3_1.ParameterObject
type RequestBodyObject = OpenAPIV3_1.RequestBodyObject

export const SUPPORTED_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const
export type SupportedMethod = (typeof SUPPORTED_METHODS)[number]

// ── Ref helpers ───────────────────────────────────────────────────────────────

export function isRef(obj: unknown): obj is ReferenceObject {
  return typeof obj === 'object' && obj !== null && '$ref' in obj
}

/** True for a non-null, non-array object: the only shape a schema, parameter or path item takes. */
function isObjectNode(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function refToName(ref: string): string {
  const parts = ref.split('/')
  return toTypeName(parts[parts.length - 1]!)
}

// ── Path helpers ──────────────────────────────────────────────────────────────

/**
 * Extract path param names from an OpenAPI path string in template order.
 * Returns raw names as they appear in the path (e.g. 'job-id', not 'jobId').
 * Callers that need valid TypeScript identifiers must sanitize with sanitizeOperationId.
 */
export function extractPathParamsFromPath(path: string): string[] {
  const matches = path.match(/\{([^}]+)\}/g)
  if (matches === null) return []
  // Keep raw param names: they are used in c.req.param() which must match
  // the actual Hono route pattern (e.g. :job-id requires c.req.param('job-id'))
  return matches.map((m) => m.slice(1, -1))
}

// ── Param resolution ──────────────────────────────────────────────────────────

export function resolveParam(
  p: ParameterObject | ReferenceObject,
  spec: OpenAPIV3_1.Document
): ParameterObject | undefined {
  const prefix = '#/components/parameters/'
  const seen = new Set<string>()
  while (isRef(p)) {
    const ref = p.$ref
    if (typeof ref !== 'string' || !ref.startsWith(prefix) || seen.has(ref)) return undefined
    seen.add(ref)
    const target = ownComponent(spec.components?.parameters, ref.slice(prefix.length))
    if (!target || !isObjectNode(target)) return undefined
    p = target
  }
  let parameter = p
  if (typeof p?.schema === 'boolean' && allowsRefSiblings(spec)) {
    parameter = { ...p, schema: booleanParameterSchema(p.schema) as ParameterObject['schema'] }
  }
  return validParameter(parameter, seen.size > 0) ? parameter : undefined
}

/** Look up one raw component key, never a generated type name or a nested pointer. */
function ownComponent<T>(entries: Record<string, T> | undefined, key: string): T | undefined {
  if (
    !key ||
    key.includes('/') ||
    !entries ||
    !isObjectNode(entries) ||
    !Object.hasOwn(entries, key)
  )
    return undefined
  return entries[key]
}

function validParameter(p: ParameterObject, component: boolean): boolean {
  if (!isObjectNode(p) || typeof p.name !== 'string' || !p.name.trim()) return false
  if (!['query', 'header', 'cookie', 'path'].includes(p.in)) return false
  return validParameterFlags(p) && validParameterSchema(p, component)
}

const styles: Record<string, readonly string[]> = {
  path: ['simple', 'matrix', 'label'],
  query: ['form', 'spaceDelimited', 'pipeDelimited', 'deepObject'],
  header: ['simple'],
  cookie: ['form'],
}
function validParameterFlags(p: ParameterObject): boolean {
  if (p.in === 'path' && p.required !== true) return false
  if (p.required !== undefined && typeof p.required !== 'boolean') return false
  if (p.explode !== undefined && typeof p.explode !== 'boolean') return false
  return p.style === undefined || styles[p.in].includes(p.style)
}

const schemaTypes = new Set(['string', 'number', 'integer', 'array', 'boolean', 'object', 'null'])
function validSchemaType(type: unknown): boolean {
  if (type === undefined) return true
  const types = Array.isArray(type) ? type : [type]
  return types.length > 0 && types.every((t) => schemaTypes.has(t))
}

function validPattern(pattern: unknown): boolean {
  if (pattern === undefined) return true
  if (typeof pattern !== 'string') return false
  try {
    return !!new RegExp(pattern)
  } catch {
    return false
  }
}

function validConstraints(node: OpenAPIV3_1.SchemaObject): boolean {
  const lengths = [node.minLength, node.maxLength]
  if (lengths.some((n) => n !== undefined && (!Number.isInteger(n) || n < 0))) return false
  const exclusive = [node.exclusiveMinimum, node.exclusiveMaximum].filter(
    (n) => typeof n !== 'boolean'
  )
  const bounds = [node.minimum, node.maximum, ...exclusive]
  if (bounds.some((n) => n !== undefined && !Number.isFinite(n))) return false
  if (!validPattern(node.pattern)) return false
  return node.format === undefined || typeof node.format === 'string'
}

function validSchemaNode(schema: unknown): boolean {
  const node = schema as OpenAPIV3_1.SchemaObject
  return (
    isObjectNode(schema) &&
    (node.enum === undefined || Array.isArray(node.enum)) &&
    validSchemaType(node.type) &&
    validConstraints(node) &&
    (!isRef(schema) || (typeof schema.$ref === 'string' && schema.$ref.trim().length > 0))
  )
}

function validParameterSchema(p: ParameterObject, component: boolean): boolean {
  // Preserve the plain-string fallback for inline declarations without a schema.
  if (p.schema === undefined && p.content === undefined) return !component
  if (p.schema !== undefined) return validSchemaNode(p.schema) && p.content === undefined
  if (!isObjectNode(p.content)) return false
  const media = Object.values(p.content!)
  return media.length === 1 && isObjectNode(media[0])
}

function usableSchema(
  schema: ReturnType<typeof resolveSchemaRef>,
  spec: OpenAPIV3_1.Document,
  allowFallback: boolean
): boolean {
  if (!schema || isRef(schema)) return allowFallback
  if (!validSchemaNode(schema)) return false
  if (allowFallback) return true
  if (schema.properties !== undefined) {
    if (!isObjectNode(schema.properties)) return false
    if (!Object.values(schema.properties).every((p) => validChild(p, spec))) return false
  }
  if (!('items' in schema)) return true
  return validChild(schema.items, spec)
}
function validChild(
  child: OpenAPIV3_1.SchemaObject | ReferenceObject | undefined,
  spec: OpenAPIV3_1.Document
): boolean {
  const resolved = resolveSchemaRef(child, spec)
  return !!resolved && !isRef(resolved) && validSchemaNode(resolved)
}

/** Resolve before comparing identity: an operation replaces the whole inherited parameter. */
export function effectiveOperation(
  item: Record<string, unknown>,
  method: SupportedMethod,
  spec: OpenAPIV3_1.Document
): OpenAPIV3_1.OperationObject | undefined {
  const operation = item[method] as OpenAPIV3_1.OperationObject
  if (!isObjectNode(operation)) return undefined
  const parameters = new Map<string, ParameterObject>()
  const lists = [item.parameters, operation.parameters].filter(Array.isArray)
  for (const entry of lists.flat()) {
    const param = resolveParam(entry, spec)
    if (!param) continue
    const name = param.in === 'header' ? param.name.toLowerCase() : param.name
    const key = param.in + ':' + name
    const schema = resolveSchemaRef(param.schema, spec)
    // Unresolved schemas keep their standalone string fallback, but cannot erase a declaration.
    if (!usableSchema(schema, spec, !!param.content || (!isRef(entry) && !parameters.has(key))))
      continue
    parameters.set(key, {
      ...param,
      schema: schema as ParameterObject['schema'],
    })
  }
  return { ...operation, parameters: [...parameters.values()] }
}

const COMPONENT_SCHEMA_REF_PREFIX = '#/components/schemas/'

/**
 * OpenAPI 3.1 and later allow keywords next to a `$ref`; 3.0.x says they SHALL be ignored. A
 * document whose `openapi` field is missing or not a version number gets the 3.0 reading, which
 * carries the fewest constraints.
 */
function allowsRefSiblings(spec: OpenAPIV3_1.Document): boolean {
  const version = /^(\d+)\.(\d+)/.exec(spec.openapi)
  if (version === null) return false
  const [major, minor] = [Number(version[1]), Number(version[2])]
  return major > 3 || (major === 3 && minor >= 1)
}

/** Keywords written next to a `$ref`: everything but `$ref` itself. */
function siblingKeywords(ref: ReferenceObject): Record<string, unknown> {
  return Object.fromEntries(Object.entries(ref).filter(([key]) => key !== '$ref'))
}

// A false schema accepts no HTTP value. A null-only enum already emits never
// in both service and validator, unlike an empty enum (historically ignored).
const rejectParameter: OpenAPIV3_1.SchemaObject = { enum: [null] }
function booleanParameterSchema(value: boolean): OpenAPIV3_1.SchemaObject {
  return value ? {} : rejectParameter
}

function schemaNode(
  value: OpenAPIV3_1.SchemaObject | ReferenceObject | undefined,
  spec: OpenAPIV3_1.Document
) {
  if (typeof value === 'boolean' && allowsRefSiblings(spec)) return booleanParameterSchema(value)
  return isObjectNode(value) ? value : undefined
}

/**
 * The schema a `#/components/schemas/<Name>` ref points to, or undefined when the ref points
 * elsewhere (another section, an external file) or the component is not an object schema. Only the
 * spec's own components count: `#/components/schemas/toString` is no member of Object.prototype.
 */
function componentSchema(
  spec: OpenAPIV3_1.Document,
  refStr: string
): OpenAPIV3_1.SchemaObject | ReferenceObject | undefined {
  if (typeof refStr !== 'string' || !refStr.startsWith(COMPONENT_SCHEMA_REF_PREFIX))
    return undefined
  const target = ownComponent(
    spec.components?.schemas,
    refStr.slice(COMPONENT_SCHEMA_REF_PREFIX.length)
  )
  return schemaNode(target, spec)
}

/** Assertions on both sides of a 3.1 schema ref apply. Intersect like bounds;
 * The parameter renderer emits inclusive and exclusive keywords independently. */
function mergeSchemaKeywords(inner: Record<string, unknown>, outer: Record<string, unknown>) {
  const merged = { ...inner, ...outer }
  for (const key of ['minimum', 'exclusiveMinimum', 'maximum', 'exclusiveMaximum']) {
    const a = inner[key]
    const b = outer[key]
    if (typeof a === 'number' && typeof b === 'number') {
      merged[key] =
        key === 'minimum' || key === 'exclusiveMinimum' ? Math.max(a, b) : Math.min(a, b)
    }
  }
  return merged
}

/**
 * Resolve a schema that is a `$ref` to `#/components/schemas/<Name>` to that component schema,
 * following `$ref` to `$ref` chains. In OpenAPI 3.1 and later, keywords written next to a `$ref`
 * intersect numeric ranges, the outermost ref winning otherwise, and the result is a new merged object; in 3.0.x
 * they are ignored. Without keywords to merge the result is the component schema itself.
 *
 * Anything that does not resolve is returned unchanged, as the original `$ref`: an inline schema,
 * a ref to another section or an external file, a component that does not exist, and a chain that
 * loops back on itself. Callers check isRef on the result to tell whether resolution happened.
 */
export function resolveSchemaRef(
  schema: OpenAPIV3_1.SchemaObject | ReferenceObject | undefined,
  spec: OpenAPIV3_1.Document
): OpenAPIV3_1.SchemaObject | ReferenceObject | undefined {
  schema = schemaNode(schema, spec)
  if (!isRef(schema)) return schema
  const keepSiblings = allowsRefSiblings(spec)
  const visited = new Set<string>()
  let overrides: Record<string, unknown> = {}
  let current: OpenAPIV3_1.SchemaObject | ReferenceObject = schema
  while (isRef(current)) {
    const refStr: string = current.$ref
    if (visited.has(refStr)) return schema
    visited.add(refStr)
    const target = componentSchema(spec, refStr)
    if (target === undefined) return schema
    if (target === rejectParameter) return target
    if (keepSiblings) overrides = mergeSchemaKeywords(siblingKeywords(current), overrides)
    current = target
  }
  return Object.keys(overrides).length === 0
    ? current
    : mergeSchemaKeywords({ ...current }, overrides)
}

// ── Service name ──────────────────────────────────────────────────────────────

export function deriveServiceName(spec: OpenAPIV3_1.Document): string {
  const title = spec.info?.title ?? ''
  const pascal = title
    .replace(/[^a-zA-Z0-9 ]/g, '')
    .split(/\s+/)
    .filter((s) => s.length > 0)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('')
  if (pascal.length === 0) return 'ApiService'
  // Guard against numeric-start identifiers (e.g. '1Password Connect' -> '_1PasswordConnect')
  const safePascal = /^[0-9]/.test(pascal) ? `_${pascal}` : pascal
  if (safePascal.endsWith('Service')) return safePascal
  return `${safePascal}Service`
}

// ── Operation ID sanitization ─────────────────────────────────────────────────

/**
 * Converts a raw operationId into a valid camelCase JS identifier.
 * Handles kebab-case, snake_case, dots, spaces, parens, braces and other
 * non-alphanumeric separators found in real-world OpenAPI specs.
 * e.g. "post-applePay-sessions"    -> "postApplePaySessions"
 * e.g. "calendar.calendars.insert" -> "calendarCalendarsInsert"
 * e.g. "Get User Profile"          -> "getUserProfile"
 * e.g. "forgotPassword(oneTimeCode)" -> "forgotPasswordOneTimeCode"
 */
export function sanitizeOperationId(id: string): string {
  const parts = id
    .replace(/'/g, '') // strip apostrophes without splitting ("user's" -> "users")
    .split(/[^a-zA-Z0-9]+/) // split on any non-alphanumeric sequence
    .filter(Boolean)
  if (parts.length === 0) return 'unknown'
  const [first = '', ...rest] = parts
  const camel =
    first.charAt(0).toLowerCase() +
    first.slice(1) +
    rest.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('')
  // If result starts with a digit, prefix with underscore
  return /^[0-9]/.test(camel) ? `_${camel}` : camel
}

// ── Method name derivation ────────────────────────────────────────────────────

export function deriveMethodName(
  operationId: string | undefined,
  method: string,
  path: string
): string {
  if (operationId !== undefined && operationId.length > 0) {
    return sanitizeOperationId(operationId)
  }
  return deriveOperationName(method, path)
}

export function deriveOperationName(method: string, path: string): string {
  const prefixMap: Record<string, string> = {
    get: 'get',
    post: 'create',
    put: 'update',
    patch: 'patch',
    delete: 'delete',
  }
  const prefix = prefixMap[method] ?? method

  const segments = path.replace(/^\/api\/v\d+\//, '').replace(/^\//, '')
  const parts = segments.split('/').map((seg) => {
    // Handle mixed segments like "{maxLat}.{format}": extract each {param} inside
    const paramMatches = seg.match(/\{([^}]+)\}/g)
    if (paramMatches !== null && !(seg.startsWith('{') && seg.endsWith('}'))) {
      return paramMatches
        .map((m) => {
          const name = sanitizeOperationId(m.slice(1, -1))
          return 'By' + name.charAt(0).toUpperCase() + name.slice(1)
        })
        .join('')
    }
    if (seg.startsWith('{') && seg.endsWith('}')) {
      const name = seg.slice(1, -1)
      const sanitized = sanitizeOperationId(name)
      return 'By' + sanitized.charAt(0).toUpperCase() + sanitized.slice(1)
    }
    return toTypeName(seg)
  })

  return prefix + parts.join('')
}

// ── Param name normalization ───────────────────────────────────────────────────

/** Normalize a raw query param name to a valid TypeScript identifier.
 *  Strips trailing [] (array marker), converts separators to camelCase.
 */
export function normalizeParamName(name: string): string {
  // Split on non-alphanumeric sequences to avoid polynomial ReDoS from [^x]+y patterns.
  const stripped = name.replace(/\[\]$/, '').replace(/'/g, '')
  const parts = stripped.split(/[^a-zA-Z0-9]+/).filter(Boolean)
  if (parts.length === 0) return '_'
  const camel = parts
    .map((part, i) => (i === 0 ? part : part[0].toUpperCase() + part.slice(1)))
    .join('')
  return /^[^a-zA-Z_$]/.test(camel) ? `_${camel}` : camel
}

// ── Schema type helpers ───────────────────────────────────────────────────────

export function parameterType(type: OpenAPIV3_1.SchemaObject['type'], members?: unknown) {
  if (Array.isArray(members) && members.length && members.every((v) => v === null)) return undefined
  if (type === undefined && booleanMembers(members)) return 'boolean'
  if (type === undefined && numericEnum(members)) return 'number'
  if (!Array.isArray(type)) return type
  const types = type.filter((t) => t !== 'null')
  return types.length === 1 ? types[0] : undefined
}

export function schemaToTsType(
  schema: OpenAPIV3_1.SchemaObject | ReferenceObject | undefined
): string {
  if (schema === undefined || isRef(schema)) return 'string'
  const s = schema as OpenAPIV3_1.SchemaObject
  const members = stringEnum(s)
  const type = parameterType(s.type, s.enum)
  if (type === 'integer') return 'number'
  if (type === 'boolean' || type === 'number') return type
  if (type === 'array') return 'string[]'
  return members ? members.map((v) => JSON.stringify(v)).join(' | ') || 'never' : 'string'
}

// ── Query params ──────────────────────────────────────────────────────────────

export interface QueryParam {
  name: string
  /** Raw parameter name as it appears in the spec (before normalizeParamName). */
  rawName: string
  tsType: string
  required: boolean
  /** Allowed values from the schema enum constraint. */
  enum?: string[]
  numericEnum?: number[]
  /** Inclusive minimum from schema.minimum. */
  minimum?: number
  /** Inclusive maximum from schema.maximum. */
  maximum?: number
  /** Exclusive minimum from schema.exclusiveMinimum (numeric form, OpenAPI 3.1). */
  exclusiveMinimum?: number
  /** Exclusive maximum from schema.exclusiveMaximum (numeric form, OpenAPI 3.1). */
  exclusiveMaximum?: number
  /** Minimum string length from schema.minLength. */
  minLength?: number
  /** Maximum string length from schema.maxLength. */
  maxLength?: number
  /** Regex pattern from schema.pattern. */
  pattern?: string
  /**
   * Delimiter style for array query params with explode:false.
   * 'csv' = comma (style:form + explode:false), 'ssv' = space, 'psv' = pipe.
   * When set, the raw query string value must be split on the delimiter before Zod validation.
   */
  delimiterStyle?: 'csv' | 'ssv' | 'psv'
  /**
   * When true, this param uses style:deepObject (e.g. filter[gte]=10&filter[lte]=20).
   * The router must collect all name[key]=value query entries and assemble them into a
   * nested object before Zod validation.
   */
  isDeepObject?: boolean
  /**
   * For deepObject params: property names and their types from the schema object.
   * Used to emit typed coercion (e.g. z.coerce.number()) per property.
   */
  deepObjectProperties?: QueryParam[]
  /**
   * When true, this param is a plain repeated-key array (type:array, explode:true which is
   * the default for arrays). The router must emit z.array(<itemExpr>) for the querystring
   * schema to match the service T[] type. This is distinct from delimiterStyle (explode:false)
   * and deepObject, which have their own handling.
   */
  isArray?: boolean
  /**
   * TypeScript type of the array items, derived from schema.items. Used to emit typed Zod
   * coercion (e.g. z.coerce.number() for integer/number items) inside z.array().
   */
  itemsTsType?: string
  /**
   * String format from the resolved schema (e.g. 'uuid').
   */
  format?: string
  /**
   * Allowed values of each item of a plain array param (isArray) whose items are a string enum,
   * inline or through a component $ref. Used to emit z.array(z.enum([...])).
   */
  itemsEnum?: string[]
  numericItemsEnum?: number[]
  itemConstraints?: Partial<QueryParam>
  allowBooleanWire?: boolean
  numberAlternative?: OpenAPIV3_1.SchemaObject
  integer?: boolean
  /**
   * Declared schema default, read through a component $ref. Only set when its type is one the
   * emitted Zod schema carries, so the router can emit `.default(value)` and the service type can
   * make the param non-optional.
   */
  default?: unknown
}

/** Apply deepObject classification to a query param, mutating it in place. */
function applyDeepObjectStyle(
  param: QueryParam,
  schema: OpenAPIV3_1.SchemaObject | undefined,
  resolvedStyle: string | undefined,
  spec: OpenAPIV3_1.Document
): void {
  if (resolvedStyle !== 'deepObject' || schema === undefined || isRef(schema)) return
  const s = schema as OpenAPIV3_1.SchemaObject
  // A false schema still uses the parameter's bracket serialization. Keep
  // the never validator, rather than losing supplied keys during extraction.
  if (schema === rejectParameter) {
    param.isDeepObject = true
    return
  }
  if (parameterType(s.type) !== 'object' || !isObjectNode(s.properties)) return
  param.isDeepObject = true
  param.deepObjectProperties = Object.entries(s.properties!).map(([key, propSchema]) => {
    const resolved = resolveSchemaRef(propSchema, spec)
    const tsType = schemaToTsType(resolved)
    const field = {
      name: key,
      rawName: key,
      required: Array.isArray(s.required) && s.required.includes(key),
      tsType,
    }
    if (resolved && !isRef(resolved)) {
      applyArrayStyle(field, resolved, undefined, undefined, spec)
      applyScalarConstraints(field, resolved)
    }
    return field
  })
  const propFields = param.deepObjectProperties
    .map(
      (p) =>
        `${/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(p.name) ? p.name : JSON.stringify(p.name)}${p.required ? '' : '?'}: ${p.tsType}`
    )
    .join('; ')
  param.tsType = `{ ${propFields} }`
}

/**
 * Map an array item's tsType to the service-facing element type, mirroring the Fastify
 * router's z.array(<itemExpr>) item coercion in queryParamItemExpr (number -> number,
 * boolean -> boolean, everything else validates as z.string() -> string). Keeps the
 * service query type in lockstep with req.query so the router can forward it without TS2322.
 */
function queryArrayItemTsType(itemsTsType: string | undefined): string {
  if (itemsTsType === 'number') return 'number'
  if (itemsTsType === 'boolean') return 'boolean'
  return 'string'
}

function arrayDelimiter(style?: string, explode?: boolean): QueryParam['delimiterStyle'] {
  if (explode) return undefined
  if (style === 'pipeDelimited') return 'psv'
  if (style === 'spaceDelimited') return 'ssv'
  return explode === false ? 'csv' : undefined
}

/** Apply delimiter or plain-array classification to a query param, mutating it in place. */
function applyArrayStyle(
  param: QueryParam,
  schema: OpenAPIV3_1.SchemaObject | undefined,
  resolvedStyle: string | undefined,
  resolvedExplode: boolean | undefined,
  spec: OpenAPIV3_1.Document
): OpenAPIV3_1.SchemaObject | undefined {
  if (schema === undefined || isRef(schema)) return
  if (parameterType(schema.type) !== 'array') return

  const items = resolveSchemaRef((schema as OpenAPIV3_1.ArraySchemaObject).items, spec)
  param.itemsTsType = schemaToTsType(items)
  const itemSchema = isRef(items) ? undefined : items
  if (itemSchema) {
    param.itemConstraints = {}
    applyScalarConstraints(param.itemConstraints, itemSchema)
    param.itemsEnum = param.itemConstraints.enum
    param.numericItemsEnum = param.itemConstraints.numericEnum
  }
  const delimiter = arrayDelimiter(resolvedStyle, resolvedExplode)
  if (delimiter) {
    param.delimiterStyle = delimiter
    // Delimited arrays retain their string[] service contract, including boolean literals.
    if (param.itemsTsType === 'boolean') param.itemsEnum ??= ['true', 'false']
    param.tsType = 'string[]'
    return itemSchema
  }

  // explode:true (default) — repeated keys (e.g. ?ids=1&ids=2). Needs z.array() in schema.
  param.isArray = true
  // Align the service query type with the router's z.array(<itemExpr>) inference (#375, #377, #378):
  // number/integer items -> number[], boolean -> boolean[], everything else -> string[]. This
  // element type round-trips cleanly on all three router targets (Fastify, Hono, Express).
  param.tsType = `${queryArrayItemTsType(param.itemsTsType)}[]`
  return itemSchema
}

/** Copy scalar constraints (enum, numeric, string) from schema onto the param. */
function applyScalarConstraints(
  param: Partial<QueryParam>,
  schema: OpenAPIV3_1.SchemaObject | undefined
): void {
  if (schema === undefined || isRef(schema)) return
  const s = schema as OpenAPIV3_1.SchemaObject & {
    exclusiveMinimum?: number | boolean
    exclusiveMaximum?: number | boolean
  }
  param.integer = parameterType(s.type) === 'integer'
  param.enum = stringEnum(s)
  param.numericEnum = numericEnum(s.enum, s)
  if (typeof s.minimum === 'number') param.minimum = s.minimum
  if (typeof s.maximum === 'number') param.maximum = s.maximum
  // OpenAPI 3.1 uses numeric exclusiveMinimum/exclusiveMaximum; 3.0 uses boolean.
  param.exclusiveMinimum = exclusiveBound(s.minimum, s.exclusiveMinimum)
  param.exclusiveMaximum = exclusiveBound(s.maximum, s.exclusiveMaximum)
  applyStringConstraints(param, s)
}

function applyWireAlternatives(param: Partial<QueryParam>, s: OpenAPIV3_1.SchemaObject): void {
  if (Array.isArray(s.type)) {
    if (s.type.includes('boolean')) param.allowBooleanWire = true
    if (s.type.includes('number')) param.numberAlternative = { ...s, type: 'number' }
    else if (s.type.includes('integer')) param.numberAlternative = { ...s, type: 'integer' }
  }
  if (parameterType(s.type) === 'string' || param.allowBooleanWire) param.format = s.format
}

export function applyStringConstraints(
  param: Pick<
    QueryParam,
    'minLength' | 'maxLength' | 'pattern' | 'format' | 'allowBooleanWire' | 'numberAlternative'
  >,
  s: OpenAPIV3_1.SchemaObject
): void {
  if (hasMixedEnum(s) || parameterType(s.type, s.enum) === 'boolean') return
  if (s.type !== undefined && !isStringType(s.type)) return
  applyWireAlternatives(param, s)
  if (typeof s.minLength === 'number') param.minLength = s.minLength
  if (typeof s.maxLength === 'number') param.maxLength = s.maxLength
  if (typeof s.pattern === 'string') param.pattern = s.pattern
}

export function exclusiveBound(bound?: number, exclusive?: number | boolean) {
  return exclusive === true ? bound : typeof exclusive === 'number' ? exclusive : undefined
}
function booleanMembers(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some((v) => typeof v === 'boolean') &&
    value.every((v) => v === null || typeof v === 'boolean')
  )
}

/** HTTP parameters carry strings, not JSON null. Never feed non-strings to z.enum. */
export function stringEnum(schema: OpenAPIV3_1.SchemaObject): string[] | undefined {
  const { enum: value, type } = schema
  if (!Array.isArray(value)) return undefined
  const members = value.filter((v) => v !== null)
  if (!value.length) return undefined
  const declared = parameterType(type, value)
  if (declared === 'boolean') return members.filter((v) => typeof v === 'boolean').map(String)
  if (declared === 'number' || declared === 'integer') return undefined
  if (declared === 'string') return members.filter((v) => typeof v === 'string')
  // Mixed primitive enums without a single declared type stay on the string wire.
  return members.filter((v) => validMixedMember(schema, v)).map(String)
}

// Constraints apply to the original JSON primitive, not its HTTP spelling.
export function hasMixedEnum(schema: OpenAPIV3_1.SchemaObject): boolean {
  return !!schema.enum?.length && parameterType(schema.type, schema.enum) === undefined
}

function validMixedMember(schema: OpenAPIV3_1.SchemaObject, value: unknown): boolean {
  if (!matchesDeclaredType(schema.type, value)) return false
  if (typeof value === 'number') return permitsNumber(schema, value)
  if (typeof value === 'string') return validString(value, schema)
  return typeof value === 'boolean'
}

function matchesDeclaredType(type: OpenAPIV3_1.SchemaObject['type'], value: unknown): boolean {
  if (type === undefined) return true
  const types = Array.isArray(type) ? type : [type]
  return types.some((t) => t === typeof value || (t === 'integer' && Number.isInteger(value)))
}

function pastExclusiveBound(
  value: number,
  bound: unknown,
  exclusive: unknown,
  lower: boolean
): boolean {
  if (exclusive === true) return value === bound
  if (typeof exclusive !== 'number') return false
  return lower ? value <= exclusive : value >= exclusive
}

function permitsNumber(schema: OpenAPIV3_1.SchemaObject, n: number): boolean {
  if (!Number.isFinite(n)) return false
  if (n < (schema.minimum ?? -Infinity)) return false
  if (n > (schema.maximum ?? Infinity)) return false
  if (pastExclusiveBound(n, schema.minimum, schema.exclusiveMinimum, true)) return false
  if (pastExclusiveBound(n, schema.maximum, schema.exclusiveMaximum, false)) return false
  return parameterType(schema.type) !== 'integer' || Number.isInteger(n)
}

export function numericEnum(
  value: unknown,
  schema?: OpenAPIV3_1.SchemaObject
): number[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.length) return undefined
  if (!schema) {
    const members = value.filter((v) => v !== null)
    return members.length && members.every(Number.isFinite) ? members : undefined
  }
  const type = parameterType(schema.type, value)
  if (type !== 'integer' && type !== 'number') return undefined
  return value.filter((n) => Number.isFinite(n) && permitsNumber(schema, n))
}

function isStringType(type: unknown): boolean {
  return type === 'string' || (Array.isArray(type) && type.includes('string'))
}

/** True when `value` has the JS type a scalar of this tsType validates to. */
function fitsScalarTsType(tsType: string | undefined, value: unknown): boolean {
  // Finite only: JSON.stringify writes Infinity and NaN as null (a YAML `.inf` parses to Infinity).
  if (tsType === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (tsType === 'boolean') return typeof value === 'boolean'
  return typeof value === 'string'
}

/** True when no enum applies, or `value` is one of its members. */
function isEnumMember(members: readonly unknown[] | undefined, value: unknown): boolean {
  return (
    members === undefined || members.includes(typeof value === 'boolean' ? String(value) : value)
  )
}

export const INTEGER_WIRE = /^[+-]?\d+(?:\.0+)?$/
export const NUMERIC_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

function validNumber(n: number, c: Partial<QueryParam> = {}): boolean {
  return permitsNumber(
    {
      type: c.integer ? 'integer' : 'number',
      minimum: c.minimum,
      maximum: c.maximum,
      exclusiveMinimum: c.exclusiveMinimum,
      exclusiveMaximum: c.exclusiveMaximum,
    },
    n
  )
}

function validDateTime(value: string): boolean {
  // Check the local calendar fields before applying the offset, which can change the day.
  const date = new Date(value.replace(/[+-]\d{2}:\d{2}$/, 'Z'))
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === value.slice(0, 16)
}
function validFormat(value: string, format?: string): boolean {
  switch (format) {
    case 'uuid':
      return (
        /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(value) ||
        value === '00000000-0000-0000-0000-000000000000' ||
        value.toLowerCase() === 'ffffffff-ffff-ffff-ffff-ffffffffffff'
      )
    case 'email':
      return /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/.test(
        value
      )
    case 'url':
    case 'uri':
      return URL.canParse(value)
    case 'date-time':
      return (
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
          value
        ) && validDateTime(value)
      )
    default:
      return true
  }
}

function validString(
  value: string,
  c: Pick<QueryParam, 'minLength' | 'maxLength' | 'format' | 'pattern'> = {}
): boolean {
  if (value.length < (c.minLength ?? 0) || value.length > (c.maxLength ?? Infinity)) return false
  if (!validFormat(value, c.format)) return false
  if (!c.pattern) return true
  try {
    return new RegExp(c.pattern).test(value)
  } catch {
    return false
  }
}

function fitsScalarConstraints(value: unknown, c: Partial<QueryParam> = {}): boolean {
  if (typeof value === 'number') return validNumber(value, c)
  if (typeof value === 'string') return validString(value, c)
  return true
}

function requiresSafeInteger(type: OpenAPIV3_1.SchemaObject['type']): boolean {
  const types = [type].flat()
  return types.includes('integer') && !types.includes('number')
}

function scalarDefault(schema: OpenAPIV3_1.SchemaObject, value: unknown): unknown {
  if (value === null || value === undefined) return undefined
  // Reject imprecise numeric defaults before conversion. Exact integer wire
  // strings are checked separately with BigInt, even beyond MAX_SAFE_INTEGER.
  if (typeof value === 'number' && requiresSafeInteger(schema.type) && !Number.isSafeInteger(value))
    return undefined
  if (!hasMixedEnum(schema)) return value
  return schema.enum?.includes(value) && validMixedMember(schema, value) ? String(value) : undefined
}

export function wireDefault(schema: OpenAPIV3_1.SchemaObject): string | undefined {
  const value = scalarDefault(schema, schema.default)
  const type = schemaToTsType(schema)
  if (!fitsScalarTsType(type, value)) return undefined
  const constraints: Partial<QueryParam> = {}
  applyScalarConstraints(constraints, schema)
  if (!fitsScalarConstraints(value, constraints)) return undefined
  return isEnumMember(constraints.enum ?? constraints.numericEnum, value)
    ? String(value)
    : undefined
}

function validIntegerDefault(value: string, c: Partial<QueryParam>, members?: number[]): boolean {
  if (!INTEGER_WIRE.test(value)) return false
  const n = BigInt(value.split('.')[0]!)
  const {
    minimum = -Infinity,
    maximum = Infinity,
    exclusiveMinimum = -Infinity,
    exclusiveMaximum = Infinity,
  } = c
  if (n < minimum || n > maximum) return false
  if (n <= exclusiveMinimum || n >= exclusiveMaximum) return false
  return members?.some((m) => BigInt(m) === n) ?? true
}

function fitsDelimitedItem(param: QueryParam, v: unknown): boolean {
  if (typeof v !== 'string') return false
  if (param.itemConstraints?.integer)
    return validIntegerDefault(v, param.itemConstraints, param.numericItemsEnum)
  if (param.itemsTsType === 'number')
    return (
      NUMERIC_LITERAL.test(v) &&
      validNumber(Number(v), param.itemConstraints) &&
      isEnumMember(param.numericItemsEnum, Number(v))
    )
  return validString(v, param.itemConstraints) && isEnumMember(param.itemsEnum, v)
}

function fitsRepeatedItem(param: QueryParam, v: unknown): boolean {
  return (
    fitsScalarTsType(param.itemsTsType, v) &&
    fitsScalarConstraints(v, param.itemConstraints) &&
    isEnumMember(param.itemsEnum ?? param.numericItemsEnum, v)
  )
}

/**
 * True when `value` is a default the param's emitted Zod schema can carry: `.default(value)` on
 * a mismatched type, or on a z.enum without that member, does not typecheck, and a spec whose
 * default disagrees with its own schema must keep generating compilable output.
 */
function defaultFitsParam(param: QueryParam, value: unknown): boolean {
  if (param.isDeepObject === true) return false
  if (param.isArray === true) {
    return Array.isArray(value) && value.every((v) => fitsRepeatedItem(param, v))
  }
  if (param.delimiterStyle !== undefined) {
    return Array.isArray(value) && value.every((v) => fitsDelimitedItem(param, v))
  }
  return (
    fitsScalarTsType(param.tsType, value) &&
    fitsScalarConstraints(value, param) &&
    isEnumMember(param.enum ?? param.numericEnum, value)
  )
}

/** Copy a declared `default` onto the param when its emitted Zod schema can carry it. */
function applyDefault(
  param: QueryParam,
  schema: OpenAPIV3_1.SchemaObject,
  items?: OpenAPIV3_1.SchemaObject
): void {
  let value = scalarDefault(schema, schema.default)
  if (items && Array.isArray(value)) {
    value = value.map((v) => scalarDefault(items, v))
  }
  // Delimited arrays have a string[] service contract, even for typed schemas.
  if (
    param.delimiterStyle &&
    Array.isArray(value) &&
    value.every((v) => fitsScalarTsType(param.itemsTsType, v))
  ) {
    value = value.map(String)
  }
  if (value !== undefined && defaultFitsParam(param, value)) param.default = value
}

export function getQueryParams(
  operation: OpenAPIV3_1.OperationObject,
  spec: OpenAPIV3_1.Document
): QueryParam[] {
  const parameters = operation.parameters as (ParameterObject | ReferenceObject)[] | undefined
  if (parameters === undefined) return []

  const result: QueryParam[] = []
  const names = new Set<string>()
  for (const p of parameters) {
    const resolved = resolveParam(p, spec)
    if (resolved === undefined || resolved.in !== 'query') continue

    const schema = resolved.schema as OpenAPIV3_1.SchemaObject | undefined
    const resolvedStyle = (resolved as { style?: string }).style as string | undefined
    const resolvedExplode = (resolved as { explode?: boolean }).explode as boolean | undefined
    // Distinct wire names (e.g. ids and ids[]) must remain distinct after normalization.
    const base = normalizeParamName(resolved.name)
    let name = base
    for (let i = 2; names.has(name); i++) name = base + '_' + i
    names.add(name)
    const param: QueryParam = {
      name,
      rawName: resolved.name,
      tsType: schemaToTsType(schema),
      required: resolved.required === true,
    }

    applyDeepObjectStyle(param, schema, resolvedStyle, spec)
    const items = applyArrayStyle(param, schema, resolvedStyle, resolvedExplode, spec)
    applyScalarConstraints(param, schema)
    if (schema && !isRef(schema)) applyDefault(param, schema, items)

    result.push(param)
  }
  return result
}

// ── Path-item validation ──────────────────────────────────────────────────────

/**
 * True when a path-item is a usable Path Item Object: a non-null, non-array object. Arrays,
 * primitives, and null are malformed and cause every operation collector to skip the whole path
 * (pathItem[method] is undefined, or throws for null). objectPathItemEntries filters on this, and
 * warnOnNonObjectPathItems surfaces the drop (#375, #378). A $ref path item is an object and passes
 * here (it is simply unsupported by the collectors, out of scope), as is an operation-less {}.
 */
function isPathItemObject(pathItem: unknown): boolean {
  return isObjectNode(pathItem)
}

/**
 * Entries of spec.paths whose path-item is a usable Path Item Object, in declaration order.
 * Malformed entries (array/null/primitive) are filtered out here so every operation collector
 * iterates only valid path items without repeating a guard, and pathItem[method] never throws.
 * warnOnNonObjectPathItems separately surfaces the dropped entries as a diagnostic (#375, #378).
 */
export function objectPathItemEntries(
  spec: OpenAPIV3_1.Document
): Array<[string, Record<string, unknown>]> {
  const paths = spec.paths as Record<string, unknown> | undefined
  if (paths === undefined) return []
  return Object.entries(paths).filter((entry): entry is [string, Record<string, unknown>] =>
    isPathItemObject(entry[1])
  )
}

/**
 * Warn for each path-item that is not a valid Path Item Object (e.g. a JSON array, primitive,
 * or null). Such entries are silently skipped by every operation collector because
 * pathItem[method] is undefined, dropping ALL of that path's operations with no diagnostic.
 * Emitting a named warning surfaces the drop instead of losing it silently (#375, #378). A valid
 * but operation-less path item ({} or { parameters, description }) is a legitimate object and
 * does not warn; a $ref path item is also an object and is left alone (out of scope).
 */
export function warnOnNonObjectPathItems(spec: OpenAPIV3_1.Document): void {
  const paths = spec.paths as Record<string, unknown> | undefined
  if (paths === undefined) return
  for (const [path, pathItem] of Object.entries(paths)) {
    if (isPathItemObject(pathItem)) continue
    const kind = pathItem === null ? 'null' : Array.isArray(pathItem) ? 'array' : typeof pathItem
    console.warn(
      `Path "${path}" is not a valid Path Item Object (got ${kind}); all of its operations ` +
        'were skipped. Check the spec for a malformed path entry.'
    )
  }
}

// ── Body info ─────────────────────────────────────────────────────────────────

export interface BodyInfo {
  typeName: string | undefined
  /**
   * When the body $ref points to a schema that has a writable variant (readOnly/writeOnly
   * properties, directly or transitively via nested $refs), this field holds the XWritable
   * type name to use for the TypeScript type annotation and casts.
   * The Zod validation schema name always uses the base typeName (${typeName}Schema) so
   * runtime validation is unchanged.
   * Undefined when there is no writable variant or typeName is synthesized/undefined.
   */
  writableTypeName: string | undefined
  /** The request body content type that was matched. Drives parser choice in the router. */
  contentType:
    | 'application/json'
    | 'application/x-www-form-urlencoded'
    | 'multipart/form-data'
    | 'application/octet-stream'
  /**
   * True when typeName was synthesized from the operationId (inline schema, no $ref).
   * Synthesized names exist only for schema lookup (XxxSchema.safeParse) and are NOT
   * emitted as a TypeScript model type import — they have no entry in models.ts.
   */
  isSynthesized: boolean
}

// fallow-ignore-next-line complexity
export function getBodyInfo(
  operation: OpenAPIV3_1.OperationObject,
  writableVariantMap?: Map<string, string>
): BodyInfo | undefined {
  const requestBody = operation.requestBody as RequestBodyObject | ReferenceObject | undefined
  if (requestBody === undefined) return undefined
  if (isRef(requestBody)) {
    return {
      typeName: undefined,
      writableTypeName: undefined,
      contentType: 'application/json',
      isSynthesized: false,
    }
  }

  const rb = requestBody as RequestBodyObject
  const content = rb.content as
    Record<string, { schema?: OpenAPIV3_1.SchemaObject | ReferenceObject }> | undefined
  if (content === undefined) {
    return {
      typeName: undefined,
      writableTypeName: undefined,
      contentType: 'application/json',
      isSynthesized: false,
    }
  }

  // Check application/json first.
  const jsonContent = content['application/json']
  if (jsonContent !== undefined && jsonContent.schema !== undefined) {
    const schema = jsonContent.schema
    if (isRef(schema)) {
      const ref = (schema as ReferenceObject).$ref
      const baseName = refToName(ref)
      const writableName =
        writableVariantMap !== undefined
          ? resolveBodyRefToWritableName(ref, writableVariantMap)
          : undefined
      return {
        typeName: baseName,
        writableTypeName: writableName,
        contentType: 'application/json',
        isSynthesized: false,
      }
    }
    // Inline JSON schema: synthesize a stable name from the operationId so the router
    // can wire safeParse against a user-defined schema in schemas.ts.
    const operationId = operation.operationId
    if (operationId !== undefined && operationId.length > 0) {
      return {
        typeName: toTypeName(operationId),
        writableTypeName: undefined,
        contentType: 'application/json',
        isSynthesized: true,
      }
    }
    return {
      typeName: undefined,
      writableTypeName: undefined,
      contentType: 'application/json',
      isSynthesized: false,
    }
  }

  // Check application/x-www-form-urlencoded.
  const formContent = content['application/x-www-form-urlencoded']
  if (formContent !== undefined) {
    const schema = formContent.schema
    if (schema !== undefined && isRef(schema)) {
      const ref = (schema as ReferenceObject).$ref
      const baseName = refToName(ref)
      const writableName =
        writableVariantMap !== undefined
          ? resolveBodyRefToWritableName(ref, writableVariantMap)
          : undefined
      return {
        typeName: baseName,
        writableTypeName: writableName,
        contentType: 'application/x-www-form-urlencoded',
        isSynthesized: false,
      }
    }
    // Inline form schema: synthesize a stable name from the operationId.
    const operationId = operation.operationId
    if (operationId !== undefined && operationId.length > 0) {
      return {
        typeName: toTypeName(operationId),
        writableTypeName: undefined,
        contentType: 'application/x-www-form-urlencoded',
        isSynthesized: true,
      }
    }
    return {
      typeName: undefined,
      writableTypeName: undefined,
      contentType: 'application/x-www-form-urlencoded',
      isSynthesized: false,
    }
  }

  // Check multipart/form-data.
  const multipartContent = content['multipart/form-data']
  if (multipartContent !== undefined) {
    const schema = multipartContent.schema
    if (schema !== undefined && isRef(schema)) {
      return {
        typeName: refToName((schema as ReferenceObject).$ref),
        writableTypeName: undefined,
        contentType: 'multipart/form-data',
        isSynthesized: false,
      }
    }
    // Inline multipart schema: synthesize a stable name from the operationId.
    const operationId = operation.operationId
    if (operationId !== undefined && operationId.length > 0) {
      return {
        typeName: toTypeName(operationId),
        writableTypeName: undefined,
        contentType: 'multipart/form-data',
        isSynthesized: true,
      }
    }
    return {
      typeName: undefined,
      writableTypeName: undefined,
      contentType: 'multipart/form-data',
      isSynthesized: false,
    }
  }

  // Check application/octet-stream request body.
  const octetContent = content['application/octet-stream']
  if (octetContent !== undefined) {
    return {
      typeName: undefined,
      writableTypeName: undefined,
      contentType: 'application/octet-stream',
      isSynthesized: false,
    }
  }

  return {
    typeName: undefined,
    writableTypeName: undefined,
    contentType: 'application/json',
    isSynthesized: false,
  }
}
