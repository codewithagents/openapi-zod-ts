import { assertBoundedDepth } from './schema-depth.js'
import {
  booleanComponents,
  childSchemas,
  isRef,
  resolveBooleanAliases,
  resolveBooleanChildren,
  resolveBooleanReference,
  simplifyComposition,
  type SchemaNode,
} from './schema-node.js'
import type { OpenAPIV3_1 } from 'openapi-types'

type SchemaObject = OpenAPIV3_1.SchemaObject
type AnySchema = SchemaNode
type Walk = {
  components?: Record<string, SchemaNode>
  visited: Set<AnySchema>
  visit: (schema: SchemaObject) => void
}

/** The set of `type` values the array-form null union renders correctly. */
const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean'])

/**
 * Wrap the current node in an `anyOf` union with `{ type: 'null' }`, preserving
 * the original schema as the first member. Used whenever the node has structure
 * (object/array/composition) that the primitive `type: [..., 'null']` array form
 * cannot represent: the array form's render path in types.ts / zod.ts only knows
 * how to map primitives, so an object would collapse to `unknown | null`.
 */
function wrapInNullableAnyOf(s: Record<string, unknown>): void {
  const innerCopy: Record<string, unknown> = {}
  for (const key of Object.keys(s)) {
    innerCopy[key] = s[key]
  }
  for (const key of Object.keys(s)) {
    delete s[key]
  }
  s['anyOf'] = [innerCopy, { type: 'null' }]
}

/**
 * Return true when the schema has at least one keyword that carries structure
 * (properties, items, additionalProperties, or composition arrays).
 * A schema with structure cannot be represented by the simple `type: [..., 'null']`
 * array form, so it must be wrapped in an anyOf union instead.
 */

function hasStructuralKeywords(s: Record<string, any>): boolean {
  return (
    s['properties'] !== undefined ||
    s['items'] !== undefined ||
    (s['additionalProperties'] !== undefined && typeof s['additionalProperties'] === 'object') ||
    Array.isArray(s['allOf']) ||
    Array.isArray(s['anyOf']) ||
    Array.isArray(s['oneOf'])
  )
}

/** Handle `enum + nullable`: add null to enum values and drop the explicit type. */

function applyNullableEnum(s: Record<string, any>): void {
  if (!(s['enum'] as unknown[]).includes(null)) {
    s['enum'] = [...(s['enum'] as unknown[]), null]
  }
  // Remove type so the generators use the literal-union path, which renders
  // every value including null correctly. Keeping type: 'string' would make
  // Zod use z.enum([...]) and cast null as the string "null".
  delete s['type']
}

/** Handle `type[] + nullable`: append 'null' to the existing array if absent. */

function applyNullableTypeArray(s: Record<string, any>): void {
  if (!(s['type'] as string[]).includes('null')) {
    s['type'] = [...(s['type'] as string[]), 'null']
  }
}

/** Handle `primitive type + nullable`: convert to `[type, 'null']` array form. */

function applyNullablePrimitiveType(s: Record<string, any>): void {
  s['type'] = [s['type'] as string, 'null']
}

/**
 * Normalize a single schema node in-place.
 *
 * Rules:
 * - `nullable: true` or `x-nullable: true` triggers conversion.
 * - Primitive `{ type: 'string', nullable: true }` becomes `{ type: ['string', 'null'] }`
 *   (the clean array form the generators render as `string | null` / `.nullable()`).
 * - `{ type: ['string','number'], nullable: true }` appends `'null'` if absent.
 * - `{ enum: [...], nullable: true }` adds `null` to the enum values if absent and
 *   drops the explicit type so the generators use the literal-union path (which
 *   renders `| null` in TS and `z.literal(null)` in Zod, the correct runtime shape).
 * - Anything with STRUCTURE (object/array type, properties, items,
 *   additionalProperties, allOf/anyOf/oneOf, or no type at all) is wrapped in
 *   `anyOf: [<original>, { type: 'null' }]`. The array form cannot carry that
 *   structure (it would collapse an object to `unknown | null`), but the anyOf
 *   path renders each member recursively, so `{ ... } | null` is preserved.
 * - The `nullable` and `x-nullable` keys are removed after conversion so they do
 *   not leak into generated output.
 */
function normalizeNode(schema: SchemaObject): void {
  // Use a loose cast for reading/writing the 3.0-only keys that openapi-types
  // does not model in its 3.1 type definitions.

  const s = schema as Record<string, any>

  const isNullable = s['nullable'] === true || s['x-nullable'] === true
  if (!isNullable) return

  // Remove the 3.0 markers before any rewriting.
  delete s['nullable']
  delete s['x-nullable']

  if (Array.isArray(s['enum'])) {
    applyNullableEnum(s)
    return
  }

  if (Array.isArray(s['type'])) {
    applyNullableTypeArray(s)
    return
  }

  if (
    typeof s['type'] === 'string' &&
    PRIMITIVE_TYPES.has(s['type'] as string) &&
    !hasStructuralKeywords(s)
  ) {
    applyNullablePrimitiveType(s)
    return
  }

  // Everything else (object/array type, structured schema, or a bare schema with
  // no type) is wrapped in an anyOf union so its structure is preserved.
  wrapInNullableAnyOf(s)
}

/**
 * Walk a schema tree recursively, visiting each inline node in-place.
 *
 * A visited Set guards against infinite loops from shared object references
 * (possible in bundled specs where multiple fields share the same schema object).
 */
function walkSchema(schema: AnySchema, walk: Walk): void {
  const { visited, visit } = walk
  if (visited.has(schema)) return
  visited.add(schema)

  if (typeof schema === 'boolean' || isRef(schema)) return
  visit(schema)
  for (const child of childSchemas(schema)) walkSchema(child, walk)
  if (walk.components) simplifyComposition(schema)
}

/** Walk all schemas declared in `components.schemas`. */
function walkComponentSchemas(spec: OpenAPIV3_1.Document, walk: Walk): void {
  const schemas = spec.components?.schemas
  if (schemas === undefined) return
  for (const schema of Object.values(schemas)) {
    walkSchema(schema as AnySchema, walk)
  }
}

function walkInline(holder: { schema?: SchemaNode }, walk: Walk): void {
  if (holder.schema === undefined) return
  assertBoundedDepth(holder.schema)
  if (walk.components && isRef(holder.schema) && Object.keys(holder.schema).length > 1) {
    holder.schema = resolveBooleanReference(holder.schema, walk.components)
  }
  walkSchema(holder.schema, walk)
}

/** Walk the inline parameter schema for a single parameter or reference. */
function walkParameterSchema(
  param: OpenAPIV3_1.ParameterObject | OpenAPIV3_1.ReferenceObject,
  walk: Walk
): void {
  // An empty YAML list item parses as null. Keep walking the other parameters.
  if (param && typeof param === 'object' && 'schema' in param) {
    walkInline(param, walk)
  }
}

type MediaType = OpenAPIV3_1.MediaTypeObject & {
  itemSchema?: SchemaNode
  'x-itemSchema'?: SchemaNode
}

function walkMediaType(media: MediaType, walk: Walk): void {
  walkInline(media, walk)
  for (const key of ['itemSchema', 'x-itemSchema'] as const) {
    if (media[key] === undefined) continue
    const holder = { schema: media[key] }
    walkInline(holder, walk)
    media[key] = holder.schema
  }
}

/** Walk all media-type schemas inside a request body object. */
function walkRequestBody(
  requestBody: OpenAPIV3_1.RequestBodyObject | OpenAPIV3_1.ReferenceObject,
  walk: Walk
): void {
  if (isRef(requestBody as AnySchema)) return
  const body = requestBody as OpenAPIV3_1.RequestBodyObject
  if (body.content === undefined) return
  for (const mediaType of Object.values(body.content)) {
    walkMediaType(mediaType, walk)
  }
}

/** Walk all media-type schemas inside every response. */
function walkResponses(responses: OpenAPIV3_1.ResponsesObject, walk: Walk): void {
  for (const response of Object.values(responses)) {
    if (isRef(response as AnySchema)) continue
    const r = response as OpenAPIV3_1.ResponseObject
    if (r.content === undefined) continue
    for (const mediaType of Object.values(r.content)) {
      walkMediaType(mediaType, walk)
    }
  }
}

/** Walk all schemas referenced by a single operation. */
function walkOperation(operation: OpenAPIV3_1.OperationObject, walk: Walk): void {
  if (operation.parameters !== undefined) {
    for (const param of operation.parameters) {
      walkParameterSchema(param, walk)
    }
  }

  if (operation.requestBody !== undefined) {
    walkRequestBody(
      operation.requestBody as OpenAPIV3_1.RequestBodyObject | OpenAPIV3_1.ReferenceObject,
      walk
    )
  }

  if (operation.responses !== undefined) {
    walkResponses(operation.responses, walk)
  }
}

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const

/** Walk all operations in every path item of the spec. */
function walkPathSchemas(spec: OpenAPIV3_1.Document, walk: Walk): void {
  const paths = spec.paths
  if (paths === undefined) return

  for (const pathItem of Object.values(paths)) {
    if (pathItem == null || typeof pathItem !== 'object') continue

    const pi = pathItem as Record<string, any>
    for (const method of HTTP_METHODS) {
      const op = pi[method]
      if (op == null || typeof op !== 'object') continue
      walkOperation(op as OpenAPIV3_1.OperationObject, walk)
    }
  }
}

/**
 * Normalise all `nullable: true` / `x-nullable: true` usages in the spec into
 * the OpenAPI 3.1 null-union form so the types and zod plugins pick them up
 * through their existing `'null'`-in-type-union logic.
 *
 * Operates in-place on the document passed from `parseSpec()`. Call this once
 * immediately after bundling, before any plugin runs.
 */
export function normalizeNullable(spec: OpenAPIV3_1.Document): void {
  walkDocument(spec, normalizeNode)
}

function walkDocument(
  spec: OpenAPIV3_1.Document,
  visit: Walk['visit'],
  components?: Walk['components']
): void {
  const walk: Walk = { visited: new Set(), visit, components }
  walkComponentSchemas(spec, walk)
  const componentsWithMedia = spec.components as
    { mediaTypes?: Record<string, MediaType> } | undefined
  for (const media of Object.values(componentsWithMedia?.mediaTypes ?? {}))
    walkMediaType(media, walk)
  if (spec.components?.responses) walkResponses(spec.components.responses, walk)
  walkPathSchemas(spec, walk)
}

/** Resolve boolean component references within schema keywords.
 * Do not change the caller's document or inline ordinary named models. */
export function withBooleanReferences(spec: OpenAPIV3_1.Document): OpenAPIV3_1.Document {
  const schemas = spec.components?.schemas ?? {}
  for (const schema of Object.values(schemas)) assertBoundedDepth(schema)
  const names = booleanComponents(schemas)
  if (!names.size) {
    let inline = false
    walkPathSchemas(spec, {
      visited: new Set(),
      visit(schema) {
        inline ||= childSchemas(schema).some((child) => typeof child === 'boolean')
      },
    })
    if (!inline) return spec
  }
  const copy = structuredClone(spec)
  const components = copy.components?.schemas ?? {}
  resolveBooleanAliases(components)
  walkDocument(copy, (schema) => resolveBooleanChildren(schema, components, names), components)
  return copy
}
