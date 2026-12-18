import {
  emitIntegerInput,
  queryParamZodExpr,
  wireParamZodExpr,
  pathSchemaExpr,
} from './parameter-zod.js'
import type { OpenAPIV3_1 } from 'openapi-types'
import type { GeneratedFile } from 'openapi-zod-ts'
import { buildWritableVariantMap } from 'openapi-zod-ts'
import {
  SUPPORTED_METHODS,
  type SupportedMethod,
  isRef,
  refToName,
  extractPathParamsFromPath,
  resolveParam,
  deriveServiceName,
  deriveMethodName,
  type QueryParam,
  getQueryParams,
  type BodyInfo,
  getBodyInfo,
  objectPathItemEntries,
  effectiveOperation,
} from './shared.js'
import {
  type HeaderParam,
  type CookieParam,
  type ResponseStatus,
  getWireParams,
  getResponseStatus,
  collectSortedBodyTypes,
  collectUsedResponseSchemaNames,
} from './operation-ir.js'
import { formatSchemaImportSpecifiers } from './schema-prefix.js'
import {
  type ErrorFormat,
  isProblemJson,
  honoErrorReturn,
  honoHttpErrorReturn,
  honoProblemHelperLines,
  expressErrorReturn,
  expressHttpErrorReturn,
  expressProblemHelperLines,
} from './problem-details.js'
// Fastify emitter: delegates to the dedicated type-provider module.
export { generateFastifyRouter } from './fastify-type-provider.js'
import {
  findPrimaryJsonResponseSchema,
  synthesizeResponseSchemaExpr,
} from './fastify-type-provider.js'

type OperationObject = OpenAPIV3_1.OperationObject
type ReferenceObject = OpenAPIV3_1.ReferenceObject
type ParameterObject = OpenAPIV3_1.ParameterObject
type ResponseObject = OpenAPIV3_1.ResponseObject

/** Convert OpenAPI path to Hono path: {id} -> :id */
function toHonoPath(openapiPath: string): string {
  return openapiPath.replace(/\{([^}]+)\}/g, ':$1')
}

// ── Param validation helpers ──────────────────────────────────────────────────

/** Represents a path parameter that needs Zod format validation. */
interface PathParamValidation {
  /** Raw name as it appears in the URL path (e.g. 'job-id'). */
  rawName: string
  /** Zod chain expression for the value (e.g. 'z.string().uuid()'). */
  zodExpr: string
}

/**
 * Build a Zod expression for a path parameter based on its schema.
 * Returns undefined when the parameter does not need validation.
 *
 * String params: validates format (uuid, email, url, date-time) via top-level Zod 4 forms.
 * Numeric path segments are validated without changing the service-facing string.
 */
function pathParamZodExpr(
  param: ParameterObject,
  spec: OpenAPIV3_1.Document,
  schema: OpenAPIV3_1.SchemaObject | ReferenceObject | undefined
): string | undefined {
  if (schema === undefined || isRef(schema)) return undefined
  const expr = pathSchemaExpr(schema, param, spec)
  return expr === 'z.string()' ? undefined : expr
}

/**
 * Collect path parameters that have Zod format constraints.
 * Only returns entries for params that need format validation (e.g. uuid).
 * Simple string params with no format constraint are excluded.
 */
function getPathParamValidations(
  operation: OperationObject,
  spec: OpenAPIV3_1.Document,
  rawPathParamNames: string[]
): PathParamValidation[] {
  const parameters = operation.parameters as (ParameterObject | ReferenceObject)[] | undefined
  if (parameters === undefined) return []

  // Build a name-to-zodExpr map from path params to avoid nested loops.
  const zodByName = new Map<string, string>()
  for (const p of parameters) {
    const resolved = resolveParam(p, spec)
    if (resolved === undefined || resolved.in !== 'path') continue
    const schema = resolved.schema as OpenAPIV3_1.SchemaObject | ReferenceObject | undefined
    const zodExpr = pathParamZodExpr(resolved, spec, schema)
    if (zodExpr !== undefined) zodByName.set(resolved.name, zodExpr)
  }

  const result: PathParamValidation[] = []
  for (const rawName of rawPathParamNames) {
    const zodExpr = zodByName.get(rawName)
    if (zodExpr !== undefined) result.push({ rawName, zodExpr })
  }
  return result
}

/**
 * Returns true when a query param carries schema constraints beyond basic type/required.
 * These constraints require a Zod validation block even if the param is optional or string.
 */
function queryParamHasConstraints(q: QueryParam): boolean {
  // Fields that, when defined, indicate schema constraints are present.
  const constraintFields: unknown[] = [
    q.enum,
    q.format,
    q.default,
    q.numericEnum,
    q.minimum,
    q.maximum,
    q.exclusiveMinimum,
    q.exclusiveMaximum,
    q.minLength,
    q.maxLength,
    q.pattern,
    q.delimiterStyle,
  ]
  return constraintFields.some((f) => f !== undefined) || q.isDeepObject === true
}

/**
 * Determine whether query params need a Zod validation block.
 * Triggered when any param is required, has a non-string type (to catch NaN/invalid input),
 * or carries schema constraints (enum, min/max, pattern, etc.).
 */
function queryParamsNeedValidation(queryParams: QueryParam[]): boolean {
  return queryParams.some((q) => q.required || q.tsType !== 'string' || queryParamHasConstraints(q))
}

/** Returns the delimiter character for a delimited-style array query param. */
function delimiterChar(style: 'csv' | 'ssv' | 'psv'): string {
  if (style === 'ssv') return ' '
  if (style === 'psv') return '|'
  return ','
}

function queryKey(name: string): string {
  return /^[a-zA-Z0-9_\[\]-]+$/.test(name) ? "'" + name + "'" : JSON.stringify(name)
}

/** Keep the bracket parser static; the parameter name is only a runtime argument. */
function emitBracketQueryHelper(lines: string[], operations: RouteOperation[]): void {
  if (!operations.some((op) => op.queryParams.some((q) => q.isDeepObject))) return
  lines.push(
    'function _bracketQuery(query: Record<string, unknown>, name: string, first: boolean) {',
    "  const prefix = name + '['",
    '  return Object.fromEntries(Object.entries(query)',
    "    .filter(([key]) => key.startsWith(prefix) && key.endsWith(']'))",
    '    .map(([key, value]) => [key.slice(prefix.length, -1), first && Array.isArray(value) ? value[0] : value]))',
    '}',
    ''
  )
}

/**
 * Source of the `_toQueryBool` helper emitted once per Hono/Express router file when any
 * operation declares a scalar or array boolean query param. Query values are strings on the wire:
 * 'true'/'false' are coerced to booleans, every other value (including undefined) is
 * returned unchanged so the z.boolean() validation rejects garbage with a 422 and an absent
 * optional param stays undefined.
 */
const TO_QUERY_BOOL_HELPER = [
  'function _toQueryBool(v: unknown): unknown {',
  "  return v === 'true' ? true : v === 'false' ? false : v",
  '}',
  '',
]

/** True when any operation declares a scalar or array boolean query param. */
function needsQueryBoolHelper(operations: RouteOperation[]): boolean {
  return operations.some((op) =>
    op.queryParams.some(
      (q) =>
        (q.itemsTsType === 'boolean' || q.tsType === 'boolean') &&
        q.delimiterStyle === undefined &&
        q.isDeepObject !== true
    )
  )
}

function usesWireQuery(q: QueryParam): boolean {
  return !!(q.isArray || q.delimiterStyle || q.rawName.includes('['))
}

function acceptsBracketAlias(q: QueryParam, params: QueryParam[]): boolean {
  return (
    !q.rawName.endsWith('[]') && !params.some((other) => other.rawName.startsWith(q.rawName + '['))
  )
}

// qs folds bracket keys into their base name. Only bypass it where the spec
// actually distinguishes these keys; ordinary scalars must retain parsed shapes.
function exactScalar(q: QueryParam, params: QueryParam[]): boolean {
  return (
    !q.isArray &&
    !q.delimiterStyle &&
    !q.isDeepObject &&
    (q.rawName.includes('[') || !acceptsBracketAlias(q, params))
  )
}

function needsWireQuery(op: RouteOperation): boolean {
  return op.queryParams.some((q) => usesWireQuery(q) || exactScalar(q, op.queryParams))
}

function needsParsedArrays(op: RouteOperation): boolean {
  return op.queryParams.some(
    (q) => (q.isArray || q.delimiterStyle) && acceptsBracketAlias(q, op.queryParams)
  )
}

// qs reshapes bracketed names, so decode literal bracket prefixes from the current URL.
function expressDeepObjectExpr(q: QueryParam): string {
  const name = JSON.stringify(q.rawName)
  if (q.rawName.includes('['))
    return `(_wireQuery.get(${name}) ?? _bracketQuery(_wireFields(_wireQuery), ${name}, false))`
  return `(req.query[${name}] ?? _bracketQuery(req.query, ${name}, false))`
}

function expressArrayQueryExpr(q: QueryParam, params: QueryParam[]): string {
  const alias = acceptsBracketAlias(q, params)
  const base = `_toQueryArray(_wireQuery, ${queryKey(q.rawName)}${alias ? `, true, _parsedQuery[${queryKey(q.rawName)}]` : ''})`
  const expr = arrayQueryExpr(q, base)
  // Invalid qs objects must reach Zod, not disappear behind an optional/default value.
  return alias ? `_invalidArrayShape(_parsedQuery[${queryKey(q.rawName)}]) ? null : ${expr}` : expr
}

function arrayQueryExpr(q: QueryParam, base: string): string {
  if (q.delimiterStyle)
    return `${base}?.flatMap(v => v.split(${JSON.stringify(delimiterChar(q.delimiterStyle))}))`
  if (q.itemsTsType === 'number' && !q.itemConstraints?.integer && !q.numericItemsEnum)
    return `${base}?.map(Number)`
  if (q.itemsTsType === 'boolean') return `${base}?.map(_toQueryBool)`
  return base
}

/**
 * Emit Zod validation lines for query parameters into the handler line buffer.
 * Uses the already-extracted params object (after Number() coercion).
 * Uses short variable name _qv to keep the 422 return line under Prettier's print width.
 * @param indent - outer handler indent (e.g. '  ')
 */
function emitQueryValidation(lines: string[], queryParams: QueryParam[], indent: string): void {
  const inner = `${indent}  `
  const fieldIndent = `${indent}    `
  const fields = queryParams
    .map((q) => {
      const expr = queryParamZodExpr(q, 'parsed')
      return `${fieldIndent}${q.name}: ${expr}`
    })
    .join(',\n')
  lines.push(`${inner}// Validate query parameters: returns 422 with Zod issues on failure`)
  lines.push(`${inner}const _qv = z.object({`)
  lines.push(fields)
  lines.push(`${inner}}).safeParse(params)`)
}

/**
 * Emit Zod validation lines for path parameters (format constraints) into the handler line buffer.
 * Uses short variable name _pv to keep the 422 return line under Prettier's print width.
 * @param indent - outer handler indent (e.g. '  ')
 * @param framework - used to generate the correct param accessor syntax
 */
function emitPathValidation(
  lines: string[],
  validations: PathParamValidation[],
  indent: string,
  framework: 'hono' | 'express' | 'fastify'
): void {
  const inner = `${indent}  `
  const fieldIndent = `${indent}    `
  const schemaFields = validations
    .map((v) => {
      const key = /[^a-zA-Z0-9_$]/.test(v.rawName) ? JSON.stringify(v.rawName) : v.rawName
      return `${fieldIndent}${key}: ${v.zodExpr}`
    })
    .join(',\n')
  const rawFields = validations
    .map((v) => {
      const key = /[^a-zA-Z0-9_$]/.test(v.rawName) ? JSON.stringify(v.rawName) : v.rawName
      let access: string
      if (framework === 'hono') {
        access = `c.req.param(${JSON.stringify(v.rawName)})`
      } else if (framework === 'express') {
        // Cast to string: Express 5 types req.params values as string | string[],
        // but path params are always single strings in practice.
        access = `req.params[${JSON.stringify(v.rawName)}] as string`
      } else {
        access = /[^a-zA-Z0-9_$]/.test(v.rawName)
          ? `req.params[${JSON.stringify(v.rawName)}]`
          : `req.params.${v.rawName}`
      }
      return `${fieldIndent}${key}: ${access}`
    })
    .join(',\n')
  lines.push(`${inner}// Validate path parameters: returns 422 with Zod issues on failure`)
  lines.push(`${inner}const _pv = z.object({`)
  lines.push(schemaFields)
  lines.push(`${inner}}).safeParse({`)
  lines.push(rawFields)
  lines.push(`${inner}})`)
}

/**
 * Emit Zod validation lines for header parameters into the handler line buffer.
 * Uses short variable name _hv to keep the 422 return line under Prettier's print width.
 * @param indent - outer handler indent (e.g. '  ')
 * @param framework - used to generate the correct header accessor syntax
 */
function emitHeaderValidation(
  lines: string[],
  headerParams: HeaderParam[],
  indent: string,
  framework: 'hono' | 'express' | 'fastify'
): void {
  const inner = `${indent}  `
  const fieldIndent = `${indent}    `
  const schemaFields = headerParams
    .map((h) => {
      const key = JSON.stringify(h.rawName)
      const expr = wireParamZodExpr(h)
      return `${fieldIndent}${key}: ${expr}`
    })
    .join(',\n')
  const rawFields = headerParams
    .map((h) => {
      const key = JSON.stringify(h.rawName)
      const lookupKey = JSON.stringify(h.rawName.toLowerCase())
      let access: string
      if (framework === 'hono') {
        access = `c.req.header(${key})`
      } else if (framework === 'express') {
        access = `req.headers[${lookupKey}] as string | undefined`
      } else {
        access = `req.headers[${lookupKey}]`
      }
      return `${fieldIndent}${key}: ${access}`
    })
    .join(',\n')
  lines.push(`${inner}// Validate request headers: returns 422 with Zod issues on failure`)
  lines.push(`${inner}const _hv = z.object({`)
  lines.push(schemaFields)
  lines.push(`${inner}}).safeParse({`)
  lines.push(rawFields)
  lines.push(`${inner}})`)
}

/**
 * Emit Zod validation lines for cookie parameters into the handler line buffer.
 * Cookie names are case-sensitive: the exact name is used for both the Zod field key and
 * the value lookup (unlike headers, which are lowercased for lookup on Express/Fastify).
 *
 * Required plugins per framework:
 *   Fastify: register @fastify/cookie before creating the router.
 *   Express: apply cookie-parser middleware before mounting this router.
 *   Hono:    getCookie is imported from 'hono/cookie' (added to generated output automatically).
 *
 * Uses short variable name _ckv to keep the 422 return line under Prettier's print width.
 * @param indent - outer handler indent (e.g. '  ')
 * @param framework - used to generate the correct cookie accessor syntax
 */
function emitCookieValidation(
  lines: string[],
  cookieParams: CookieParam[],
  indent: string,
  framework: 'hono' | 'express' | 'fastify'
): void {
  const inner = `${indent}  `
  const fieldIndent = `${indent}    `
  const schemaFields = cookieParams
    .map((ck) => {
      const key = JSON.stringify(ck.rawName)
      const expr = wireParamZodExpr(ck)
      return `${fieldIndent}${key}: ${expr}`
    })
    .join(',\n')
  const rawFields = cookieParams
    .map((ck) => {
      const key = JSON.stringify(ck.rawName)
      let access: string
      if (framework === 'hono') {
        // getCookie is imported from 'hono/cookie' when cookie params are present.
        access = `getCookie(c, ${key})`
      } else if (framework === 'express') {
        // Requires cookie-parser middleware: req.cookies['name']
        access = `req.cookies && req.cookies[${key}] as string | undefined`
      } else {
        // Requires @fastify/cookie plugin: req.cookies['name']
        access = `req.cookies[${key}]`
      }
      return `${fieldIndent}${key}: ${access}`
    })
    .join(',\n')
  lines.push(`${inner}// Validate request cookies: returns 422 with Zod issues on failure`)
  lines.push(`${inner}const _ckv = z.object({`)
  lines.push(schemaFields)
  lines.push(`${inner}}).safeParse({`)
  lines.push(rawFields)
  lines.push(`${inner}})`)
}

/**
 * Resolve the response type name and shape for Fastify schema.response wiring.
 * Returns the PascalCase type name of the first JSON 2xx response if it is a
 * direct $ref or an array-of-$ref. Returns undefined for inline schemas, void,
 * text/plain, or octet-stream responses.
 *
 * Priority order mirrors service.ts getReturnInfo: 200, 201, then other 2xx codes.
 */
// fallow-ignore-next-line complexity
function getResponseTypeName(
  operation: OperationObject
): { typeName: string; isArray: boolean } | undefined {
  const responses = operation.responses as
    Record<string, ResponseObject | ReferenceObject> | undefined
  if (responses === undefined) return undefined

  const priority = [
    '200',
    '201',
    ...Object.keys(responses).filter(
      (k) => /^2\d\d$/.test(k) && k !== '200' && k !== '201' && k !== '204'
    ),
  ]

  for (const code of priority) {
    const response = responses[code]
    if (response === undefined || isRef(response)) continue
    const resp = response as ResponseObject
    const content = resp.content as
      Record<string, { schema?: OpenAPIV3_1.SchemaObject | ReferenceObject }> | undefined
    if (content === undefined) continue
    const jsonContent = content['application/json']
    if (jsonContent === undefined || jsonContent.schema === undefined) continue
    const schema = jsonContent.schema
    if (isRef(schema)) {
      return { typeName: refToName((schema as ReferenceObject).$ref), isArray: false }
    }
    const s = schema as OpenAPIV3_1.SchemaObject
    if (s.type === 'array' && s.items !== undefined && isRef(s.items)) {
      return {
        typeName: refToName((s.items as ReferenceObject).$ref),
        isArray: true,
      }
    }
  }

  return undefined
}

interface RouteOperation {
  methodName: string
  httpMethod: SupportedMethod
  path: string
  honoPath: string
  pathParams: string[]
  pathParamValidations: PathParamValidation[]
  queryParams: QueryParam[]
  headerParams: HeaderParam[]
  cookieParams: CookieParam[]
  bodyInfo: BodyInfo | undefined
  responseStatus: ResponseStatus
  /**
   * The PascalCase type name of the primary JSON response schema, if it is a
   * direct component $ref (e.g. 'Pet' for schema: { $ref: '#/components/schemas/Pet' }).
   * Undefined for inline schemas, void responses, text/plain, or octet-stream.
   * Used by the Fastify generator to wire schema.response validation.
   */
  responseTypeName?: string
  /**
   * True when the primary JSON response is an array whose items are a component $ref.
   * In this case responseTypeName holds the items type name, not the array wrapper.
   */
  responseIsArray?: boolean
  /** Primary 2xx application/json response schema (may be a $ref); used by emit_response_validation. */
  primaryResponseSchema?: OpenAPIV3_1.SchemaObject | ReferenceObject
}

function collectOperations(spec: OpenAPIV3_1.Document): RouteOperation[] {
  const writableVariantMap = buildWritableVariantMap(spec)
  // fallow-ignore-next-line code-duplication
  const operations: RouteOperation[] = []

  for (const [path, pathItem] of objectPathItemEntries(spec)) {
    for (const method of SUPPORTED_METHODS) {
      const operation = effectiveOperation(pathItem, method, spec)
      if (operation === undefined) continue

      const methodName = deriveMethodName(operation.operationId, method, path)
      const pathParams = extractPathParamsFromPath(path)
      const pathParamValidations = getPathParamValidations(operation, spec, pathParams)
      const queryParams = getQueryParams(operation, spec)
      const headerParams = getWireParams(operation, 'header')
      const cookieParams = getWireParams(operation, 'cookie')
      const bodyInfo = getBodyInfo(operation, writableVariantMap)
      const responseStatus = getResponseStatus(operation, method)
      const responseTypeInfo = getResponseTypeName(operation)

      operations.push({
        methodName,
        httpMethod: method,
        path,
        honoPath: toHonoPath(path),
        pathParams,
        pathParamValidations,
        queryParams,
        headerParams,
        cookieParams,
        bodyInfo,
        responseStatus,
        responseTypeName: responseTypeInfo?.typeName,
        responseIsArray: responseTypeInfo?.isArray,
        primaryResponseSchema: findPrimaryJsonResponseSchema(operation),
      })
    }
  }

  return operations
}

// ── Response validation (emit_response_validation) ───────────────────────────

/**
 * Zod expression the Hono/Express router validates a JSON service result against when
 * emit_response_validation is on, mirroring the Fastify schema.response semantics:
 *
 * 1. A named schema from input_schema for a $ref / array-of-$ref response (`PetSchema`,
 *    `z.array(PetSchema)`).
 * 2. Otherwise an inline response schema synthesized by the shared synthesizer.
 * 3. Otherwise (a $ref with no named schema, or a shape the synthesizer cannot express)
 *    undefined: Fastify would attach z.unknown(), which accepts anything, so no check is
 *    emitted at all.
 *
 * Only plain JSON responses are validated: void, multi-status envelopes, text/plain and
 * application/octet-stream responses are skipped (as on Fastify).
 */
function responseValidationExpr(
  op: RouteOperation,
  schemaNames: Set<string> | undefined,
  emitResponseValidation: boolean | undefined
): string | undefined {
  if (emitResponseValidation !== true || !isPlainJsonResponse(op.responseStatus)) return undefined
  if (op.responseTypeName !== undefined && schemaNames?.has(`${op.responseTypeName}Schema`)) {
    const name = `${op.responseTypeName}Schema`
    return op.responseIsArray === true ? `z.array(${name})` : name
  }
  if (op.primaryResponseSchema === undefined || isRef(op.primaryResponseSchema)) return undefined
  const expr = synthesizeResponseSchemaExpr(op.primaryResponseSchema)
  return expr === 'z.unknown()' ? undefined : expr
}

/** True for a single-status JSON response body (not void, multi-status, text or binary). */
function isPlainJsonResponse(rs: ResponseStatus): boolean {
  if (rs.isVoid || rs.isMultiStatus === true) return false
  return (
    rs.responseContentType !== 'text/plain' && rs.responseContentType !== 'application/octet-stream'
  )
}

/** Push the `z` import and the input_schema import (aliased for spec_prefix) when needed. */
function pushZodAndSchemaImports(
  lines: string[],
  needsZod: boolean,
  importSchemaNames: Set<string>,
  options: RouterOptions | undefined
): void {
  if (needsZod) {
    lines.push(`import { z } from 'zod'`)
  }
  if (importSchemaNames.size > 0 && options?.schemaImportPath !== undefined) {
    const specifiers = formatSchemaImportSpecifiers(importSchemaNames, options.schemaImportAliases)
    lines.push(`import { ${specifiers} } from '${options.schemaImportPath}'`)
  }
}

/** Response schema names actually referenced by the response-validation blocks. */
function collectResponseValidationSchemaNames(
  operations: RouteOperation[],
  options: RouterOptions | undefined
): Set<string> {
  const used = new Set<string>()
  if (options?.emitResponseValidation !== true || options.schemaNames === undefined) return used
  for (const op of operations) {
    const expr = responseValidationExpr(op, options.schemaNames, true)
    if (expr !== undefined && op.responseTypeName !== undefined) {
      const name = `${op.responseTypeName}Schema`
      if (options.schemaNames.has(name)) used.add(name)
    }
  }
  return used
}

// ── Shared options interface ──────────────────────────────────────────────────

interface RouterOptions {
  schemaNames?: Set<string>
  schemaImportPath?: string
  /**
   * Bare schema name -> actual exported name, for spec_prefix (#334). Prefixed exports are
   * imported under their bare name (`PublicApiGetUserSchema as GetUserSchema`).
   */
  schemaImportAliases?: Map<string, string>
  /**
   * Shape of router-produced error responses. 'problem+json' emits RFC 9457 / RFC 7807
   * `application/problem+json` bodies; 'default' (or unset) keeps `{ error, issues? }`.
   */
  errorFormat?: ErrorFormat
  /**
   * When true, safeParse each JSON service result against its response schema before sending
   * (a named schema from input_schema, else a synthesized inline schema). On failure the
   * router responds 500 without the result. Same fallback semantics as the Fastify emitter.
   */
  emitResponseValidation?: boolean
  /**
   * When set, matches the `contextType` from ServiceOptions. The generated router
   * handlers extract a context value from the framework's native channel and pass
   * it as the final argument to every service call.
   *
   * Framework channels used:
   *   Hono:    `c` (the Hono Context object)
   *   Express: `req` (the Express Request object)
   *   Fastify: `req` (the Fastify Request object)
   *
   * Must match the value set in ServiceOptions so service call signatures align.
   */
  contextType?: string
  /**
   * Relative import path (from the generated router.ts) to the shared `_shared/errors.js`
   * module. Defaults to `./_shared/errors.js` when not provided.
   * The generator always passes the correct path based on the shared dir derivation logic.
   */
  errorsImportPath?: string
}

interface GeneratorSetup {
  sortedBodyTypes: string[]
  usedSchemaNames: Set<string>
  usedResponseSchemaNames: Set<string>
  /** Schema names to import from input_schema: body schemas + response-validation schemas. */
  importSchemaNames: Set<string>
  needsZod: boolean
}

/** Collect the subset of schemaNames actually used by the given operations. */
function collectUsedSchemaNames(
  operations: RouteOperation[],
  schemaNames: Set<string>
): Set<string> {
  const used = new Set<string>()
  for (const op of operations) {
    // multipart/form-data and application/octet-stream bodies are never validated against a
    // JSON schema. A same-named schema may exist for the operation's response (C1 naming);
    // excluding these content types prevents that schema from being imported as a body schema.
    const isNonJsonBody =
      op.bodyInfo?.contentType === 'multipart/form-data' ||
      op.bodyInfo?.contentType === 'application/octet-stream'
    if (isNonJsonBody) continue
    const typeName = op.bodyInfo?.typeName
    if (typeName === undefined) continue
    const schemaName = `${typeName}Schema`
    if (schemaNames.has(schemaName)) used.add(schemaName)
  }
  return used
}

/**
 * Collect body type names, used schema names, and whether Zod is needed.
 * Shared by all three generator functions to avoid duplication.
 */
// fallow-ignore-next-line complexity
function collectGeneratorSetup(
  operations: RouteOperation[],
  options?: RouterOptions
): GeneratorSetup {
  const sortedBodyTypes = collectSortedBodyTypes(operations)
  const usedSchemaNames =
    options?.schemaNames !== undefined
      ? collectUsedSchemaNames(operations, options.schemaNames)
      : new Set<string>()
  const usedResponseSchemaNames =
    options?.schemaNames !== undefined
      ? collectUsedResponseSchemaNames(operations, options.schemaNames)
      : new Set<string>()
  // Zod is needed for param validation, body schema validation, or array response schemas.
  // Array response schemas emit z.array(XSchema) which requires the z import.
  const hasArrayResponseSchema =
    usedResponseSchemaNames.size > 0 &&
    operations.some(
      (op) =>
        op.responseIsArray === true &&
        op.responseTypeName !== undefined &&
        usedResponseSchemaNames.has(`${op.responseTypeName}Schema`)
    )
  // emit_response_validation: z.array(...) wrappers and synthesized inline schemas need z;
  // a bare named schema (PetSchema.safeParse) does not.
  const responseValidationNeedsZod = operations.some((op) =>
    responseValidationExpr(op, options?.schemaNames, options?.emitResponseValidation)?.startsWith(
      'z.'
    )
  )
  const needsZod =
    (usedSchemaNames.size > 0 && options?.schemaImportPath !== undefined) ||
    operationsNeedZodForParams(operations) ||
    (usedResponseSchemaNames.size > 0 &&
      options?.schemaImportPath !== undefined &&
      hasArrayResponseSchema) ||
    responseValidationNeedsZod
  const importSchemaNames = new Set([
    ...usedSchemaNames,
    ...collectResponseValidationSchemaNames(operations, options),
  ])
  return { sortedBodyTypes, usedSchemaNames, usedResponseSchemaNames, importSchemaNames, needsZod }
}

// ── Hono route handler ────────────────────────────────────────────────────────

// fallow-ignore-next-line complexity
function buildRouteHandler(
  op: RouteOperation,
  indent: string,
  schemaNames?: Set<string>,
  contextType?: string,
  errorFormat?: ErrorFormat,
  emitResponseValidation?: boolean
): string {
  const lines: string[] = []
  lines.push(`${indent}app.${op.httpMethod}(${JSON.stringify(op.honoPath)}, async (c) => {`)

  // Path param format validation (e.g. uuid)
  if (op.pathParamValidations.length > 0) {
    emitPathValidation(lines, op.pathParamValidations, indent, 'hono')
    lines.push(`${indent}  if (!_pv.success) {`)
    lines.push(
      `${indent}    ${honoErrorReturn(422, 'Invalid path parameters', '_pv.error.issues', errorFormat)}`
    )
    lines.push(`${indent}  }`)
  }

  // Query params extraction
  if (op.queryParams.length > 0) {
    // Emit deepObject assembly blocks before the params object.
    // c.req.queries() returns Record<string, string[]> with raw bracket-notation keys.
    const deepObjectParams = op.queryParams.filter((q) => q.isDeepObject === true)
    if (deepObjectParams.length > 0) {
      lines.push(`${indent}  const _dq = c.req.queries()`)
      for (const q of deepObjectParams) {
        lines.push(
          `${indent}  const _deep_${q.name} = _bracketQuery(_dq, ${JSON.stringify(q.rawName)}, true)`
        )
      }
    }

    const fields = op.queryParams
      .map((q) => {
        if (q.isDeepObject === true) {
          // Already assembled above as a local variable
          const direct = q.tsType === 'never' ? `c.req.query(${queryKey(q.rawName)}) ?? ` : ''
          return `    ${q.name}: ${direct}_deep_${q.name}`
        }
        if (q.delimiterStyle || q.isArray) {
          const base = `c.req.queries(${queryKey(q.rawName)})`
          return `    ${q.name}: ${arrayQueryExpr(q, base)}`
        }
        if (q.tsType === 'number' && !q.integer && !q.numericEnum) {
          return `    ${q.name}: c.req.query(${queryKey(q.rawName)}) !== undefined ? Number(c.req.query(${queryKey(q.rawName)})) : undefined`
        }
        if (q.tsType === 'boolean') {
          // 'true'/'false' become booleans; anything else is passed through unchanged so the
          // z.boolean() validation below still rejects it with 422 (absent stays undefined).
          return `    ${q.name}: _toQueryBool(c.req.query(${queryKey(q.rawName)}))`
        }
        return `    ${q.name}: c.req.query(${queryKey(q.rawName)}) ?? undefined`
      })
      .join(',\n')
    lines.push(`${indent}  const params = {`)
    lines.push(fields)
    lines.push(`${indent}  }`)

    // Validate query params when there are required or typed (non-string) params
    if (queryParamsNeedValidation(op.queryParams)) {
      emitQueryValidation(lines, op.queryParams, indent)
      lines.push(`${indent}  if (!_qv.success) {`)
      lines.push(
        `${indent}    ${honoErrorReturn(422, 'Invalid query parameters', '_qv.error.issues', errorFormat)}`
      )
      lines.push(`${indent}  }`)
    }
  }

  // Header param validation
  if (op.headerParams.length > 0) {
    emitHeaderValidation(lines, op.headerParams, indent, 'hono')
    lines.push(`${indent}  if (!_hv.success) {`)
    lines.push(
      `${indent}    ${honoErrorReturn(422, 'Invalid request headers', '_hv.error.issues', errorFormat)}`
    )
    lines.push(`${indent}  }`)
  }

  // Cookie param validation
  // Requires @fastify/cookie on Fastify, cookie-parser on Express, getCookie from hono/cookie on Hono.
  if (op.cookieParams.length > 0) {
    emitCookieValidation(lines, op.cookieParams, indent, 'hono')
    lines.push(`${indent}  if (!_ckv.success) {`)
    lines.push(
      `${indent}    ${honoErrorReturn(422, 'Invalid request cookies', '_ckv.error.issues', errorFormat)}`
    )
    lines.push(`${indent}  }`)
  }

  // Body extraction
  let bodyVarName = 'body'
  if (op.bodyInfo !== undefined) {
    // Synthesized names (inline schemas) are schema-only; the TS type is unknown.
    // A request body uses the XWritable variant when the schema has readOnly/writeOnly props
    // (direct or transitive); the validation schema name below stays ${typeName}Schema.
    const typeDecl =
      op.bodyInfo.typeName !== undefined && !op.bodyInfo.isSynthesized
        ? (op.bodyInfo.writableTypeName ?? op.bodyInfo.typeName)
        : 'unknown'

    if (op.bodyInfo.contentType === 'application/x-www-form-urlencoded') {
      // Form-urlencoded: check Content-Type then decode with parseBody().
      // Values arrive as strings; Zod coercion handles type conversion (e.g. z.coerce.number()).
      lines.push(`${indent}  const _ct = c.req.header('content-type') ?? ''`)
      lines.push(
        `${indent}  if (!_ct.toLowerCase().startsWith('application/x-www-form-urlencoded')) {`
      )
      lines.push(
        `${indent}    ${honoErrorReturn(415, 'Unsupported Media Type', undefined, errorFormat)}`
      )
      lines.push(`${indent}  }`)
      lines.push(`${indent}  const body: unknown = await c.req.parseBody()`)
    } else if (op.bodyInfo.contentType === 'multipart/form-data') {
      // Multipart: decode with parseBody({ all: true }) so repeated file fields arrive as arrays.
      // File fields are web-standard File objects; text fields are strings.
      // No manual Content-Type check needed: parseBody handles multipart natively in Hono.
      lines.push(
        `${indent}  // multipart/form-data: parseBody({ all: true }) collects repeated keys into arrays.`
      )
      lines.push(`${indent}  const body: unknown = await c.req.parseBody({ all: true })`)
    } else {
      // JSON body: check Content-Type then parse with JSON.parse (not c.req.json()).
      // c.req.text() + JSON.parse() is used instead of c.req.json() because Hono's
      // c.req.json() silently returns null for an empty body instead of throwing,
      // which would pass the try/catch and reach Zod as null, causing a 422 rather
      // than the correct 400. JSON.parse('') always throws SyntaxError.
      lines.push(`${indent}  const _ct = c.req.header('content-type') ?? ''`)
      lines.push(`${indent}  if (!_ct.toLowerCase().startsWith('application/json')) {`)
      lines.push(
        `${indent}    ${honoErrorReturn(415, 'Unsupported Media Type', undefined, errorFormat)}`
      )
      lines.push(`${indent}  }`)
      lines.push(`${indent}  let body: ${typeDecl}`)
      lines.push(`${indent}  try {`)
      lines.push(`${indent}    body = JSON.parse(await c.req.text()) as ${typeDecl}`)
      lines.push(`${indent}  } catch {`)
      lines.push(
        `${indent}    ${honoErrorReturn(400, 'Invalid JSON body', undefined, errorFormat)}`
      )
      lines.push(`${indent}  }`)
    }

    // Zod validation when schema is available.
    // multipart/form-data and application/octet-stream are never validated against a JSON schema:
    // they carry binary/mixed payloads that no Zod schema can describe at the body level.
    const isNonJsonBody =
      op.bodyInfo.contentType === 'multipart/form-data' ||
      op.bodyInfo.contentType === 'application/octet-stream'
    const schemaName =
      !isNonJsonBody && op.bodyInfo.typeName !== undefined
        ? `${op.bodyInfo.typeName}Schema`
        : undefined
    if (schemaName !== undefined && schemaNames !== undefined && schemaNames.has(schemaName)) {
      lines.push(`${indent}  // Validate request body: returns 422 with Zod issues on failure`)
      lines.push(`${indent}  const parseResult = ${schemaName}.safeParse(body)`)
      lines.push(`${indent}  if (!parseResult.success) {`)
      lines.push(
        `${indent}    ${honoErrorReturn(422, 'Invalid request body', 'parseResult.error.issues', errorFormat)}`
      )
      lines.push(`${indent}  }`)
      // Forward the validated/coerced data (parseResult.data), NOT the raw parsed body,
      // so Zod coercion is preserved (e.g. form-urlencoded numeric fields via
      // z.coerce.number()). Cast to the declared model type so the service-call type
      // stays correct even when the schema infers a narrower shape (e.g. z.unknown()
      // for inline-union properties); safeParse above guarantees runtime safety.
      lines.push(`${indent}  const validatedBody = parseResult.data as ${typeDecl}`)
      bodyVarName = 'validatedBody'
    }
  }

  // Build service call args
  const serviceArgs: string[] = []
  for (const p of op.pathParams) {
    serviceArgs.push(`c.req.param(${JSON.stringify(p)})`)
  }
  if (op.bodyInfo !== undefined) {
    serviceArgs.push(bodyVarName)
  }
  if (op.queryParams.length > 0) {
    // After successful Zod validation _qv.data carries the correct required/typed
    // values (e.g. string[] for delimited arrays, object shape for deepObject params,
    // and non-optional values for required scalar params). Use _qv.data when validation
    // was applied; fall back to params when no validation is needed.
    serviceArgs.push(queryParamsNeedValidation(op.queryParams) ? '_qv.data' : 'params')
  }
  // Context arg: pass the Hono Context object (c) as the final argument when contextType is set.
  if (contextType !== undefined) {
    serviceArgs.push('c')
  }

  const serviceCall = `service.${op.methodName}(${serviceArgs.join(', ')})`

  // Response — wrap in try/catch to map HttpError to its status
  lines.push(`${indent}  try {`)
  if (op.responseStatus.isVoid) {
    lines.push(`${indent}    await ${serviceCall}`)
    lines.push(`${indent}    return new Response(null, { status: ${op.responseStatus.status} })`)
  } else if (op.responseStatus.isMultiStatus === true) {
    // Multi-status: service returns { status: number; body: T }; router forwards both.
    lines.push(`${indent}    const _envelope = await ${serviceCall}`)
    lines.push(`${indent}    return c.json(_envelope.body, _envelope.status as any)`)
  } else if (op.responseStatus.responseContentType === 'text/plain') {
    if (op.responseStatus.status === 200) {
      lines.push(`${indent}    return c.text(await ${serviceCall})`)
    } else {
      lines.push(`${indent}    return c.text(await ${serviceCall}, ${op.responseStatus.status})`)
    }
  } else if (op.responseStatus.responseContentType === 'application/octet-stream') {
    if (op.responseStatus.status === 200) {
      lines.push(`${indent}    const _result = await ${serviceCall}`)
      lines.push(
        `${indent}    return new Response(_result as BodyInit, { headers: { 'content-type': 'application/octet-stream' } })`
      )
    } else {
      lines.push(`${indent}    const _result = await ${serviceCall}`)
      lines.push(
        `${indent}    return new Response(_result as BodyInit, { status: ${op.responseStatus.status}, headers: { 'content-type': 'application/octet-stream' } })`
      )
    }
  } else if (responseValidationExpr(op, schemaNames, emitResponseValidation) !== undefined) {
    // emit_response_validation: send only a result that matches the response schema
    // (parsed data, so undeclared keys are stripped); otherwise 500 without the result.
    const rvExpr = responseValidationExpr(op, schemaNames, emitResponseValidation)!
    const statusArg = op.responseStatus.status === 200 ? '' : `, ${op.responseStatus.status}`
    lines.push(`${indent}    const _rv = ${rvExpr}.safeParse(await ${serviceCall})`)
    lines.push(`${indent}    if (!_rv.success) {`)
    lines.push(
      `${indent}      ${honoErrorReturn(500, 'Response validation failed', undefined, errorFormat)}`
    )
    lines.push(`${indent}    }`)
    lines.push(`${indent}    return c.json(_rv.data${statusArg})`)
  } else if (op.responseStatus.status === 200) {
    lines.push(`${indent}    return c.json(await ${serviceCall})`)
  } else {
    lines.push(`${indent}    return c.json(await ${serviceCall}, ${op.responseStatus.status})`)
  }
  lines.push(`${indent}  } catch (err) {`)
  lines.push(`${indent}    if (err instanceof HttpError) {`)
  lines.push(`${indent}      ${honoHttpErrorReturn(errorFormat)}`)
  lines.push(`${indent}    }`)
  lines.push(`${indent}    throw err`)
  lines.push(`${indent}  }`)

  lines.push(`${indent}})`)
  return lines.join('\n')
}

// ── Express route handler ─────────────────────────────────────────────────────

// fallow-ignore-next-line complexity
function buildExpressRouteHandler(
  op: RouteOperation,
  indent: string,
  schemaNames?: Set<string>,
  contextType?: string,
  errorFormat?: ErrorFormat,
  emitResponseValidation?: boolean
): string {
  const lines: string[] = []
  lines.push(
    `${indent}router.${op.httpMethod}(${JSON.stringify(op.honoPath)}, async (req: Request, res: Response) => {`
  )

  // Path param format validation (e.g. uuid)
  if (op.pathParamValidations.length > 0) {
    emitPathValidation(lines, op.pathParamValidations, indent, 'express')
    lines.push(`${indent}  if (!_pv.success) {`)
    lines.push(
      `${indent}    ${expressErrorReturn(422, 'Invalid path parameters', '_pv.error.issues', errorFormat)}`
    )
    lines.push(`${indent}  }`)
  }

  // Query params extraction
  if (op.queryParams.length > 0) {
    const exactKeys = needsWireQuery(op)
    if (exactKeys) {
      lines.push(
        `${indent}  const _wireQuery = new URLSearchParams(req.url.split('?').slice(1).join('?'))`
      )
    }
    const parsedScalars =
      exactKeys &&
      op.queryParams.some(
        (q) => !usesWireQuery(q) && !q.isDeepObject && !exactScalar(q, op.queryParams)
      )
    if (needsParsedArrays(op) || parsedScalars) {
      // qs returns an ordinary object. Only own keys can be supplied on the wire.
      lines.push(
        `${indent}  const _parsedQuery: Record<string, unknown> = Object.assign(Object.create(null), req.query)`
      )
    }
    const scalarSource = parsedScalars ? '_parsedQuery' : 'req.query'
    const fields = op.queryParams
      .map((q) => {
        if (q.isDeepObject === true) {
          return `    ${q.name}: ${expressDeepObjectExpr(q)}`
        }
        if (q.isArray === true || q.delimiterStyle !== undefined) {
          return `    ${q.name}: ${expressArrayQueryExpr(q, op.queryParams)}`
        }
        const access = exactScalar(q, op.queryParams)
          ? `_queryScalar(_wireQuery, ${queryKey(q.rawName)})`
          : `${scalarSource}[${queryKey(q.rawName)}]`
        if (q.tsType === 'number' && !q.integer && !q.numericEnum) {
          // Guard undefined so an absent optional param stays undefined instead of NaN (→ 422).
          return `    ${q.name}: ${access} === undefined ? undefined : typeof ${access} === 'string' ? Number(${access}) : NaN`
        }
        if (q.tsType === 'boolean') {
          // Absent stays undefined; values other than 'true'/'false' still fail z.boolean().
          return `    ${q.name}: _toQueryBool(${access})`
        }
        return `    ${q.name}: ${access} as string | undefined`
      })
      .join(',\n')
    lines.push(`${indent}  const params = {`)
    lines.push(fields)
    lines.push(`${indent}  }`)

    // Validate query params when there are required or typed (non-string) params
    if (queryParamsNeedValidation(op.queryParams)) {
      emitQueryValidation(lines, op.queryParams, indent)
      lines.push(`${indent}  if (!_qv.success) {`)
      lines.push(
        `${indent}    ${expressErrorReturn(422, 'Invalid query parameters', '_qv.error.issues', errorFormat)}`
      )
      lines.push(`${indent}  }`)
    }
  }

  // Header param validation
  if (op.headerParams.length > 0) {
    emitHeaderValidation(lines, op.headerParams, indent, 'express')
    lines.push(`${indent}  if (!_hv.success) {`)
    lines.push(
      `${indent}    ${expressErrorReturn(422, 'Invalid request headers', '_hv.error.issues', errorFormat)}`
    )
    lines.push(`${indent}  }`)
  }

  // Cookie param validation
  // Requires cookie-parser middleware: app.use(cookieParser()) before mounting this router.
  if (op.cookieParams.length > 0) {
    emitCookieValidation(lines, op.cookieParams, indent, 'express')
    lines.push(`${indent}  if (!_ckv.success) {`)
    lines.push(
      `${indent}    ${expressErrorReturn(422, 'Invalid request cookies', '_ckv.error.issues', errorFormat)}`
    )
    lines.push(`${indent}  }`)
  }

  // Body extraction, with optional Zod validation.
  // For both JSON and form-urlencoded bodies Express pre-populates req.body via middleware
  // (express.json() for JSON, express.urlencoded() for form). The router just reads req.body.
  // For multipart/form-data: assumes multer (or equivalent) middleware is applied before this
  // router, populating req.files and req.body with the parsed multipart fields.
  let bodyVarName = 'body'
  if (op.bodyInfo !== undefined) {
    if (op.bodyInfo.contentType === 'multipart/form-data') {
      // Multipart assumption: multer middleware populates req.files (file fields) and
      // req.body (text fields) before this handler runs. Merge them for service consumption.
      lines.push(
        `${indent}  // multipart/form-data: assumes multer middleware has populated req.files + req.body.`
      )
      lines.push(`${indent}  const body = { ...req.body, ...(req as any).files } as unknown`)
    } else {
      const schemaName =
        op.bodyInfo.typeName !== undefined ? `${op.bodyInfo.typeName}Schema` : undefined
      const useZod =
        schemaName !== undefined && schemaNames !== undefined && schemaNames.has(schemaName)

      if (useZod) {
        lines.push(`${indent}  // Validate request body: returns 422 with Zod issues on failure`)
        lines.push(`${indent}  const parseResult = ${schemaName}.safeParse(req.body)`)
        lines.push(`${indent}  if (!parseResult.success) {`)
        lines.push(
          `${indent}    ${expressErrorReturn(422, 'Invalid request body', 'parseResult.error.issues', errorFormat)}`
        )
        lines.push(`${indent}  }`)
        // Cast parseResult.data to the declared model type so the service call receives
        // the correct TypeScript type even when the Zod schema infers a narrower or
        // different shape (e.g. z.unknown() for inline-union properties). The cast is
        // safe because safeParse already confirmed the value is structurally valid.
        const typeDecl =
          op.bodyInfo.typeName !== undefined && !op.bodyInfo.isSynthesized
            ? (op.bodyInfo.writableTypeName ?? op.bodyInfo.typeName)
            : 'unknown'
        lines.push(`${indent}  const validatedBody = parseResult.data as ${typeDecl}`)
        bodyVarName = 'validatedBody'
      } else {
        // Synthesized names (inline schemas) have no model type — use plain cast to unknown.
        const typeAnnotation =
          op.bodyInfo.typeName !== undefined && !op.bodyInfo.isSynthesized
            ? ` as ${op.bodyInfo.writableTypeName ?? op.bodyInfo.typeName}`
            : ''
        lines.push(`${indent}  const body = req.body${typeAnnotation}`)
      }
    }
  }

  // Build service call args
  const serviceArgs: string[] = []
  for (const p of op.pathParams) {
    // Cast to string: Express 5 types req.params values as string | string[],
    // but path params are always single strings in practice.
    serviceArgs.push(`(req.params['${p}'] as string)`)
  }
  if (op.bodyInfo !== undefined) {
    serviceArgs.push(bodyVarName)
  }
  if (op.queryParams.length > 0) {
    // After successful Zod validation _qv.data carries the correct required/typed
    // values (e.g. string[] for delimited arrays, object shape for deepObject params,
    // and non-optional values for required scalar params). Use _qv.data when validation
    // was applied; fall back to params when no validation is needed.
    serviceArgs.push(queryParamsNeedValidation(op.queryParams) ? '_qv.data' : 'params')
  }
  // Context arg: pass the Express Request object (req) as the final argument when contextType is set.
  if (contextType !== undefined) {
    serviceArgs.push('req')
  }

  const serviceCall = `service.${op.methodName}(${serviceArgs.join(', ')})`

  // Response — wrap in try/catch to map HttpError to its status
  lines.push(`${indent}  try {`)
  if (op.responseStatus.isVoid) {
    lines.push(`${indent}    await ${serviceCall}`)
    lines.push(`${indent}    res.status(${op.responseStatus.status}).end()`)
  } else if (op.responseStatus.isMultiStatus === true) {
    // Multi-status: service returns { status: number; body: T }; router forwards both.
    lines.push(`${indent}    const _envelope = await ${serviceCall}`)
    lines.push(`${indent}    res.status(_envelope.status).json(_envelope.body)`)
  } else if (op.responseStatus.responseContentType === 'text/plain') {
    if (op.responseStatus.status === 200) {
      lines.push(`${indent}    res.type('text/plain').send(await ${serviceCall})`)
    } else {
      lines.push(
        `${indent}    res.status(${op.responseStatus.status}).type('text/plain').send(await ${serviceCall})`
      )
    }
  } else if (op.responseStatus.responseContentType === 'application/octet-stream') {
    if (op.responseStatus.status === 200) {
      lines.push(
        `${indent}    res.setHeader('Content-Type', 'application/octet-stream').send(Buffer.from(await ${serviceCall}))`
      )
    } else {
      lines.push(
        `${indent}    res.status(${op.responseStatus.status}).setHeader('Content-Type', 'application/octet-stream').send(Buffer.from(await ${serviceCall}))`
      )
    }
  } else if (responseValidationExpr(op, schemaNames, emitResponseValidation) !== undefined) {
    // emit_response_validation: send only a result that matches the response schema
    // (parsed data, so undeclared keys are stripped); otherwise 500 without the result.
    const rvExpr = responseValidationExpr(op, schemaNames, emitResponseValidation)!
    const statusPrefix =
      op.responseStatus.status === 200 ? 'res' : `res.status(${op.responseStatus.status})`
    lines.push(`${indent}    const _rv = ${rvExpr}.safeParse(await ${serviceCall})`)
    lines.push(`${indent}    if (!_rv.success) {`)
    lines.push(
      `${indent}      ${expressErrorReturn(500, 'Response validation failed', undefined, errorFormat)}`
    )
    lines.push(`${indent}    }`)
    lines.push(`${indent}    ${statusPrefix}.json(_rv.data)`)
  } else if (op.responseStatus.status === 200) {
    lines.push(`${indent}    res.json(await ${serviceCall})`)
  } else {
    lines.push(`${indent}    res.status(${op.responseStatus.status}).json(await ${serviceCall})`)
  }
  lines.push(`${indent}  } catch (err) {`)
  lines.push(`${indent}    if (err instanceof HttpError) {`)
  lines.push(`${indent}      ${expressHttpErrorReturn(errorFormat)}`)
  lines.push(`${indent}    }`)
  lines.push(`${indent}    throw err`)
  lines.push(`${indent}  }`)

  lines.push(`${indent}})`)
  return lines.join('\n')
}

// ── Zod import helpers ────────────────────────────────────────────────────────

/**
 * Returns true when any operation in the list generates param validation code
 * that requires Zod (path format validation, required/typed query params, header params,
 * or cookie params).
 */
function operationsNeedZodForParams(operations: RouteOperation[]): boolean {
  for (const op of operations) {
    if (op.pathParamValidations.length > 0) return true
    if (queryParamsNeedValidation(op.queryParams)) return true
    if (op.headerParams.length > 0) return true
    if (op.cookieParams.length > 0) return true
  }
  return false
}

// ── Express router generator ──────────────────────────────────────────────────

// fallow-ignore-next-line complexity
export function generateExpressRouter(
  spec: OpenAPIV3_1.Document,
  options?: RouterOptions
): GeneratedFile {
  const serviceName = deriveServiceName(spec)
  const operations = collectOperations(spec)
  const { sortedBodyTypes, importSchemaNames, needsZod } = collectGeneratorSetup(
    operations,
    options
  )
  // usedResponseSchemaNames is Fastify-only; Express imports response schemas only for the
  // emit_response_validation blocks (see collectResponseValidationSchemaNames).

  const lines: string[] = []
  lines.push('// This file is auto-generated. Do not edit manually.')
  lines.push(
    '// Express: apply express.json() middleware before mounting this router so req.body is populated.'
  )
  lines.push('')
  lines.push("import { Router } from 'express'")
  lines.push("import type { Request, Response } from 'express'")
  if (sortedBodyTypes.length > 0) {
    lines.push(`import type { ${sortedBodyTypes.join(', ')} } from './models.js'`)
  }
  const ctx = options?.contextType
  const serviceRef = ctx !== undefined ? `${serviceName}<${ctx}>` : serviceName
  lines.push(`import type { ${serviceName} } from './service.js'`)
  pushZodAndSchemaImports(lines, needsZod, importSchemaNames, options)
  const expressErrorsPath = options?.errorsImportPath ?? './_shared/errors.js'
  lines.push('')
  lines.push(`import { HttpError } from '${expressErrorsPath}'`)
  lines.push(`export { HttpError } from '${expressErrorsPath}'`)
  lines.push('')

  if (
    operations.some((op) => op.queryParams.some((q) => q.isDeepObject && q.rawName.includes('[')))
  ) {
    // Do not collapse duplicate keys: scalar property validators must see an array.
    lines.push(
      'function _wireFields(query: URLSearchParams) {',
      '  const fields: Record<string, string | string[]> = Object.create(null)',
      '  query.forEach((value, key) => {',
      '    const prev = fields[key]',
      '    if (Array.isArray(prev)) prev.push(value)',
      '    else fields[key] = prev === undefined ? value : [prev, value]',
      '  })',
      '  return fields',
      '}',
      ''
    )
  }
  const hasExactScalar = operations.some((op) =>
    op.queryParams.some((q) => exactScalar(q, op.queryParams))
  )
  if (
    hasExactScalar ||
    operations.some((op) => op.queryParams.some((q) => q.isArray || q.delimiterStyle))
  ) {
    if (operations.some(needsParsedArrays)) {
      lines.push(
        'function _invalidArrayShape(value: unknown): boolean {',
        "  return value !== undefined && typeof value !== 'string' && !(Array.isArray(value) && value.every(v => typeof v === 'string'))",
        '}',
        ''
      )
    }
    lines.push(
      'function _toQueryArray(query: URLSearchParams, key: string, brackets = false, parsed?: unknown): string[] | undefined {'
    )
    lines.push(
      `  const values = brackets ? Array.from(query).filter(([k]) => k === key || k === key + '[]').map(([, v]) => v) : query.getAll(key)`,
      `  if (Array.isArray(parsed) && parsed.length > values.length && parsed.every(v => typeof v === 'string')) return parsed`
    )
    lines.push('  return values.length ? values : undefined')
    lines.push('}', '')
    if (hasExactScalar) {
      lines.push('function _queryScalar(query: URLSearchParams, key: string) {')
      lines.push('  const values = _toQueryArray(query, key)')
      lines.push('  return values?.length === 1 ? values[0] : values')
      lines.push('}', '')
    }
  }

  emitBracketQueryHelper(lines, operations)
  emitIntegerInput(lines, operations)
  if (needsQueryBoolHelper(operations)) lines.push(...TO_QUERY_BOOL_HELPER)
  if (isProblemJson(options?.errorFormat)) lines.push(...expressProblemHelperLines())
  lines.push(`export function createRouter(service: ${serviceRef}): Router {`)
  lines.push('  const router = Router()')
  lines.push('')

  for (const op of operations) {
    lines.push(
      buildExpressRouteHandler(
        op,
        '  ',
        options?.schemaNames,
        ctx,
        options?.errorFormat,
        options?.emitResponseValidation
      )
    )
    lines.push('')
  }

  lines.push('  return router')
  lines.push('}')
  lines.push('')

  return {
    filename: 'router.ts',
    content: lines.join('\n'),
  }
}

// ── Hono router generator ─────────────────────────────────────────────────────

// fallow-ignore-next-line complexity
export function generateRouter(spec: OpenAPIV3_1.Document, options?: RouterOptions): GeneratedFile {
  const serviceName = deriveServiceName(spec)
  const operations = collectOperations(spec)
  const { sortedBodyTypes, importSchemaNames, needsZod } = collectGeneratorSetup(
    operations,
    options
  )

  const lines: string[] = []
  lines.push('// This file is auto-generated. Do not edit manually.')
  lines.push('')
  const ctx = options?.contextType
  const serviceRef = ctx !== undefined ? `${serviceName}<${ctx}>` : serviceName
  // getCookie from hono/cookie is needed when any operation declares cookie params.
  const needsGetCookie = operations.some((op) => op.cookieParams.length > 0)
  lines.push("import { Hono } from 'hono'")
  if (needsGetCookie) {
    lines.push("import { getCookie } from 'hono/cookie'")
  }
  if (sortedBodyTypes.length > 0) {
    lines.push(`import type { ${sortedBodyTypes.join(', ')} } from './models.js'`)
  }
  lines.push(`import type { ${serviceName} } from './service.js'`)
  pushZodAndSchemaImports(lines, needsZod, importSchemaNames, options)
  const honoErrorsPath = options?.errorsImportPath ?? './_shared/errors.js'
  lines.push('')
  lines.push(`import { HttpError } from '${honoErrorsPath}'`)
  lines.push(`export { HttpError } from '${honoErrorsPath}'`)
  lines.push('')
  emitBracketQueryHelper(lines, operations)
  emitIntegerInput(lines, operations)
  if (needsQueryBoolHelper(operations)) lines.push(...TO_QUERY_BOOL_HELPER)
  if (isProblemJson(options?.errorFormat)) lines.push(...honoProblemHelperLines())
  lines.push(`export function createRouter(service: ${serviceRef}): Hono {`)
  lines.push('  const app = new Hono()')
  lines.push('')

  for (const op of operations) {
    lines.push(
      buildRouteHandler(
        op,
        '  ',
        options?.schemaNames,
        ctx,
        options?.errorFormat,
        options?.emitResponseValidation
      )
    )
    lines.push('')
  }

  lines.push('  return app')
  lines.push('}')
  lines.push('')

  return {
    filename: 'router.ts',
    content: lines.join('\n'),
  }
}
