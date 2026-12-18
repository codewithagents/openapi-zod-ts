import type { OpenAPIV3_1 } from 'openapi-types'
import { toTypeName, resolveBodyRefToWritableName, zodNumberBounds } from 'openapi-zod-ts'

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
  // An empty `-` item in a YAML `parameters:` list parses to null: not a Parameter Object.
  if (!isObjectNode(p)) return undefined
  if (!isRef(p)) return p as ParameterObject
  const refStr = (p as ReferenceObject).$ref
  const name = refToName(refStr)
  const components = spec.components as OpenAPIV3_1.ComponentsObject | undefined
  if (components?.parameters === undefined) return undefined
  const resolved = (components.parameters as Record<string, ParameterObject | ReferenceObject>)[
    name
  ]
  if (resolved === undefined || isRef(resolved)) return undefined
  return resolved as ParameterObject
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

/**
 * The schema a `#/components/schemas/<Name>` ref points to, or undefined when the ref points
 * elsewhere (another section, an external file) or the component is not an object schema. Only the
 * spec's own components count: `#/components/schemas/toString` is no member of Object.prototype.
 */
function componentSchema(
  spec: OpenAPIV3_1.Document,
  refStr: string
): OpenAPIV3_1.SchemaObject | ReferenceObject | undefined {
  if (!refStr.startsWith(COMPONENT_SCHEMA_REF_PREFIX)) return undefined
  const schemas = spec.components?.schemas
  const name = refStr.slice(COMPONENT_SCHEMA_REF_PREFIX.length)
  if (schemas === undefined || !Object.hasOwn(schemas, name)) return undefined
  const target = schemas[name]
  return isObjectNode(target) ? target : undefined
}

/** Assertions on both sides of a 3.1 schema ref apply. Intersect like bounds;
 * zodNumberBounds emits inclusive and exclusive keywords independently. */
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
 * intersect numeric bounds and otherwise prefer the outermost ref, and the result is a new merged object; in 3.0.x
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
  if (schema === undefined || !isRef(schema)) return schema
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

export function schemaToTsType(
  schema: OpenAPIV3_1.SchemaObject | ReferenceObject | undefined
): string {
  if (schema === undefined || isRef(schema)) return 'string'
  const s = schema as OpenAPIV3_1.SchemaObject
  if (s.type === 'number' || s.type === 'integer') return 'number'
  if (s.type === 'boolean') return 'boolean'
  if (s.type === 'array') return 'string[]'
  // Emit a TypeScript literal-union type for string enums so the service interface
  // is more precise than plain `string`. Runtime behaviour is unchanged (Zod already
  // enforces the constraint); this only tightens the TypeScript type.
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    return (s.enum as unknown[]).map((v) => JSON.stringify(v)).join(' | ')
  }
  return 'string'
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
  /** Numeric range constraints for the generated validator. */
  numberBounds?: string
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
  /** Shared Zod expression matching the deepObject service fields. */
  deepObjectExpr?: string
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
  itemBounds?: string
  /**
   * String format from the param schema (e.g. 'uuid'). Read through a component $ref, unlike the
   * constraints above, which come from an inline schema only.
   */
  format?: string
  /**
   * Allowed values of each item of a plain array param (isArray) whose items are a string enum,
   * inline or through a component $ref. Used to emit z.array(z.enum([...])).
   */
  itemsEnum?: string[]
  /**
   * Declared schema default, read through a component $ref. Only set when its type is one the
   * emitted Zod schema carries, so the router can emit `.default(value)` and the service type can
   * make the param non-optional.
   */
  default?: unknown
}

/** Check numeric ranges without changing string service inputs (path and delimited items). */
export function boundedStringExpr(bounds?: string): string {
  return bounds
    ? `z.string().refine(value => z.coerce.number()${bounds}.safeParse(value).success)`
    : 'z.string()'
}

function numericBounds(schema: OpenAPIV3_1.SchemaObject | ReferenceObject | undefined): string {
  if (!schema || isRef(schema)) return ''
  return schema.type === 'number' || schema.type === 'integer' ? zodNumberBounds(schema) : ''
}

export const QUERY_BOOL_EXPR = "z.enum(['true', 'false']).transform((v) => v === 'true')"

function deepPropertyExpr(
  tsType: string,
  bounds: string,
  schema: OpenAPIV3_1.SchemaObject | ReferenceObject
) {
  if (tsType === 'number') return 'z.coerce.number()' + bounds
  if (tsType === 'boolean') return QUERY_BOOL_EXPR
  if (tsType === 'string[]') return 'z.union([z.string().transform(v => [v]), z.array(z.string())])'
  // Bracket values arrive as strings. Null in a nullable enum is not the string 'null'.
  if (!isRef(schema) && Array.isArray(schema.enum) && schema.enum.length) {
    const members = schema.enum.filter((member) => typeof member === 'string')
    return members.length ? 'z.enum(' + JSON.stringify(members) + ')' : 'z.never()'
  }
  return 'z.string()'
}

/** Apply deepObject classification to a query param, mutating it in place. */
function applyDeepObjectStyle(
  param: QueryParam,
  schema: OpenAPIV3_1.SchemaObject,
  parameter: ParameterObject,
  spec: OpenAPIV3_1.Document
): void {
  if (parameter.style !== 'deepObject' || schema.type !== 'object' || !schema.properties) return
  const fields = Object.entries(schema.properties).map(([key, original]) => {
    const resolved = resolveSchemaRef(original, spec) ?? original
    return { key, original, resolved, bounds: numericBounds(resolved) }
  })
  // Leave existing unbounded service inputs alone. For a bounded object use
  // the same resolved field schemas for validation and service types.
  const bounded = fields.some((field) => field.bounds)
  if (isRef(parameter.schema) && !bounded) return
  const properties = fields.map(({ key, original, resolved, bounds }) => {
    const propertyKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
    const field = bounded ? resolved : original
    const tsType = schemaToTsType(field)
    return { propertyKey, tsType, expr: deepPropertyExpr(tsType, bounds, field) }
  })
  param.isDeepObject = true
  const validators = properties.map((p) => `${p.propertyKey}: ${p.expr}.optional()`)
  const object = `z.object({ ${validators.join(', ')} })`
  // Extraction produces {} for an absent bracket group. Keep optional service
  // inputs unchanged, but never let that placeholder satisfy a required group.
  param.deepObjectExpr = param.required
    ? `z.preprocess(v => v && typeof v === 'object' && !Object.keys(v).length ? undefined : v, ${object})`
    : object
  const propFields = properties.map((p) => `${p.propertyKey}?: ${p.tsType}`).join('; ')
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

/** Apply delimiter or plain-array classification to a query param, mutating it in place. */
function applyArrayStyle(
  param: QueryParam,
  schema: OpenAPIV3_1.SchemaObject,
  parameter: ParameterObject,
  spec: OpenAPIV3_1.Document
): void {
  if (schema.type !== 'array') return
  const { items } = schema
  const bounds = numericBounds(resolveSchemaRef(items, spec))
  if (isRef(parameter.schema) && !bounds) return
  param.itemBounds = bounds
  if (parameter.explode === false) {
    // explode:false — value arrives as a single delimited string; split before validation.
    if (parameter.style === 'spaceDelimited') {
      param.delimiterStyle = 'ssv'
    } else if (parameter.style === 'pipeDelimited') {
      param.delimiterStyle = 'psv'
    } else {
      // style:form with explode:false = CSV (default for arrays when explode:false).
      param.delimiterStyle = 'csv'
    }
    // Delimited arrays arrive as a single string and are split + validated as z.array(z.string())
    // regardless of item type. The service type must match.
    param.tsType = 'string[]'
    return
  }

  // explode:true (default) — repeated keys (e.g. ?ids=1&ids=2). Needs z.array() in schema.
  param.isArray = true
  param.itemsTsType = param.itemBounds ? 'number' : schemaToTsType(items)
  // Align the service query type with the router's z.array(<itemExpr>) inference (#375, #377, #378):
  // number/integer items -> number[], boolean -> boolean[], everything else -> string[]. This
  // element type round-trips cleanly on all three router targets (Fastify, Hono, Express).
  param.tsType = `${queryArrayItemTsType(param.itemsTsType)}[]`
}

/** Copy inline enum and string constraints. */
function applyScalarConstraints(
  param: QueryParam,
  schema: OpenAPIV3_1.SchemaObject | undefined
): void {
  if (schema === undefined || isRef(schema)) return
  const s = schema
  if (Array.isArray(s.enum)) param.enum = s.enum as string[]
  if (typeof s.minLength === 'number') param.minLength = s.minLength
  if (typeof s.maxLength === 'number') param.maxLength = s.maxLength
  if (typeof s.pattern === 'string') param.pattern = s.pattern
}

function isStringEnum(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string')
}

/** `type: 'string'`, or the 3.1 nullable form `['string', 'null']` (3.0 `nullable` normalizes to it). */
function isStringType(type: unknown): boolean {
  if (type === 'string') return true
  return (
    Array.isArray(type) &&
    type.includes('string') &&
    type.every((t) => t === 'string' || t === 'null')
  )
}

/** Copy a string `format` onto the param. */
function applyFormatConstraint(param: QueryParam, schema: OpenAPIV3_1.SchemaObject): void {
  if (isStringType(schema.type) && typeof schema.format === 'string') param.format = schema.format
}

/**
 * Copy a string `enum` of the resolved schema, and the string enum of array items, onto the
 * param. z.enum accepts string members only, so an enum read through a `$ref` with any other
 * member is left out. An inline enum was already copied by applyScalarConstraints, whatever its
 * members.
 */
function applyEnumConstraint(
  param: QueryParam,
  schema: OpenAPIV3_1.SchemaObject,
  spec: OpenAPIV3_1.Document
): void {
  if (isStringEnum(schema.enum)) param.enum = schema.enum
  if (param.isArray !== true) return
  const items = resolveSchemaRef((schema as OpenAPIV3_1.ArraySchemaObject).items, spec)
  if (items !== undefined && !isRef(items) && isStringEnum(items.enum)) param.itemsEnum = items.enum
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
  return members === undefined || members.length === 0 || members.includes(value)
}

/**
 * True when `value` is a default the param's emitted Zod schema can carry: `.default(value)` on
 * a mismatched type, or on a z.enum without that member, does not typecheck, and a spec whose
 * default disagrees with its own schema must keep generating compilable output. Match the emitted type:
 * unbounded numeric references still use strings, while bounded ones are coerced. A deepObject
 * emitted as an object takes no default.
 */
function defaultFitsParam(param: QueryParam, value: unknown): boolean {
  if (param.isDeepObject === true) return false
  if (param.isArray === true) {
    return (
      Array.isArray(value) &&
      value.every((v) => fitsScalarTsType(param.itemsTsType, v) && isEnumMember(param.itemsEnum, v))
    )
  }
  if (param.delimiterStyle !== undefined) {
    return Array.isArray(value) && value.every((v) => typeof v === 'string')
  }
  return fitsScalarTsType(param.tsType, value) && isEnumMember(param.enum, value)
}

/** Copy a declared `default` onto the param when its emitted Zod schema can carry it. */
function applyDefault(param: QueryParam, schema: OpenAPIV3_1.SchemaObject): void {
  const value = schema.default
  if (value !== undefined && defaultFitsParam(param, value)) param.default = value
}

/**
 * Apply the constraints that are read through a component `$ref`: query styles, numeric bounds, format,
 * string enums and the default.
 *
 * A separate pass from applyScalarConstraints on purpose: that one reads the inline schema only
 * and also carries minLength, maxLength and pattern, so resolving refs there would start emitting
 * length and .regex() checks on every $ref'd string param.
 */
function applyResolvedConstraints(
  param: QueryParam,
  parameter: ParameterObject,
  spec: OpenAPIV3_1.Document
): void {
  const target = resolveSchemaRef(parameter.schema, spec)
  if (target === undefined || isRef(target)) return
  applyDeepObjectStyle(param, target, parameter, spec)
  applyArrayStyle(param, target, parameter, spec)
  const bounds = numericBounds(target)
  // Only opt a referenced scalar into numeric coercion when it has a range to validate.
  if (bounds) {
    param.tsType = 'number'
    param.numberBounds = bounds
  }
  applyFormatConstraint(param, target)
  applyEnumConstraint(param, target, spec)
  applyDefault(param, target)
}

export function getQueryParams(
  operation: OpenAPIV3_1.OperationObject,
  spec: OpenAPIV3_1.Document
): QueryParam[] {
  const parameters = operation.parameters as (ParameterObject | ReferenceObject)[] | undefined
  if (parameters === undefined) return []

  const result: QueryParam[] = []
  for (const p of parameters) {
    const resolved = resolveParam(p, spec)
    if (resolved === undefined || resolved.in !== 'query') continue

    const schema = resolved.schema as OpenAPIV3_1.SchemaObject | undefined
    const param: QueryParam = {
      name: normalizeParamName(resolved.name),
      rawName: resolved.name,
      tsType: schemaToTsType(schema),
      required: resolved.required === true,
    }

    applyScalarConstraints(param, schema)
    applyResolvedConstraints(param, resolved, spec)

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
