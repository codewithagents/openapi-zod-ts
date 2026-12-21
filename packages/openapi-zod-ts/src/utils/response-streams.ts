import type { OpenAPIV3_1 } from 'openapi-types'
import { deriveOperationName, refToTypeName, toTypeName } from './naming.js'
import { isDeepRef, resolveJsonPointer } from './ref-resolver.js'
import { isRef, type SchemaNode } from './schema-node.js'
import { assertBoundedDepth } from './schema-depth.js'

type Document = OpenAPIV3_1.Document
type Operation = OpenAPIV3_1.OperationObject
type Media = OpenAPIV3_1.MediaTypeObject & {
  itemSchema?: SchemaNode
  'x-itemSchema'?: SchemaNode
}

/** The item is one JSON value or a complete, parsed SSE envelope.
 * dataType only describes JSON encoded inside an SSE data string. */
export interface ResponseStream {
  kind: 'event-stream' | 'jsonl'
  mediaType: string
  status: number
  itemType?: string
  dataType?: string
}

const methods = ['get', 'post', 'put', 'patch', 'delete'] as const
const sequential = new Set([
  'text/event-stream',
  'application/jsonl',
  'application/x-ndjson',
  'application/ndjson',
])

function mediaName(value: string): string {
  return value.split(';', 1)[0]!.trim().toLowerCase()
}

function resolve<T>(spec: Document, value: T | OpenAPIV3_1.ReferenceObject): T | undefined {
  const seen = new Set<string>()
  while (isRef(value)) {
    if (seen.has(value.$ref)) return undefined
    seen.add(value.$ref)
    const target = resolveJsonPointer(spec, value.$ref)
    if (target === undefined) return undefined
    value = target as T
  }
  return value
}

function hasSuccessBody(code: string): boolean {
  return /^2\d\d$/.test(code) && code !== '204' && code !== '205'
}

// Keep finite alternatives (especially application/json + text/event-stream)
// on the existing request/response path. Never infer an item from a whole-body schema.
function firstBody(spec: Document, op: Operation) {
  const responses = op.responses ?? {}
  const statuses = Object.keys(responses).filter(hasSuccessBody).sort()
  for (const code of statuses) {
    const response = resolve<OpenAPIV3_1.ResponseObject>(spec, responses[code]!)
    const entries = Object.entries(response?.content ?? {})
    if (!entries.length) continue
    if (!entries.every(([key]) => sequential.has(mediaName(key)))) return
    const [key, entry] = entries[0]!
    const media = resolve<Media>(spec, entry)
    if (!media) throw new Error(`Cannot resolve streaming media type for ${op.operationId ?? key}`)
    return { status: Number(code), mediaType: mediaName(key), media }
  }
}

function isJson(value = '') {
  const mt = mediaName(value)
  return mt === 'application/json' || mt.endsWith('+json')
}

function jsonDataSchema(spec: Document, item: SchemaNode | undefined): SchemaNode | undefined {
  if (item === undefined || typeof item === 'boolean') return
  const envelope = resolve<OpenAPIV3_1.SchemaObject>(spec, item)
  const data = envelope?.properties?.data
  if (!data) return
  const schema = resolve<OpenAPIV3_1.SchemaObject>(spec, data) as
    { contentMediaType?: string; contentSchema?: SchemaNode } | undefined
  if (isJson(schema?.contentMediaType)) return schema?.contentSchema
}

function nameSchema(
  node: SchemaNode | undefined,
  base: string,
  taken: Set<string>,
  inline: Record<string, SchemaNode>
): string | undefined {
  if (node === undefined) return
  assertBoundedDepth(node)
  if (isRef(node) && !isDeepRef(node.$ref) && Object.keys(node).length === 1) {
    return refToTypeName(node.$ref)
  }
  // These keys go through toTypeName again in the model and Zod generators.
  let name = base
  for (let i = 2; taken.has(name); i++) name = base + i
  taken.add(name)
  inline[name] = node
  return name
}

function* streamBodies(spec: Document) {
  for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
    for (const method of methods) {
      const op = pathItem?.[method]
      if (!op) continue
      const body = firstBody(spec, op)
      if (body) yield { ...body, op, method, path }
    }
  }
}

/** One selection and naming policy for clients, routers, services and hooks. */
export function collectResponseStreams(spec: Document, includeLegacy = false) {
  const streams = new Map<string, ResponseStream>()
  const inline: Record<string, SchemaNode> = {}
  let taken: Set<string> | undefined
  const requireSchema = !includeLegacy && !spec.openapi?.startsWith('3.2.')
  for (const { op, method, path, status, mediaType, media } of streamBodies(spec)) {
    const item = media.itemSchema ?? media['x-itemSchema']
    // Only the client adds readers to unannotated legacy responses. Keep
    // existing service signatures and hooks until a spec opts into streaming.
    if (requireSchema && item === undefined) continue
    taken ??= new Set(Object.keys(spec.components?.schemas ?? {}).map(toTypeName))
    const sse = mediaType === 'text/event-stream'
    const data = sse ? jsonDataSchema(spec, item) : undefined
    const name = toTypeName(op.operationId ?? deriveOperationName(method, path))
    streams.set(method + ' ' + path, {
      kind: sse ? 'event-stream' : 'jsonl',
      mediaType,
      status,
      itemType: nameSchema(item, name + 'Item', taken, inline),
      dataType: nameSchema(data, name + 'Data', taken, inline),
    })
  }
  return {
    get: (path: string, method: string) => streams.get(method + ' ' + path),
    inline,
  }
}

/** Reuse the normal type and validation emitters for inline item/content schemas. */
export function withStreamSchemas(spec: Document): Document {
  const { inline } = collectResponseStreams(spec)
  if (!Object.keys(inline).length) return spec
  const schemas = {
    ...spec.components?.schemas,
    ...inline,
  } as OpenAPIV3_1.ComponentsObject['schemas']
  return { ...spec, components: { ...spec.components, schemas } }
}
