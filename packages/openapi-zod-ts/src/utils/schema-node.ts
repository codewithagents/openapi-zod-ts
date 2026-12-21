import { preservePointerEdges } from './ref-resolver.js'
import type { OpenAPIV3_1 } from 'openapi-types'

// openapi-types omits JSON Schema 2020-12 boolean schemas and prefixItems.
export type SchemaNode = OpenAPIV3_1.SchemaObject | OpenAPIV3_1.ReferenceObject | boolean

export function isRef(value: unknown): value is OpenAPIV3_1.ReferenceObject {
  return typeof value === 'object' && value !== null && '$ref' in value
}

function arrayKeywords(schema: OpenAPIV3_1.SchemaObject): {
  [booleanTuple]?: boolean
  items?: SchemaNode
  prefixItems?: SchemaNode[]
} {
  return schema as { items?: SchemaNode; prefixItems?: SchemaNode[] }
}

const booleanTuple = Symbol('booleanTuple')

function componentName(node: SchemaNode): string | undefined {
  return isRef(node) ? /^#\/components\/schemas\/([^/]+)$/.exec(node.$ref)?.[1] : undefined
}

// A false target rejects everything. A true target leaves its sibling constraints intact.
function applyTarget(node: SchemaNode, target: boolean): SchemaNode {
  if (!target || !isRef(node)) return target
  const { $ref: _ref, ...siblings } = node
  const annotations = new Set([
    'description',
    'title',
    'summary',
    'examples',
    'example',
    'deprecated',
    '$comment',
  ])
  return Object.keys(siblings).some((key) => !annotations.has(key) && !key.startsWith('x-'))
    ? siblings
    : true
}

/** Resolve aliases once, keeping recursive references to structured components named. */
export function resolveBooleanAliases(components: Record<string, SchemaNode>): void {
  const names = Object.keys(components)
  const aliases = Map.groupBy(names, (name) => componentName(components[name]!))
  const queue = names.filter((name) => typeof components[name] === 'boolean')
  for (const name of queue) {
    const target = components[name]
    if (typeof target !== 'boolean') continue
    for (const alias of aliases.get(name) ?? []) {
      components[alias] = applyTarget(components[alias]!, target)
      queue.push(alias)
    }
  }
}

export function resolveBooleanReference(
  node: SchemaNode,
  components: Record<string, SchemaNode>
): SchemaNode {
  const name = componentName(node)
  const target = name === undefined ? undefined : components[name]
  return typeof target === 'boolean' ? applyTarget(node, target) : node
}

// Preserve access annotations for the read/write split even if a property is impossible.
function rejectedProperty(node: OpenAPIV3_1.ReferenceObject): SchemaNode {
  const { readOnly, writeOnly } = node as OpenAPIV3_1.SchemaObject
  if (!readOnly && !writeOnly) return false
  return { readOnly, writeOnly, allOf: [false] } as unknown as OpenAPIV3_1.SchemaObject
}

function resolveProperties(
  schema: OpenAPIV3_1.SchemaObject,
  resolve: (node: SchemaNode) => SchemaNode
): void {
  const properties = schema.properties as Record<string, SchemaNode> | undefined
  if (properties) {
    for (const [key, node] of Object.entries(properties)) {
      const resolved = resolve(node)
      properties[key] = resolved === false && isRef(node) ? rejectedProperty(node) : resolved
    }
  }
}

/** Propagate boolean semantics through named references without expanding cycles. */
export function booleanComponents(components: Record<string, SchemaNode>): Set<string> {
  const dependents = new Map<string, Set<string>>()
  const names = new Set<string>()
  function scan(owner: string, node: SchemaNode): void {
    if (typeof node === 'boolean') {
      names.add(owner)
    } else if (isRef(node)) {
      const target = componentName(node)
      if (!target) return
      if (!dependents.has(target)) dependents.set(target, new Set())
      dependents.get(target)!.add(owner)
    } else {
      for (const child of childSchemas(node)) scan(owner, child)
    }
  }
  for (const [name, node] of Object.entries(components)) scan(name, node)
  for (const name of names) {
    for (const parent of dependents.get(name) ?? []) names.add(parent)
  }
  return names
}

function impossible(node: SchemaNode): boolean {
  if (typeof node === 'boolean') return !node
  return !isRef(node) && (node.allOf as SchemaNode[] | undefined)?.includes(false) === true
}

function replaceConstraints(schema: OpenAPIV3_1.SchemaObject, members: SchemaNode[]): void {
  // These are addressed by their original JSON pointers or read by the
  // read/write projection. They are not validation operands.
  for (const key of Object.keys(schema)) {
    if (!['$defs', 'definitions', 'readOnly', 'writeOnly'].includes(key))
      Reflect.deleteProperty(schema, key)
  }
  Object.assign(schema, { allOf: members })
}

// Work from the leaves up so a nested contradiction can rule out its parent.
export function simplifyComposition(schema: OpenAPIV3_1.SchemaObject): void {
  const all = schema.allOf as SchemaNode[] | undefined
  const any = schema.anyOf as SchemaNode[] | undefined
  if (!(all || any || schema.oneOf) || !containsBoolean(schema)) return
  preservePointerEdges(schema)
  if (all?.some(impossible) || (any?.length && any.every(impossible))) {
    return replaceConstraints(schema, [false])
  }
  if (all?.includes(true)) {
    arrayKeywords(schema)[booleanTuple] = true
    schema.allOf = all.filter((member) => member !== true) as typeof schema.allOf
    if (!schema.allOf?.length) delete schema.allOf
  }
  if (any) simplifyUnion(schema, any)
  intersectSiblings(schema)
}

function simplifyUnion(schema: OpenAPIV3_1.SchemaObject, members: SchemaNode[]): void {
  if (!members.includes(true) && !members.some(impossible)) return
  // Keep provenance: an enclosing oneOf must still check exclusive matching.
  arrayKeywords(schema)[booleanTuple] = true
  if (members.includes(true)) delete schema.anyOf
  else schema.anyOf = members.filter((member) => !impossible(member)) as typeof schema.anyOf
}

function intersectSiblings(schema: OpenAPIV3_1.SchemaObject): void {
  if (!(schema.allOf || schema.anyOf || schema.oneOf) || !hasSiblingValue(schema)) return
  const { allOf, anyOf, oneOf, ...value } = schema
  // A sibling type and its constraints must apply regardless of the order
  // in which each renderer handles primitive, tuple and composite keywords.
  arrayKeywords(value)[booleanTuple] = true
  const members: SchemaNode[] = [value, ...(allOf ?? [])]
  if (anyOf) members.push({ anyOf })
  if (oneOf) {
    // The boolean may live behind a named reference or in the outer array.
    // Splitting off oneOf must not turn exclusive matching into a union.
    const exclusive = { oneOf, [booleanTuple]: true }
    members.push(exclusive)
  }
  replaceConstraints(schema, members)
}

function hasSiblingValue(schema: OpenAPIV3_1.SchemaObject): boolean {
  return schema.type !== undefined || schema.enum !== undefined || 'const' in schema
}

/** Intersected tuples still need a writable value alias, not an object interface. */
export function isTupleIntersection(schema: OpenAPIV3_1.SchemaObject): boolean {
  return (
    schema.allOf?.some((member) => {
      if (typeof member === 'boolean' || isRef(member)) return false
      const type = member.type
      return (
        (type === 'array' || (Array.isArray(type) && type.includes('array'))) &&
        hasBooleanItems(member)
      )
    }) === true
  )
}

export function resolveBooleanChildren(
  schema: OpenAPIV3_1.SchemaObject,
  components: Record<string, SchemaNode>,
  names: Set<string>
): void {
  const keywords = arrayKeywords(schema)
  function resolve(node: SchemaNode): SchemaNode {
    const resolved = resolveBooleanReference(node, components)
    const name = componentName(node)
    if (resolved !== node || (name && names.has(name))) keywords[booleanTuple] = true
    return resolved
  }
  if (keywords.items !== undefined) keywords.items = resolve(keywords.items)
  if (keywords.prefixItems) keywords.prefixItems = keywords.prefixItems.map(resolve)
  if (typeof schema.additionalProperties === 'object') {
    const value = resolve(schema.additionalProperties)
    // Keep dictionary-only references as named value types when no sibling narrows them.
    if (typeof value !== 'boolean' || Object.keys(schema.properties ?? {}).length) {
      schema.additionalProperties = value
    }
  }
  resolveProperties(schema, resolve)
  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    const members = schema[key] as SchemaNode[] | undefined
    if (Array.isArray(members))
      members.forEach((member, index) => {
        members[index] = resolve(member)
      })
  }
}

export function containsBoolean(node: SchemaNode): boolean {
  if (typeof node === 'boolean') return true
  if (isRef(node)) return false
  return arrayKeywords(node)[booleanTuple] === true || childSchemas(node).some(containsBoolean)
}

export function hasBooleanItems(schema: OpenAPIV3_1.SchemaObject): boolean {
  const { items, prefixItems } = arrayKeywords(schema)
  return (
    arrayKeywords(schema)[booleanTuple] === true ||
    (items !== undefined && containsBoolean(items)) ||
    prefixItems?.some(containsBoolean) === true
  )
}

function validateBounds(schema: OpenAPIV3_1.SchemaObject): void {
  for (const key of ['minItems', 'maxItems'] as const) {
    const value = schema[key]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`Expected a non-negative integer for ${key}`)
    }
  }
}

/** A tuple constrains present elements; only minItems makes positions required. */
export function arrayShape(
  schema: OpenAPIV3_1.SchemaObject,
  writable = false
): {
  prefix: SchemaNode[] | undefined
  required: number
  items: SchemaNode | undefined
} {
  const { items, prefixItems = [] } = arrayKeywords(schema)
  if (hasBooleanItems(schema)) validateBounds(schema)
  if (prefixItems.length === 0 && !(items === false && (schema.minItems ?? 0) > 0))
    return { prefix: undefined, required: 0, items }
  if (!hasBooleanItems(schema)) {
    // Preserve the existing inline writable fallback for non-boolean arrays.
    return {
      prefix: writable ? undefined : prefixItems,
      required: prefixItems.length,
      items,
    }
  }
  return tupleShape(schema, prefixItems, items)
}

function tupleShape(
  schema: OpenAPIV3_1.SchemaObject,
  prefixItems: SchemaNode[],
  items?: SchemaNode
) {
  // No array can reach or pass an impossible position.
  const forbidden = prefixItems.indexOf(false)
  const maximum = Math.min(schema.maxItems ?? Infinity, forbidden < 0 ? Infinity : forbidden)
  const prefix = prefixItems.slice(0, maximum)
  const required = schema.minItems ?? 0
  if (items === false || maximum < required || maximum <= prefix.length) {
    return { prefix, required, items: undefined }
  }
  // An open tail can supply required elements beyond the prefix.
  return { prefix, required: Math.min(required, prefix.length), items: items ?? true }
}

/** Direct schema children, excluding boolean additionalProperties policy flags. */
export function childSchemas(node: Exclude<SchemaNode, boolean>): SchemaNode[] {
  const schema = node as OpenAPIV3_1.SchemaObject
  const { items, prefixItems } = arrayKeywords(schema)
  const children: SchemaNode[] = Object.values(schema.properties ?? {})
  for (const list of [schema.allOf, schema.anyOf, schema.oneOf, prefixItems]) {
    if (Array.isArray(list)) {
      for (const child of list) children.push(child)
    }
  }
  const { contentSchema } = schema as { contentSchema?: SchemaNode }
  if (contentSchema !== undefined) children.push(contentSchema)
  if (items !== undefined) children.push(items)
  if (typeof schema.additionalProperties === 'object') children.push(schema.additionalProperties)
  return children
}
