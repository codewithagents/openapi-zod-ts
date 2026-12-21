// Shared operation IR helpers consumed by the framework router emitters (router.ts, fastify-type-provider.ts). Framework-divergent logic stays in each emitter.
import type { OpenAPIV3_1 } from 'openapi-types'
import {
  type SupportedMethod,
  isRef,
  applyStringConstraints,
  parameterType,
  wireDefault,
  numericEnum,
  stringEnum,
  type BodyInfo,
} from './shared.js'

type OperationObject = OpenAPIV3_1.OperationObject
type ReferenceObject = OpenAPIV3_1.ReferenceObject
type ResponseObject = OpenAPIV3_1.ResponseObject

/** Represents a header parameter to validate. */
export interface HeaderParam {
  /** Header name as defined in the spec (e.g. 'x-api-key'). */
  rawName: string
  /** Whether the header is required. */
  required: boolean
  /** Allowed values from the schema enum constraint. */
  enum?: string[]
  numericEnum?: number[]
  default?: string
  allowBooleanWire?: boolean
  numberAlternative?: OpenAPIV3_1.SchemaObject
  numericSchema?: OpenAPIV3_1.SchemaObject
  format?: string
  /** Minimum string length from schema.minLength. */
  minLength?: number
  /** Maximum string length from schema.maxLength. */
  maxLength?: number
  /** Regex pattern from schema.pattern. */
  pattern?: string
}

/** Cookie names retain their original case. */
export type CookieParam = HeaderParam

export interface ResponseStatus {
  status: number
  isVoid: boolean
  /**
   * The content type declared by the success response.
   * Drives the framework-specific response emit (c.json / c.text / c.body).
   * Defaults to 'application/json' for JSON and void responses.
   */
  responseContentType: 'application/json' | 'text/plain' | 'application/octet-stream'
  /**
   * True when the operation declares more than one 2xx success response.
   * The service method returns { status: number; body: T } and the router
   * forwards result.status and result.body verbatim, letting the handler
   * choose the appropriate status code at runtime.
   */
  isMultiStatus?: boolean
}

/**
 * Minimal operation shape required by collectSortedBodyTypes and collectRouteSchemaNames.
 * Both RouteOperation local types in router.ts and fastify-type-provider.ts satisfy this
 * interface structurally.
 */
export interface OperationBase {
  bodyInfo: BodyInfo | undefined
  responseTypeName?: string
  responseStatus: ResponseStatus
}

function applyWireConstraints(param: HeaderParam, s: OpenAPIV3_1.SchemaObject): void {
  param.enum = stringEnum(s)
  param.numericEnum = numericEnum(s.enum, s)
  const type = parameterType(s.type, s.enum)
  if (type === 'integer' || type === 'number') param.numericSchema = s
  if (type === 'boolean') param.enum ??= ['true', 'false']
  if (!param.required) param.default = wireDefault(s)
  applyStringConstraints(param, s)
}

/** Headers and cookies share string wire constraints, but not name casing. */
export function getWireParams(
  operation: OperationObject,
  location: 'cookie' | 'header'
): HeaderParam[] {
  const result: HeaderParam[] = []
  for (const p of operation.parameters ?? []) {
    if (isRef(p) || p.in !== location) continue
    const param: HeaderParam = { rawName: p.name, required: p.required === true }
    const s = p.schema as OpenAPIV3_1.SchemaObject | undefined
    result.push(param)
    if (!s || isRef(s)) continue
    applyWireConstraints(param, s)
  }
  return result
}

function response200IsVoid(resp: ResponseObject | ReferenceObject): boolean {
  if (isRef(resp)) return false
  const r = resp as ResponseObject
  const content = r.content as Record<string, unknown> | undefined
  return content === undefined || Object.keys(content).length === 0
}

/**
 * Detect the success response content type from a ResponseObject.
 * Returns 'text/plain' or 'application/octet-stream' for non-JSON responses,
 * or 'application/json' as the default.
 */
function detectResponseContentType(
  resp: ResponseObject | ReferenceObject
): 'application/json' | 'text/plain' | 'application/octet-stream' {
  if (isRef(resp)) return 'application/json'
  const r = resp as ResponseObject
  const content = r.content as Record<string, unknown> | undefined
  if (content === undefined) return 'application/json'
  if ('text/plain' in content) return 'text/plain'
  if ('application/octet-stream' in content) return 'application/octet-stream'
  return 'application/json'
}

// fallow-ignore-next-line complexity
export function getResponseStatus(
  operation: OperationObject,
  httpMethod: SupportedMethod
): ResponseStatus {
  const responses = operation.responses as
    Record<string, ResponseObject | ReferenceObject> | undefined

  if (responses === undefined) {
    return httpMethod === 'delete'
      ? { status: 204, isVoid: true, responseContentType: 'application/json' }
      : { status: 200, isVoid: false, responseContentType: 'application/json' }
  }

  // Multi-status: more than one 2xx response with a body (excluding 204/void).
  // Must be checked before individual 200/201/204 branches so that e.g. 200+202
  // is not absorbed by the responses['200'] early return.
  // The handler selects the status at runtime via a { status, body } envelope.
  const contentfulTwoxxKeys = Object.keys(responses)
    .filter((k) => /^2\d\d$/.test(k) && k !== '204')
    .sort()
  if (contentfulTwoxxKeys.length > 1) {
    return {
      status: 200,
      isVoid: false,
      responseContentType: 'application/json',
      isMultiStatus: true,
    }
  }

  if (responses['201'] !== undefined) {
    return {
      status: 201,
      isVoid: false,
      responseContentType: detectResponseContentType(responses['201']),
    }
  }
  if (responses['204'] !== undefined) {
    return { status: 204, isVoid: true, responseContentType: 'application/json' }
  }

  if (responses['200'] !== undefined) {
    if (response200IsVoid(responses['200'])) {
      return { status: 204, isVoid: true, responseContentType: 'application/json' }
    }
    return {
      status: 200,
      isVoid: false,
      responseContentType: detectResponseContentType(responses['200']),
    }
  }

  // Single non-200/201/204 2xx declared: honor that exact status code.
  const twoxxKeys = Object.keys(responses).filter(
    (k) => /^2\d\d$/.test(k) && k !== '200' && k !== '201' && k !== '204'
  )
  if (twoxxKeys.length === 1) {
    const code = parseInt(twoxxKeys[0], 10)
    const resp = responses[twoxxKeys[0]]
    const isVoid = isRef(resp)
      ? false
      : (() => {
          const r = resp as ResponseObject
          const content = r.content as Record<string, unknown> | undefined
          return content === undefined || Object.keys(content).length === 0
        })()
    return { status: code, isVoid, responseContentType: detectResponseContentType(resp) }
  }

  // Default: delete -> 204, otherwise 200
  return httpMethod === 'delete'
    ? { status: 204, isVoid: true, responseContentType: 'application/json' }
    : { status: 200, isVoid: false, responseContentType: 'application/json' }
}

/** Collect sorted body type names from all operations.
 * Synthesized names (inline schema, no $ref) are excluded because they have no
 * corresponding entry in models.ts and must not appear in the model import.
 */
export function collectSortedBodyTypes(operations: OperationBase[]): string[] {
  const bodyTypes = new Set<string>()
  for (const op of operations) {
    if (op.bodyInfo?.typeName !== undefined && !op.bodyInfo.isSynthesized) {
      // Import the XWritable variant when the body has one, matching the body type/cast the
      // router emits; the base read type is only needed by responses (inferred, not imported here).
      bodyTypes.add(op.bodyInfo.writableTypeName ?? op.bodyInfo.typeName)
    }
  }
  return Array.from(bodyTypes).sort()
}

/** Fastify handles multipart and binary bodies at the route. Hono and
 * Express skip their schemas here. Multi-status responses have no single
 * response schema and streams are checked per item by the encoder. */
export function collectRouteSchemaNames(
  operations: OperationBase[],
  schemaNames: ReadonlySet<string> | undefined,
  bodies: 'all' | 'json'
) {
  const usedSchemaNames = new Set<string>()
  const usedResponseSchemaNames = new Set<string>()
  const used = { usedSchemaNames, usedResponseSchemaNames }
  if (!schemaNames) return used
  function include(target: Set<string>, type?: string) {
    if (type !== undefined && schemaNames?.has(type + 'Schema')) target.add(type + 'Schema')
  }
  for (const { bodyInfo, responseTypeName, responseStatus } of operations) {
    if (bodyInfo && (bodies === 'all' || isJsonBody(bodyInfo))) {
      include(usedSchemaNames, bodyInfo.typeName)
    }
    if (!responseStatus.isMultiStatus) include(usedResponseSchemaNames, responseTypeName)
  }
  return used
}

function isJsonBody(body: BodyInfo) {
  return (
    body.contentType !== 'multipart/form-data' && body.contentType !== 'application/octet-stream'
  )
}
