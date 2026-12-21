import { withStreamSchemas } from '../utils/response-streams.js'
import { withBooleanReferences } from '../utils/normalize-nullable.js'
import {
  arrayShape,
  hasBooleanItems,
  childSchemas,
  containsBoolean,
  isRef,
  type SchemaNode,
} from '../utils/schema-node.js'
import type { OpenAPIV3_1 } from 'openapi-types'
import { toPropertyKey, toTypeName, uniquifyName } from '../utils/naming.js'
import { findRecursiveSchemaNames } from '../utils/recursive-schemas.js'
import type { GeneratedFile } from './types.js'

type OperationObject = OpenAPIV3_1.OperationObject
type SchemaObject = OpenAPIV3_1.SchemaObject
type ReferenceObject = OpenAPIV3_1.ReferenceObject

function refToSchemaName(ref: string): string {
  // '#/components/schemas/Foo' -> 'FooSchema' (sanitized to a valid TS identifier)
  const parts = ref.split('/')
  return `${toTypeName(parts[parts.length - 1]!)}Schema`
}

function refToTypeName(ref: string): string {
  // '#/components/schemas/Foo' -> 'Foo' (sanitized to a valid TS identifier)
  const parts = ref.split('/')
  return toTypeName(parts[parts.length - 1]!)
}

// Construct one quoted token from UTF-16 code units. Only printable ASCII
// other than the delimiter and escape can enter source verbatim. Escaping
// individual units preserves lone surrogates as well as astral characters.
function stringToken(value: string): string {
  const units = ['"']
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    units.push(
      code >= 32 && code <= 126 && code !== 34 && code !== 92
        ? String.fromCharCode(code)
        : '\\u' + code.toString(16).padStart(4, '0')
    )
  }
  units.push('"')
  return units.join('')
}

function serializeLiteral(value: unknown): string {
  if (typeof value === 'string') return stringToken(value)
  if (value === null || typeof value === 'number' || typeof value === 'boolean')
    return String(value)
  // Composite defaults are JSON data, not JS object initializers (notably __proto__).
  return 'JSON.parse(' + stringToken(JSON.stringify(value)) + ')'
}

/**
 * Return the Zod v4 base expression for a primitive type.
 * For integer with format int64, returns z.number() instead of z.bigint() because
 * JSON.stringify throws on bigint values and JSON.parse never produces bigint. Precision
 * is limited to 2^53-1 (JS Number.MAX_SAFE_INTEGER) for int64 fields.
 */
function primitiveToZod(type: string, format?: string): string {
  switch (type) {
    case 'string':
      return 'z.string()'
    case 'number':
      return 'z.number()'
    case 'integer':
      return format === 'int64' ? 'z.number()' : 'z.number()'
    case 'boolean':
      return 'z.boolean()'
    case 'null':
      return 'z.null()'
    default:
      return 'z.unknown()'
  }
}

/**
 * Return the Zod v4 base for a string schema, using top-level format validators
 * (z.email(), z.url(), z.uuid(), z.iso.datetime(), z.iso.date()) where applicable.
 * These are the Zod v4 equivalents of the deprecated chained .email()/.url()/.uuid() methods.
 * byte/binary formats stay as z.string() (no runtime validation, correct base type).
 */
function stringBase(format: string | undefined): string {
  switch (format) {
    case 'email':
      return 'z.email()'
    case 'url':
      return 'z.url()'
    case 'uuid':
      return 'z.uuid()'
    case 'date-time':
      return 'z.iso.datetime()'
    case 'date':
      return 'z.iso.date()'
    default:
      return 'z.string()'
  }
}

/**
 * Chain OpenAPI string constraints (minLength, maxLength, pattern) onto a base Zod string
 * expression. Format-based validators are handled in stringBase() instead.
 */
function applyStringConstraints(base: string, schema: SchemaObject): string {
  let s = base
  if (typeof schema.minLength === 'number') s += `.min(${schema.minLength})`
  if (typeof schema.maxLength === 'number') s += `.max(${schema.maxLength})`
  if (typeof schema.pattern === 'string') s += `.regex(new RegExp(${stringToken(schema.pattern)}))`
  return s
}

/** Return full Zod expression for a string schema (base + constraints). */
function stringSchemaExpr(schema: SchemaObject): string {
  const format = schema.format as string | undefined
  const base = stringBase(format)
  return applyStringConstraints(base, schema)
}

/** OpenAPI 3.0 flags modify a bound; 3.1 numeric exclusives are independent constraints. */
function zodNumberBounds({
  minimum,
  maximum,
  exclusiveMinimum,
  exclusiveMaximum,
}: Pick<SchemaObject, 'minimum' | 'maximum' | 'exclusiveMinimum' | 'exclusiveMaximum'>): string {
  let s = ''
  if (typeof minimum === 'number')
    s += exclusiveMinimum === true ? `.gt(${minimum})` : `.min(${minimum})`
  if (typeof maximum === 'number')
    s += exclusiveMaximum === true ? `.lt(${maximum})` : `.max(${maximum})`
  if (typeof exclusiveMinimum === 'number') s += `.gt(${exclusiveMinimum})`
  if (typeof exclusiveMaximum === 'number') s += `.lt(${exclusiveMaximum})`
  return s
}

function applyNumberConstraints(base: string, schema: SchemaObject): string {
  let s = base + zodNumberBounds(schema)
  if (typeof schema.multipleOf === 'number') s += `.multipleOf(${schema.multipleOf})`
  return s
}

// Numeric keywords constrain numbers only; preserve nullable and union targets.
function refineNumbers(expr: string, schema: SchemaObject): string {
  const bounds = zodNumberBounds(schema)
  return bounds
    ? `${expr}.refine(value => typeof value !== 'number' || z.number()${bounds}.safeParse(value).success)`
    : expr
}

type RenderSchema = (schema: SchemaNode, optional?: boolean) => string

interface DefaultScope {
  members: Set<string>
}

/** Keep version handling local to one generation, including nested references. */
function createSchemaRenderer(
  spec: OpenAPIV3_1.Document,
  recursiveDefaults?: Set<string>,
  scope?: DefaultScope
): RenderSchema {
  const [major, minor] = spec.openapi.split('.').map(Number)
  const siblings = (major ?? 0) > 3 || (major === 3 && (minor ?? 0) >= 1)
  const renderBase = (schema: SchemaNode): string => {
    if (typeof schema === 'boolean') return schema ? 'z.unknown()' : 'z.never()'
    if (!isRef(schema)) return schemaToZod(schema, render)
    const name = refToSchemaName(schema.$ref)
    // Recursive edges validate supplied children without reapplying the root default.
    const ref = scope?.members.has(refToTypeName(schema.$ref))
      ? '$scope.' + name
      : recursiveDefaults?.has(name)
        ? `$inner${name}`
        : name
    return siblings ? refineNumbers(ref, schema as SchemaObject) : ref
  }
  const render: RenderSchema = (schema, optional = false) => {
    if (scope && hasContainerDefault(schema)) {
      const { default: value, ...inner } = schema
      return [
        '$withDefault($scope',
        referencesGroup(inner, scope),
        serializeLiteral(value),
        optional,
        '($scope) => ' + renderBase(inner) + ')',
      ].join(', ')
    }
    const expr = renderBase(schema)
    return optional ? expr + '.optional()' : expr
  }
  return render
}

/**
 * Handle the `const` keyword: single fixed value -> z.literal(value).
 * Returns null when no `const` is present (caller continues dispatch).
 * Must be checked before type/enum handling (const overrides type in JSON Schema).
 */
function constToZod(schema: SchemaObject): string | null {
  const constVal = (schema as SchemaObject & { const?: unknown }).const
  if (constVal === undefined) return null
  return `z.literal(${serializeLiteral(constVal)})`
}

/**
 * Handle OpenAPI 3.1 array-of-types: type: ['string', 'null'].
 * Single non-null type becomes base.nullable() when null is in the array.
 * Multiple types produce z.union([...]).
 */
function arrayTypeToZod(schema: SchemaObject, render: RenderSchema): string {
  const types = schema.type as string[]
  const isNullable = types.includes('null')
  const nonNull = types.filter((t) => t !== 'null')
  if (nonNull.length === 1) {
    let base: string
    if (nonNull[0] === 'string') {
      base = stringSchemaExpr(schema)
    } else if (nonNull[0] === 'integer') {
      base = primitiveToZod('integer', schema.format as string | undefined)
      base = applyNumberConstraints(base, schema)
    } else if (nonNull[0] === 'number') {
      base = primitiveToZod('number')
      base = applyNumberConstraints(base, schema)
    } else if (nonNull[0] === 'array') {
      base = arraySchemaToZodBase(schema, render)
    } else if (nonNull[0] === 'object') {
      base = objectSchemaToZodBase(schema, render)
    } else {
      base = primitiveToZod(nonNull[0]!)
    }
    const expr = isNullable ? `${base}.nullable()` : base
    return applyDefault(expr, schema)
  }
  const parts = types.map((t) => {
    if (t === 'null') return 'z.null()'
    if (t === 'array') return arraySchemaToZodBase(schema, render)
    if (t === 'object') return objectSchemaToZodBase(schema, render)
    if (t === 'number' || t === 'integer') return applyNumberConstraints(primitiveToZod(t), schema)
    return primitiveToZod(t)
  })
  return applyDefault(`z.union([${parts.join(', ')}])`, schema)
}

/**
 * Handle `enum` schemas.
 * String enums use z.enum([...]).
 * Mixed/number/integer enums use z.union([z.literal(...), ...]).
 * Use string tokens to produce double-quoted strings, safe for values with apostrophes ("won't fix").
 * Cast null values to string "null" - some specs mix null with string enums (technically invalid OpenAPI
 * but common in practice, e.g. GitHub's dismissed_reason: [null, "false positive", "won't fix"]).
 * Non-primitive values (objects, arrays) are widened to z.unknown() - no valid Zod literal exists.
 */
function enumToZod(schema: SchemaObject): string {
  if (schema.type === 'string') {
    const vals = (schema.enum as unknown[])
      .filter((v) => typeof v === 'string' || v === null)
      .map((v) => stringToken(v ?? 'null'))
      .join(', ')
    if (!vals) return 'z.never()'
    return applyDefault(`z.enum([${vals}])`, schema)
  }
  const literals = (schema.enum as unknown[])
    .map((v) => {
      if (typeof v === 'string') return `z.literal(${stringToken(v)})`
      if (v === null) return `z.literal(null)`
      if (typeof v === 'number' || typeof v === 'boolean') return `z.literal(${String(v)})`
      return 'z.unknown()' // object or array enum value - no valid Zod literal representation
    })
    .join(', ')
  return applyDefault(`z.union([${literals}])`, schema)
}

/**
 * Handle allOf/anyOf/oneOf composite schemas.
 * allOf chains members with .and(), merging any sibling properties as an extra intersection member.
 * Boolean-bearing oneOf alternatives require exclusive matching, including through references.
 */
function compositeToZod(schema: SchemaObject, render: RenderSchema): string {
  if (schema.allOf !== undefined && schema.allOf.length > 0) {
    const parts = (schema.allOf as (SchemaObject | ReferenceObject)[]).map((part) => render(part))
    // Sibling properties outside the allOf array must be merged in as an extra intersection member
    const siblingProps = schema.properties as
      Record<string, SchemaObject | ReferenceObject> | undefined
    if (siblingProps !== undefined && Object.keys(siblingProps).length > 0) {
      parts.push(inlineObjectZod(schema, render))
    }
    if (parts.length === 1) return parts[0]!
    return parts.slice(1).reduce((acc, part) => `${acc}.and(${part})`, parts[0]!)
  }
  if (schema.anyOf !== undefined && schema.anyOf.length > 0) {
    const parts = (schema.anyOf as (SchemaObject | ReferenceObject)[]).map((part) => render(part))
    return `z.union([${parts.join(', ')}])`
  }
  const variants = schema.oneOf as SchemaNode[]
  const combinator = containsBoolean(schema) ? 'xor' : 'union'
  return `z.${combinator}([${variants.map((part) => render(part)).join(', ')}])`
}

function tupleToZod(
  schema: SchemaObject,
  prefix: SchemaNode[],
  required: number,
  render: RenderSchema,
  items?: SchemaNode
): string {
  if (required > prefix.length) return 'z.never()'
  const tupleElements = prefix.map((item, index) => render(item, index >= required))
  let base = `z.tuple([${tupleElements.join(', ')}])`
  // items after prefixItems is the rest type in JSON Schema 2020-12
  if (items !== undefined) {
    base += `.rest(${render(items)})`
    if (
      hasBooleanItems(schema) &&
      schema.minItems !== undefined &&
      schema.minItems > prefix.length
    ) {
      base += `.refine((a) => a.length >= ${schema.minItems})`
    }
    if (hasBooleanItems(schema) && schema.maxItems !== undefined) {
      base += `.refine((a) => a.length <= ${schema.maxItems})`
    }
  }
  return base
}

/**
 * Build the raw Zod array/tuple expression for a schema without applying `.default()`.
 * Called by both arraySchemaToZod (which applies default) and arrayTypeToZod (which
 * applies nullable + default itself, so default must not be applied here).
 */
function arraySchemaToZodBase(schema: SchemaObject, render: RenderSchema): string {
  const { items, prefix, required } = arrayShape(schema)
  if (prefix !== undefined) return tupleToZod(schema, prefix, required, render, items)

  let base: string
  if (items !== undefined) {
    base = `z.array(${render(items)})`
  } else {
    base = 'z.array(z.unknown())'
  }
  if (typeof schema.minItems === 'number') base += `.min(${schema.minItems})`
  if (typeof schema.maxItems === 'number') base += `.max(${schema.maxItems})`
  // uniqueItems: refine to enforce distinct values at runtime
  if ((schema as SchemaObject & { uniqueItems?: boolean }).uniqueItems === true) {
    base += `.refine((a) => new Set(a).size === a.length, { message: 'Items must be unique' })`
  }
  return base
}

/**
 * Handle `type: 'array'` schemas.
 * Supports prefixItems (OpenAPI 3.1 / JSON Schema 2020-12 tuples), plain arrays,
 * and array constraints (minItems, maxItems, uniqueItems).
 */
function arraySchemaToZod(schema: SchemaObject, render: RenderSchema): string {
  return applyDefault(arraySchemaToZodBase(schema, render), schema)
}

/**
 * Build the raw Zod object/record expression for a schema without applying `.default()`.
 * Called by both objectSchemaToZod (which applies default) and arrayTypeToZod (which
 * applies nullable + default itself, so default must not be applied here).
 */
function objectSchemaToZodBase(schema: SchemaObject, render: RenderSchema): string {
  // additionalProperties only (no explicit properties) -> z.record()
  if (
    schema.additionalProperties !== undefined &&
    schema.additionalProperties !== false &&
    schema.additionalProperties !== true &&
    (schema.properties === undefined || Object.keys(schema.properties).length === 0)
  ) {
    const valZod = render(schema.additionalProperties as SchemaObject | ReferenceObject)
    return `z.record(z.string(), ${valZod})`
  }

  if (schema.properties !== undefined && Object.keys(schema.properties).length > 0) {
    return inlineObjectZod(schema, render)
  }

  return 'z.record(z.string(), z.unknown())'
}

/**
 * Handle `type: 'object'` schemas.
 * Delegates to z.record() for additionalProperties-only objects,
 * inlineObjectZod() for objects with explicit properties,
 * and z.record(z.string(), z.unknown()) as the open-object fallback.
 */
function objectSchemaToZod(schema: SchemaObject, render: RenderSchema): string {
  return applyDefault(objectSchemaToZodBase(schema, render), schema)
}

/**
 * Handle scalar primitive types: string, integer, number, boolean, null.
 * Applies format-based specialisation (stringSchemaExpr, numeric constraints) and
 * string/numeric constraints before returning the Zod expression.
 */
function primitiveTypeToZod(schema: SchemaObject): string {
  const type = schema.type as string
  let base: string
  if (type === 'string') {
    base = stringSchemaExpr(schema)
  } else if (type === 'integer') {
    base = primitiveToZod('integer', schema.format as string | undefined)
    base = applyNumberConstraints(base, schema)
  } else if (type === 'number') {
    base = primitiveToZod('number')
    base = applyNumberConstraints(base, schema)
  } else {
    base = primitiveToZod(type)
  }
  return applyDefault(base, schema)
}

// fallow-ignore-next-line complexity
function schemaToZod(schema: SchemaObject, render: RenderSchema): string {
  // const keyword must be checked before type/enum handling (const overrides type in JSON Schema)
  const constExpr = constToZod(schema)
  if (constExpr !== null) return refineNumbers(constExpr, schema)

  // OpenAPI 3.1 array-of-types: type: ['string', 'null']
  if (Array.isArray(schema.type)) return arrayTypeToZod(schema, render)

  // enum handling (string enum first, then mixed)
  if (schema.enum !== undefined && schema.enum.length > 0)
    return refineNumbers(enumToZod(schema), schema)

  // composite: allOf / anyOf / oneOf
  if (
    (schema.allOf !== undefined && schema.allOf.length > 0) ||
    (schema.anyOf !== undefined && schema.anyOf.length > 0) ||
    (schema.oneOf !== undefined && schema.oneOf.length > 0)
  ) {
    return refineNumbers(compositeToZod(schema, render), schema)
  }

  const type = schema.type as string | undefined
  if (type === 'array') return arraySchemaToZod(schema, render)
  if (type === 'object') return objectSchemaToZod(schema, render)
  if (type !== undefined) return primitiveTypeToZod(schema)

  return refineNumbers('z.unknown()', schema)
}

/** Parse containers too: nested constraints may live behind a component reference. */
function applyDefault(expr: string, schema: SchemaObject): string {
  if (schema.default === undefined) return expr
  const method = hasContainerDefault(schema) || zodNumberBounds(schema) ? 'prefault' : 'default'
  return `${expr}.${method}(${serializeLiteral(schema.default)})`
}

function inlineObjectZod(schema: SchemaObject, render: RenderSchema): string {
  const required = new Set<string>(schema.required ?? [])
  const props = schema.properties as Record<string, SchemaObject | ReferenceObject>
  const lines = Object.entries(props).map(([key, propSchema]) => {
    const propKey = toPropertyKey(key)
    const zodStr = render(propSchema, !required.has(key))
    return `  ${propKey}: ${zodStr}`
  })
  // additionalProperties: false means no extra keys are allowed -> use .strict()
  // otherwise use .passthrough() to keep unknown server fields (forward-compatible)
  const tail = schema.additionalProperties === false ? '.strict()' : '.passthrough()'
  return `z.object({\n${lines.join(',\n')}\n})${tail}`
}

/** Collect all #/components/schemas/ ref names reachable from a schema tree. */
function collectRefsInto(schema: SchemaNode, out: Set<string>): void {
  if (typeof schema === 'boolean') return
  if (isRef(schema)) {
    if (schema.$ref.startsWith('#/components/schemas/')) {
      out.add(refToTypeName(schema.$ref))
    }
    return
  }

  for (const child of childSchemas(schema)) collectRefsInto(child, out)
}

/**
 * Topologically sort schemas so dependencies (referenced schemas) are emitted
 * before the schemas that reference them.
 *
 * Retain the dependency graph for determining which references can reapply a default.
 */
function topoSortSchemas(schemas: Record<string, SchemaObject | ReferenceObject>): {
  sorted: string[]
  deps: Map<string, Set<string>>
} {
  const names = Object.keys(schemas)
  const knownNames = new Set(names)

  // deps[A] = set of schema names A depends on (excluding A itself)
  const deps = new Map<string, Set<string>>()
  for (const [name, schema] of Object.entries(schemas)) {
    const refs = new Set<string>()
    collectRefsInto(schema, refs)
    refs.delete(name) // self-references handled separately via z.lazy()
    deps.set(name, new Set([...refs].filter((r) => knownNames.has(r))))
  }

  // Kahn's algorithm:
  // inDegree[A] = number of not-yet-emitted schemas A depends on
  // reverseDeps[B] = schemas that depend on B (decrement their in-degree when B is emitted)
  const inDegree = new Map<string, number>()
  const reverseDeps = new Map<string, Set<string>>()

  for (const name of names) {
    inDegree.set(name, deps.get(name)!.size)
    reverseDeps.set(name, new Set())
  }
  for (const [name, depSet] of deps) {
    for (const dep of depSet) {
      reverseDeps.get(dep)!.add(name)
    }
  }

  const queue = names.filter((n) => inDegree.get(n) === 0)
  const sorted: string[] = []

  while (queue.length > 0) {
    const node = queue.shift()!
    sorted.push(node)
    for (const dependent of reverseDeps.get(node)!) {
      const newDeg = inDegree.get(dependent)! - 1
      inDegree.set(dependent, newDeg)
      if (newDeg === 0) queue.push(dependent)
    }
  }

  const sortedSet = new Set(sorted)
  const cyclic = new Set(names.filter((n) => !sortedSet.has(n)))

  return { sorted: [...sorted, ...cyclic], deps }
}

function hasContainerDefault(schema: SchemaNode): schema is SchemaObject & { default: object } {
  return (
    typeof schema === 'object' &&
    !isRef(schema) &&
    schema.default !== null &&
    typeof schema.default === 'object'
  )
}

function reachableRecursiveSchemas(
  target: string,
  recursive: Set<string>,
  deps: Map<string, Set<string>>
): Set<string> {
  const pending = [target]
  const seen = new Set(pending)
  while (pending.length) {
    for (const next of deps.get(pending.pop()!)!) {
      if (!recursive.has(next) || seen.has(next)) continue
      seen.add(next)
      pending.push(next)
    }
  }
  return seen
}

/** A reference source -> target closes a cycle only if target can reach source.
 * Start at each defaulted recursive target and follow dependencies iteratively.
 * Self edges are implicit because the topological sort omits them. */
function defaultsOnCycles(
  recursive: Set<string>,
  schemas: Record<string, SchemaNode>,
  deps: Map<string, Set<string>>
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>()
  for (const target of recursive) {
    if (!hasContainerDefault(schemas[target]!)) continue
    for (const source of reachableRecursiveSchemas(target, recursive, deps)) {
      if (source !== target && !deps.get(source)!.has(target)) continue
      const defaults = result.get(source) ?? new Set<string>()
      defaults.add(target + 'Schema')
      result.set(source, defaults)
    }
  }
  return result
}

// A component default is guarded at the public entry point. Inline defaults
// instead need a fresh validation path only when the input was omitted.
function hasInlineDefault(schema: SchemaNode): boolean {
  return (
    typeof schema !== 'boolean' &&
    !isRef(schema) &&
    childSchemas(schema).some((child) => hasContainerDefault(child) || hasInlineDefault(child))
  )
}

function inlineDefaultGroups(
  recursive: Set<string>,
  schemas: Record<string, SchemaNode>,
  deps: Map<string, Set<string>>
) {
  const groups = new Map<string, DefaultScope>()
  for (const name of recursive) {
    if (groups.has(name) || !hasInlineDefault(schemas[name]!)) continue
    const reachable = reachableRecursiveSchemas(name, recursive, deps)
    const members = new Set(
      [...reachable].filter((other) => reachableRecursiveSchemas(other, recursive, deps).has(name))
    )
    const scope = { members }
    for (const member of members) groups.set(member, scope)
  }
  return groups
}

function referencesGroup(schema: SchemaNode, scope: DefaultScope): boolean {
  const refs = new Set<string>()
  collectRefsInto(schema, refs)
  return [...refs].some((name) => scope.members.has(name))
}

// A scope owns lazy validators for one strongly connected group. Supplied
// children reuse that scope. Insertions disable all defaults that could
// re-enter the group, not just their own site: otherwise N sibling defaults
// can expand in N! orders. Defaults unrelated to the cycle still apply.
function emitDefaultGroup(
  scope: DefaultScope,
  schemas: Record<string, SchemaNode>,
  spec: OpenAPIV3_1.Document,
  index: number
): string[] {
  const make = '$make' + index
  const render = createSchemaRenderer(spec, undefined, scope)
  const fields = [...scope.members].map((name) => name + 'Schema: z.ZodType<' + name + '>')
  const lines = [
    'function ' + make + '(active: boolean) {',
    '  const $scope: {active: boolean; ' + fields.join('; ') + '} = { active,',
  ]
  const exports: string[] = []
  for (const name of scope.members) {
    const schema = schemas[name]!
    const inner = hasContainerDefault(schema) ? { ...schema, default: undefined } : schema
    lines.push(
      '    ' + name + 'Schema: z.lazy(() => ' + render(inner) + ') as z.ZodType<' + name + '>,'
    )
    const fallback = hasContainerDefault(schema)
      ? '.prefault(' + serializeLiteral(schema.default) + ')'
      : ''
    exports.push(
      'export const ' + name + 'Schema = $root' + index + '.' + name + 'Schema' + fallback
    )
  }
  lines.push(
    '  }',
    '  return $scope',
    '  function $withDefault(scope: typeof $scope, recursive: boolean, value: unknown, optional: boolean, build: (scope: typeof $scope) => z.ZodType): z.ZodType {',
    '    const supplied = build(scope)',
    '    if (scope.active && recursive) return optional ? supplied.optional() : supplied',
    '    const inserted = recursive ? z.lazy(() => build($nested' + index + ')) : supplied',
    '    return z.union([z.undefined().transform(() => value).pipe(inserted), supplied]).prefault(undefined)',
    '  }',
    '}',
    'const $nested' + index + ' = ' + make + '(true)',
    'const $root' + index + ' = ' + make + '(false)',
    ...exports,
    ''
  )
  return lines
}

function generateSchemaDeclaration(
  name: string,
  schema: SchemaNode,
  render: RenderSchema,
  modelTypeName?: string
): string {
  // Sanitize schema name to a valid TS identifier (e.g. 'Foo-bar' -> 'FooBar')
  const safeName = toTypeName(name)

  if (modelTypeName !== undefined) {
    // Recursive (cyclic or self-referential) schema: wrap in z.lazy() so the deferred
    // reference resolves after all schema constants are declared, and cast with
    // `as z.ZodType<ModelType>` so that z.infer<typeof FooSchema> resolves to the concrete
    // model shape rather than unknown. The model type is imported type-only at the top of
    // the file and erased at runtime (no cycle).
    //
    // We use an assertion (`as`) rather than an annotation (`: z.ZodType<T> = ...`) because
    // the annotation form forces a strict assignability check that can fail for all-optional
    // recursive schemas with .passthrough() under older TypeScript or Zod versions: the
    // passthrough object infers an index signature ({ [x: string]: unknown }) that TS cannot
    // always prove assignable to the strict generated model interface in those toolchains.
    // The assertion form bypasses that check while keeping z.infer concrete and exact.
    if (hasContainerDefault(schema)) {
      const { default: value, ...inner } = schema
      return `const $inner${safeName}Schema = z.lazy(() => ${render(inner)}) as z.ZodType<${modelTypeName}>\nexport const ${safeName}Schema = $inner${safeName}Schema.prefault(${serializeLiteral(value)})`
    }
    return `export const ${safeName}Schema = z.lazy(() => ${render(schema)}) as z.ZodType<${modelTypeName}>`
  }

  return `export const ${safeName}Schema = ${render(schema)}`
}

// ── Inline response schema synthesis ─────────────────────────────────────────
//
// When an operation has an inline JSON response (not a $ref), we synthesize a
// named Zod schema for it. This enables openapi-server to wire schema.response
// and produce typed service return types.
//
// Naming: toTypeName(operationId) + 'Schema'
// (e.g. labInlineResponse -> LabInlineResponseSchema, labResponseUnion -> LabResponseUnionSchema)
// The operationId encodes the context; no extra suffix is needed.
//
// Multi-status: when multiple 2xx codes have inline responses, a union schema is
// emitted: LabResponseUnionSchema = z.union([...]) wrapping each code's schema.

interface InlineResponseSchema {
  /** The synthesized schema name, e.g. 'LabInlineResponse'. */
  name: string
  /** The emitted Zod declaration string (without 'export const' prefix). */
  zodDecl: string
}

function collectContentfulTwoxxResponses(
  responses: Record<string, OpenAPIV3_1.ResponseObject | ReferenceObject>
): Array<{ code: string; schema: SchemaObject }> {
  const result: Array<{ code: string; schema: SchemaObject }> = []
  for (const code of Object.keys(responses)
    .filter((k) => /^2\d\d$/.test(k) && k !== '204')
    .sort()) {
    const resp = responses[code]!
    if (isRef(resp)) continue
    const r = resp as OpenAPIV3_1.ResponseObject
    const content = r.content as
      Record<string, { schema?: SchemaObject | ReferenceObject }> | undefined
    if (content === undefined) continue
    const json = content['application/json']
    if (json === undefined || json.schema === undefined) continue
    // Skip $ref responses: they already have a named component schema.
    if (isRef(json.schema)) continue
    result.push({ code, schema: json.schema as SchemaObject })
  }
  return result
}

/**
 * Synthesize Zod schema declarations for operations with inline (non-$ref) JSON responses.
 * Returns one entry per operation that has at least one inline response schema.
 *
 * Single-code operations: export const LabInlineResponseSchema = <zodExpr>
 * Multi-code operations (multiple 2xx): export const LabResponseUnionSchema = z.union([...])
 *
 * Collision avoidance: synthesized names are deduplicated against component schema names
 * and each other using the same suffix convention as buildSchemaRenameMap (_2, _3, ...).
 * This prevents duplicate const declarations when an operationId sanitizes to the same
 * PascalCase identifier as a component schema (e.g. operationId 'Holiday' and schema
 * name 'Holiday' both sanitize to 'Holiday').
 */
// fallow-ignore-next-line complexity
function synthesizeInlineResponseSchemas(spec: OpenAPIV3_1.Document): InlineResponseSchema[] {
  const paths = spec.paths as Record<string, Record<string, OperationObject>> | undefined
  if (paths === undefined) return []

  const render = createSchemaRenderer(spec)
  const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const
  const result: InlineResponseSchema[] = []

  // Seed the taken-name set with all component schema names so synthesized names
  // never shadow a component schema (which would produce a duplicate const declaration).
  const taken = new Set<string>()
  const rawSchemas = spec.components?.schemas as
    Record<string, SchemaObject | ReferenceObject> | undefined
  if (rawSchemas !== undefined) {
    for (const name of Object.keys(rawSchemas)) {
      taken.add(toTypeName(name))
    }
  }

  for (const pathItem of Object.values(paths)) {
    for (const method of METHODS) {
      const operation = pathItem[method] as OperationObject | undefined
      if (operation === undefined) continue

      const operationId = operation.operationId
      if (operationId === undefined || operationId.length === 0) continue

      const responses = operation.responses as
        Record<string, OpenAPIV3_1.ResponseObject | ReferenceObject> | undefined
      if (responses === undefined) continue

      const inlineResps = collectContentfulTwoxxResponses(responses)
      if (inlineResps.length === 0) continue

      // Derive a collision-free name: toTypeName(operationId) is the preferred name,
      // but if it collides with a component schema name or a prior synthesized name,
      // uniquifyName appends _2, _3, ... (same convention as buildSchemaRenameMap).
      const baseName = uniquifyName(toTypeName(operationId), taken)

      if (inlineResps.length === 1) {
        // Single inline response: emit a plain schema.
        const zodExpr = render(inlineResps[0]!.schema)
        result.push({
          name: baseName,
          zodDecl: `${baseName}Schema = ${zodExpr}`,
        })
      } else {
        // Multiple 2xx inline responses: emit z.union([...]).
        const variants = inlineResps.map((r) => render(r.schema))
        result.push({
          name: baseName,
          zodDecl: `${baseName}Schema = z.union([${variants.join(', ')}])`,
        })
      }
    }
  }

  return result
}

/**
 * Return the set of synthesized response schema names that the spec would generate.
 * Used by openapi-server's drift detection: warns if any of these are absent from
 * the user-owned schemas.ts. Exported so the server generator can call it directly.
 */
export function collectSynthesizedResponseSchemaNames(spec: OpenAPIV3_1.Document): Set<string> {
  const names = new Set<string>()
  for (const entry of synthesizeInlineResponseSchemas(spec)) {
    names.add(`${entry.name}Schema`)
  }
  return names
}

// Header comment block for the bootstrapped schemas.ts (user-owned, never overwritten).
const SCHEMAS_FILE_HEADER: readonly string[] = [
  '// Bootstrapped by openapi-zod-ts - this file is yours.',
  '// Add error messages, refinements, and business rules freely.',
  '// Re-running the generator will NOT overwrite this file.',
  '// Requires zod v4 (z.record takes two args, z.lazy for circular refs).',
  '//',
  '// Object schemas include .passthrough() so new optional server fields are',
  '// preserved when the API evolves - without breaking existing consumers.',
  '// Schemas with additionalProperties: false use .strict() instead.',
  '//',
  '// Form wizard pattern: extend API schemas for UI-only fields.',
  '// The generated client strips unknown keys before sending, so extra form',
  '// fields (step, confirmCheckbox, etc.) are never leaked to the backend:',
  '//',
  '//   export const CreateOrderFormSchema = CreateOrderSchema.extend({',
  '//     step: z.number(),',
  '//     confirmTerms: z.boolean(),',
  '//   })',
  '//',
  '// Use CreateOrderFormSchema for React Hook Form validation, then pass the',
  '// full form values to the generated client - it strips to API fields only.',
]

/**
 * Emit the Zod constants for component schemas, topologically sorted so dependencies precede
 * dependents. Recursive schemas are wrapped in z.lazy() and cast with `as z.ZodType<ModelType>`
 * so that z.infer resolves to the concrete model rather than unknown. Those model types are
 * imported type-only from models.ts and erased at runtime (no cycle).
 */
function emitComponentSchemas(
  schemas: Record<string, SchemaObject | ReferenceObject>,
  recursive: Set<string>,
  spec: OpenAPIV3_1.Document
): string[] {
  const sanitizedSchemas: Record<string, SchemaObject | ReferenceObject> = {}
  for (const [name, schema] of Object.entries(schemas)) {
    sanitizedSchemas[toTypeName(name)] = schema
  }

  const { sorted, deps } = topoSortSchemas(sanitizedSchemas)
  const lines: string[] = []

  const recursiveTypeNames = sorted.filter((name) => recursive.has(name))
  if (recursiveTypeNames.length > 0) {
    lines.push(`import type { ${recursiveTypeNames.join(', ')} } from './models.js'`)
  }
  lines.push('')

  const render = createSchemaRenderer(spec)
  const cyclicDefaults = defaultsOnCycles(recursive, sanitizedSchemas, deps)
  const groups = inlineDefaultGroups(recursive, sanitizedSchemas, deps)
  const emitted = new Set<DefaultScope>()
  for (const name of sorted) {
    const group = groups.get(name)
    if (group) {
      if (!emitted.has(group))
        lines.push(...emitDefaultGroup(group, sanitizedSchemas, spec, emitted.size))
      emitted.add(group)
      continue
    }
    const schema = sanitizedSchemas[name]!
    const defaults = cyclicDefaults.get(name)
    const renderSchema = defaults ? createSchemaRenderer(spec, defaults) : render
    lines.push(
      generateSchemaDeclaration(name, schema, renderSchema, recursive.has(name) ? name : undefined)
    )
    lines.push('')
  }
  return lines
}

/**
 * Emit synthesized schemas for operations with inline (non-$ref) JSON responses. These are
 * emitted after component schemas so referenced component schemas are already declared.
 */
function emitSynthesizedResponseSchemas(spec: OpenAPIV3_1.Document): string[] {
  const inlineResponseSchemas = synthesizeInlineResponseSchemas(spec)
  if (inlineResponseSchemas.length === 0) return []
  const lines: string[] = [
    '// Synthesized schemas for inline JSON responses (operationId-based naming).',
    '// These are used by openapi-server to wire schema.response for Fastify routes.',
    '// Add refinements here as needed; the generator will not overwrite this file.',
    '',
  ]
  for (const entry of inlineResponseSchemas) {
    lines.push(`export const ${entry.zodDecl}`)
    lines.push('')
  }
  return lines
}

export function generateZodSchemas(spec: OpenAPIV3_1.Document): GeneratedFile {
  spec = withBooleanReferences(withStreamSchemas(spec))
  const schemas = spec.components?.schemas as
    Record<string, SchemaObject | ReferenceObject> | undefined

  // Recursive (cyclic or self-referential) schemas are cast with `as z.ZodType<ModelType>`
  // so that z.infer resolves concretely. Their model type lives in models.ts, imported type-only.
  const recursive = findRecursiveSchemaNames(spec)

  const lines: string[] = [...SCHEMAS_FILE_HEADER, '', "import { z } from 'zod'"]
  lines.push(...(schemas !== undefined ? emitComponentSchemas(schemas, recursive, spec) : ['']))
  lines.push(...emitSynthesizedResponseSchemas(spec))

  return {
    filename: 'schemas.ts',
    content: lines.join('\n'),
  }
}
