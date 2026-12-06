import type { OpenAPIV3_1 } from 'openapi-types'
import {
  sanitizeOperationId,
  deriveOperationName,
  uniquifyName,
  buildWritableVariantMap,
  resolveBodyRefToWritableName,
  CLIENT_INTERNAL_NAMES,
  getParamPresence,
  buildOperationErrorTypeNames,
} from 'openapi-zod-ts'

type OperationObject = OpenAPIV3_1.OperationObject
type ReferenceObject = OpenAPIV3_1.ReferenceObject
type PathItemObject = OpenAPIV3_1.PathItemObject
type ParameterObject = OpenAPIV3_1.ParameterObject

export interface HookGenOptions {
  staleTime: number
  gcTime: number
  suspense?: boolean
  overrides?: Record<string, { staleTime: number; gcTime: number }>
  autoInvalidate?: boolean
  /**
   * Controls infinite query hook generation.
   * - 'auto' (default): emit useXxxInfinite when pagination params are detected.
   * - true: emit useXxxInfinite for all list GET ops regardless of param names.
   * - false: never emit useXxxInfinite hooks.
   */
  infiniteQuery?: boolean | 'auto'
  /**
   * When true, hooks type their error as the client's per-operation error alias
   * (e.g. `GetPetError = ApiError<404, NotFound> | ApiError<422, ...>`) instead of
   * bare `ApiError`, so `error.status === 422` narrows `error.body`. Operations
   * without documented 4xx/5xx responses keep `ApiError`. Default: false.
   */
  typedErrors?: boolean
  /**
   * When true, emits a `useXxxQueries(paramsList, options?, combine?)` hook per
   * GET operation with parameters: a `useQueries` wrapper over the operation's
   * queryOptions factory for a dynamic number of parallel queries. Default: false.
   */
  queries?: boolean
  /**
   * When true, mutation hooks accept an `optimistic: { queryKey, updater }` option
   * that applies an optimistic cache update with snapshot rollback on error and
   * invalidation on settle, composed with the caller's callbacks. Default: false.
   */
  optimisticUpdates?: boolean
  /**
   * When true, every mutation hook sets `mutationKey: ["<clientFunctionName>"]` ahead of
   * `mutationFn`, so a QueryClient default or a mutation observer can target one
   * operation. The caller's `options` spread follows it and may override the key.
   * Default: false.
   */
  mutationKeys?: boolean
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function isRef(obj: unknown): obj is ReferenceObject {
  return typeof obj === 'object' && obj !== null && '$ref' in obj
}

function refToName(ref: string): string {
  const parts = ref.split('/')
  return parts[parts.length - 1]!
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

const SUPPORTED_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const
type SupportedMethod = (typeof SUPPORTED_METHODS)[number]

function extractPathParams(path: string): string[] {
  const matches = path.match(/\{([^}]+)\}/g)
  if (matches === null) return []
  return matches.map((m) => sanitizeOperationId(m.slice(1, -1)))
}

/** Extract primary resource name from path (first static segment after stripping API prefix) */
function primaryResource(path: string): string {
  // Strip /api/v{N}/ prefix or leading /
  const stripped = path.replace(/^\/api\/v\d+\//, '').replace(/^\//, '')
  const firstSegment = stripped.split('/')[0] ?? 'resource'
  // Remove any path param braces if somehow first seg is param
  return firstSegment.replace(/[{}]/g, '')
}

/**
 * Singularize a camelCase plural word using common English rules.
 *
 * Rules (applied in priority order):
 * 1. ends in `ies` (but not just `ies`): replace with `y`
 *    currencies → currency, categories → category
 * 2. ends in `sses`, `xes`, `zes`, `ches`, `shes`: strip `es`
 *    addresses → address, boxes → box, batches → batch
 * 3. ends in `s` (but not `ss`): strip `s`
 *    tasks → task, settings → setting, selections → selection
 * 4. no change otherwise
 */
function singularize(word: string): string {
  if (word.length > 3 && word.endsWith('ies')) {
    return word.slice(0, -3) + 'y'
  }
  if (
    word.endsWith('sses') ||
    word.endsWith('xes') ||
    word.endsWith('zes') ||
    word.endsWith('ches') ||
    word.endsWith('shes')
  ) {
    return word.slice(0, -2)
  }
  if (word.endsWith('s') && !word.endsWith('ss')) {
    return word.slice(0, -1)
  }
  return word
}

/** Convert tag to valid camelCase identifier, then singularize. e.g. page-selections → pageSelection */
function toKeyFactoryName(resource: string): string {
  // Sanitize the resource to a valid camelCase identifier, then singularize
  const camel = sanitizeOperationId(resource)
  return singularize(camel)
}

interface OperationMeta {
  funcName: string
  hookName: string
  method: SupportedMethod
  path: string
  pathParams: string[]
  hasBody: boolean
  bodyTypeName: string | undefined
  hasQueryParams: boolean
  hasRequiredQueryParams: boolean
  deprecated: boolean
  isPaginated: boolean
  pageParamName: string | undefined
  /** TError for this operation's hooks: `ApiError` or the client's per-operation alias. */
  errorType: string
}

// ── Pagination detection ───────────────────────────────────────────────────────

/** Param names that signal a paginated list endpoint. First match wins. */
const PAGINATION_PARAM_NAMES = new Set([
  'page',
  'cursor',
  'offset',
  'pageToken',
  'pagetoken',
  'after',
  'before',
  'next_page',
  'nextPage',
  'page_token',
])

// Intentional mirror of openapi-zod-ts client.ts resolveParamRef — kept local to
// avoid a circular dependency between the two packages. Component-ref resolution
// only; deep JSON-pointer refs are out of scope for pagination detection.
function resolveParamRef(
  p: ParameterObject | ReferenceObject,
  spec: OpenAPIV3_1.Document,
  visited?: Set<string>
): ParameterObject | null {
  if (!isRef(p)) return p as ParameterObject
  const ref = (p as ReferenceObject).$ref
  const visitedSet = visited ?? new Set<string>()
  if (visitedSet.has(ref)) return null
  visitedSet.add(ref)

  const match = /^#\/components\/parameters\/(.+)$/.exec(ref)
  if (match !== null) {
    const name = match[1]!
    const params = spec.components?.parameters as
      Record<string, ParameterObject | ReferenceObject> | undefined
    const resolved = params?.[name]
    if (resolved === undefined) return null
    return resolveParamRef(resolved, spec, visitedSet)
  }
  return null
}

/**
 * Returns resolved query parameter names for an operation.
 * Merges path-item and operation parameters, resolves $ref params, and
 * returns the names of all query-in parameters.
 */
function getResolvedQueryParamNames(
  pathItem: PathItemObject,
  operation: OperationObject,
  spec: OpenAPIV3_1.Document
): string[] {
  const pathItemParams = (pathItem.parameters ?? []) as (ParameterObject | ReferenceObject)[]
  const operationParams = (operation.parameters ?? []) as (ParameterObject | ReferenceObject)[]
  const all = [...pathItemParams, ...operationParams]
  const resolved = all
    .map((p) => resolveParamRef(p, spec))
    .filter((p): p is ParameterObject => p !== null)
  // Deduplicate by (name, in) — operation wins over path-item
  const seen = new Map<string, ParameterObject>()
  for (const p of resolved) {
    seen.set(`${p.name}::${p.in}`, p)
  }
  return [...seen.values()].filter((p) => p.in === 'query').map((p) => p.name)
}

const PAGINATED_FALSE = { isPaginated: false, pageParamName: undefined } as const

/**
 * Handles the explicit `x-infinite: true` case.
 * Warns and returns a no-op when no query params exist to inject pageParam into.
 */
function detectPaginationXInfiniteTrue(
  operation: OperationObject,
  pathItem: PathItemObject,
  spec: OpenAPIV3_1.Document
): { isPaginated: boolean; pageParamName: string | undefined } {
  const queryNames = getResolvedQueryParamNames(pathItem, operation, spec)
  const match = queryNames.find((n) => PAGINATION_PARAM_NAMES.has(n))
  const pageParam = match ?? queryNames[0]
  if (pageParam === undefined) {
    const opId = operation.operationId ?? '(unknown operationId)'
    console.warn(
      `[openapi-react-query] x-infinite: true on "${opId}" but no query params were found. ` +
        `No useXxxInfinite hook will be emitted. ` +
        `Add at least one query parameter to the operation or remove x-infinite.`
    )
    return PAGINATED_FALSE
  }
  return { isPaginated: true, pageParamName: pageParam }
}

/**
 * Heuristic path: checks for pagination param names among resolved query params.
 * Respects the `infiniteQuery` option (force-on / auto).
 */
function detectPaginationHeuristic(
  pathItem: PathItemObject,
  operation: OperationObject,
  spec: OpenAPIV3_1.Document,
  infiniteQuery: boolean | 'auto'
): { isPaginated: boolean; pageParamName: string | undefined } {
  const queryNames = getResolvedQueryParamNames(pathItem, operation, spec)
  const match = queryNames.find((n) => PAGINATION_PARAM_NAMES.has(n))
  if (infiniteQuery === true) {
    return { isPaginated: true, pageParamName: match ?? queryNames[0] }
  }
  // Default 'auto': only emit when a recognized pagination param is present
  return match !== undefined ? { isPaginated: true, pageParamName: match } : PAGINATED_FALSE
}

/**
 * Detects whether an operation should receive an infinite query hook.
 *
 * Priority order:
 * 1. `x-infinite: true/false` on the operation (explicit opt-in/out).
 * 2. Heuristic: list-level GET (no path params) with a recognized pagination
 *    query param name.
 * 3. `infiniteQuery: true` forces detection for all list GET ops even without
 *    standard param names.
 *
 * Returns `{ isPaginated, pageParamName }`.
 */
function detectPagination(
  operation: OperationObject,
  pathItem: PathItemObject,
  spec: OpenAPIV3_1.Document,
  pathParams: string[],
  infiniteQuery: boolean | 'auto'
): { isPaginated: boolean; pageParamName: string | undefined } {
  const xInfinite = (operation as Record<string, unknown>)['x-infinite']
  if (xInfinite === true) return detectPaginationXInfiniteTrue(operation, pathItem, spec)
  if (xInfinite === false) return PAGINATED_FALSE
  if (pathParams.length > 0) return PAGINATED_FALSE
  if (infiniteQuery === false) return PAGINATED_FALSE
  return detectPaginationHeuristic(pathItem, operation, spec, infiniteQuery)
}

// getBodyInfo gained the writable-variant redirect (#242); complexity is under
// thresholds (CRAP-only flag), covered by the XWritable mutation test.
// fallow-ignore-next-line complexity
function getBodyInfo(
  operation: OperationObject,
  writableVariantMap: Map<string, string>
): {
  hasBody: boolean
  bodyTypeName: string | undefined
} {
  const requestBody = operation.requestBody as
    OpenAPIV3_1.RequestBodyObject | ReferenceObject | undefined
  if (requestBody === undefined) return { hasBody: false, bodyTypeName: undefined }
  if (isRef(requestBody)) return { hasBody: true, bodyTypeName: undefined }

  const rb = requestBody as OpenAPIV3_1.RequestBodyObject
  const content = rb.content as
    Record<string, { schema?: OpenAPIV3_1.SchemaObject | ReferenceObject }> | undefined
  if (content === undefined) return { hasBody: true, bodyTypeName: undefined }

  // Check multipart first
  if (content['multipart/form-data'] !== undefined) {
    return { hasBody: true, bodyTypeName: undefined }
  }

  const jsonContent = content['application/json']
  if (jsonContent === undefined || jsonContent.schema === undefined) {
    return { hasBody: true, bodyTypeName: undefined }
  }

  const schema = jsonContent.schema
  if (isRef(schema)) {
    const ref = (schema as ReferenceObject).$ref
    // When the referenced schema has a writable variant (readOnly/writeOnly props),
    // use XWritable so mutation variables match the write shape, not the read shape.
    const writableName = resolveBodyRefToWritableName(ref, writableVariantMap)
    if (writableName !== undefined) {
      return { hasBody: true, bodyTypeName: writableName }
    }
    return { hasBody: true, bodyTypeName: refToName(ref) }
  }

  // Inline schema
  const s = schema as OpenAPIV3_1.SchemaObject
  if (s.type === 'object') {
    return { hasBody: true, bodyTypeName: 'Record<string, unknown>' }
  }
  return { hasBody: true, bodyTypeName: undefined }
}

// ── Key factory generation ─────────────────────────────────────────────────────

interface KeyEntry {
  key: string // e.g. 'list' | 'detail' | operationId-derived
  funcName: string // function to use in key factory
  pathParams: string[]
  hasQueryParams: boolean
  hasRequiredQueryParams: boolean
}

// pre-existing size; decomposition deferred (buildMutationHook and generateHooks were the #244 targets)
// fallow-ignore-next-line complexity
function buildKeyFactory(resource: string, entries: KeyEntry[]): string {
  const factoryName = `${toKeyFactoryName(resource)}Keys`
  const lines: string[] = []
  lines.push(`export const ${factoryName} = {`)
  lines.push(`  all: () => [${JSON.stringify(resource)}] as const,`)

  for (const entry of entries) {
    const paramsOptional = !entry.hasRequiredQueryParams
    const paramsArg = paramsOptional
      ? `params?: Parameters<typeof ${entry.funcName}>[${entry.pathParams.length}]`
      : `params: Parameters<typeof ${entry.funcName}>[${entry.pathParams.length}]`

    // When multiple detail-level GET ops share the same resource (e.g. GET /items/{id}
    // and GET /items/{id}/usage), each gets a funcName-derived key instead of 'detail'.
    // Include the key name as a segment to prevent cache key collisions.
    // Single detail ops keep the canonical ['resource', id] shape (no breaking change).
    const keySegment =
      entry.pathParams.length > 0 && entry.key !== 'detail' ? `'${entry.key}', ` : ''

    if (entry.pathParams.length === 0 && entry.hasQueryParams) {
      // list: (params?) => ['resource', 'list', params]
      lines.push(
        `  ${entry.key}: (${paramsArg}) => [${JSON.stringify(resource)}, '${entry.key}', params] as const,`
      )
    } else if (entry.pathParams.length === 0 && !entry.hasQueryParams) {
      // list with no params
      lines.push(`  ${entry.key}: () => [${JSON.stringify(resource)}, '${entry.key}'] as const,`)
    } else if (entry.pathParams.length === 1 && !entry.hasQueryParams) {
      // detail: (id) => ['resource', id]  or  getItemUsage: (id) => ['resource', 'getItemUsage', id]
      const param = entry.pathParams[0]!
      lines.push(
        `  ${entry.key}: (${param}: Parameters<typeof ${entry.funcName}>[0]) => [${JSON.stringify(resource)}, ${keySegment}${param}] as const,`
      )
    } else if (entry.pathParams.length === 1 && entry.hasQueryParams) {
      // detail with query params
      const param = entry.pathParams[0]!
      lines.push(
        `  ${entry.key}: (${param}: Parameters<typeof ${entry.funcName}>[0], ${paramsArg}) => [${JSON.stringify(resource)}, ${keySegment}${param}, params] as const,`
      )
    } else if (!entry.hasQueryParams) {
      // multiple path params, no query params
      const paramList = entry.pathParams
        .map((p, i) => `${p}: Parameters<typeof ${entry.funcName}>[${i}]`)
        .join(', ')
      const paramValues = entry.pathParams.join(', ')
      lines.push(
        `  ${entry.key}: (${paramList}) => [${JSON.stringify(resource)}, ${keySegment}${paramValues}] as const,`
      )
    } else {
      // multiple path params + query params
      const paramList = entry.pathParams
        .map((p, i) => `${p}: Parameters<typeof ${entry.funcName}>[${i}]`)
        .join(', ')
      const paramValues = entry.pathParams.join(', ')
      lines.push(
        `  ${entry.key}: (${paramList}, ${paramsArg}) => [${JSON.stringify(resource)}, ${keySegment}${paramValues}, params] as const,`
      )
    }
  }

  lines.push(`}`)
  return lines.join('\n')
}

// ── queryOptions factory generation ───────────────────────────────────────────

/**
 * The raw response type of a client function (the queryFn's resolved value).
 * Every query hook / factory also takes a `TData` generic defaulting to this
 * type, so a caller's `select` transform narrows the hook's `data` type
 * (#195). The default keeps existing call sites source compatible.
 */
function queryDataType(funcName: string): string {
  return `Awaited<ReturnType<typeof ${funcName}>>`
}

/**
 * `ReturnType<typeof fn>` and `Parameters<typeof fn>` read a generic function
 * with every type parameter erased to `unknown`, so a lone `fn<TData = Data>`
 * would hand consumers that type a wrapper as `ReturnType<typeof useX>` an
 * `unknown` data type. TypeScript reads the LAST overload of a function, and a
 * call resolves to the FIRST matching one: the generic signature goes first
 * (typed `select`, explicit `useX<Foo>()`), the same signature at its default
 * type argument goes last (the pre-TData shape). The implementation signature
 * follows; the caller writes its body.
 *
 * The generic signature returns its result with the type parameter wrapped in
 * `NoInfer`. Without it a result annotation (`const r: UseQueryResult<string, E> =
 * useX()`) is an inference site for `TData`, so a mismatched annotation compiles
 * and `data` is not the type it claims; 3.12 rejected it. `NoInfer` leaves `TData`
 * to the `options` argument and its default, and evaluates to the plain type once
 * `TData` is known. The default signature is not generic and needs none.
 *
 * `@deprecated` goes on every declaration: TypeScript flags a symbol (an
 * import, a bare reference) only when all of its declarations carry the tag.
 */
interface OverloadedFunction {
  name: string
  deprecated: boolean
  /** Type parameter name, e.g. `TData`. */
  typeParam: string
  /** The type the parameter defaults to, e.g. the response type. */
  typeDefault: string
  /** Parameter list for a given type argument: the parameter name, or the default. */
  params: (typeArg: string) => string[]
  /**
   * Explicit return type for a given type argument (overload signatures need one):
   * `NoInfer<TData>` on the generic signature, the default type on the other.
   */
  result: (typeArg: string) => string
  /** Return type annotation of the implementation signature, when it needs one. */
  implementationResult?: string
}

/** The two overload signatures and the opening line of the implementation (ends in `{`). */
function buildOverloadedHead(fn: OverloadedFunction): string[] {
  const lines: string[] = []
  const generic = `<${fn.typeParam} = ${fn.typeDefault}>`
  const signature = (typeParams: string, typeArg: string, returnType: string, end: string) => {
    if (fn.deprecated) lines.push(`/** @deprecated */`)
    lines.push(`export function ${fn.name}${typeParams}(`)
    lines.push(`  ${fn.params(typeArg).join(',\n  ')},`)
    lines.push(`)${returnType}${end}`)
  }
  signature(generic, fn.typeParam, `: ${fn.result(`NoInfer<${fn.typeParam}>`)}`, '')
  signature('', fn.typeDefault, `: ${fn.result(fn.typeDefault)}`, '')
  signature(
    generic,
    fn.typeParam,
    fn.implementationResult === undefined ? '' : `: ${fn.implementationResult}`,
    ' {'
  )
  return lines
}

/**
 * Derives the factory function name for a GET operation.
 * e.g. funcName "listTasks" -> "listTasksQueryOptions"
 */
function queryOptionsFuncName(funcName: string): string {
  return `${funcName}QueryOptions`
}

/**
 * Builds the queryKey call string used in both the factory and the hooks.
 * When nonNullPathParams is true, each path param is suffixed with ! (for the
 * useQuery hook, which widens param types to allow null/undefined and uses an
 * enabled guard). When false (factory, suspense hook), params are plain strings.
 */
function buildQueryKeyCall(
  keyFactoryName: string,
  keyEntry: KeyEntry,
  pathParams: string[],
  hasQueryParams: boolean,
  nonNullPathParams: boolean
): string {
  const suffix = nonNullPathParams ? '!' : ''
  const base = `${keyFactoryName}.${keyEntry.key}`

  if (pathParams.length === 0) {
    return hasQueryParams ? `${base}(params)` : `${base}()`
  }

  const paramValues = pathParams.map((p) => `${p}${suffix}`).join(', ')
  return hasQueryParams ? `${base}(${paramValues}, params)` : `${base}(${paramValues})`
}

/**
 * Leading parameters shared by the query hook, the suspense hook and the factory:
 * the path params, then `params` when the operation has query params. Their types
 * are derived from the client function (`Parameters<typeof fn>[i]`) rather than
 * hard-coded to string, so integer path params stay typed as number (#300). The
 * query hook widens path params to nullish values, which enables auto-disable
 * without `!!id` boilerplate.
 */
function buildQueryParams(
  op: OperationMeta,
  keyEntry: KeyEntry,
  nullablePathParams: boolean
): string[] {
  const nullable = nullablePathParams ? ' | undefined | null' : ''
  const parts = op.pathParams.map(
    (p, i) => `${p}: Parameters<typeof ${op.funcName}>[${i}]${nullable}`
  )
  if (keyEntry.hasQueryParams) {
    const paramsToken = keyEntry.hasRequiredQueryParams ? 'params' : 'params?'
    parts.push(`${paramsToken}: Parameters<typeof ${op.funcName}>[${op.pathParams.length}]`)
  }
  return parts
}

/** The `options` parameter of a query hook or factory, typed with the given `TData` argument. */
function buildQueryOptionsParam(
  op: OperationMeta,
  optionsType: 'UseQueryOptions' | 'UseSuspenseQueryOptions',
  typeArg: string
): string {
  return `options?: Omit<${optionsType}<${queryDataType(op.funcName)}, ${op.errorType}, ${typeArg}>, 'queryKey' | 'queryFn'>`
}

interface QueryCall {
  /** `useQuery`, `useSuspenseQuery` or `queryOptions`. */
  callee: string
  /** Path params get `!` in the key and the client call (the hook has an `enabled` guard). */
  nonNullPathParams: boolean
  /** The `enabled` guard of a path-param hook, when it has one. */
  enabledExpr?: string
}

/**
 * The statement shared by the query hook, the suspense hook and the factory:
 * `return <callee><Data, Error, TData>({ queryKey, queryFn, ...timing, ...options })`.
 */
function buildQueryCall(
  op: OperationMeta,
  keyFactoryName: string,
  keyEntry: KeyEntry,
  timing: { staleTime: number; gcTime: number },
  call: QueryCall
): string[] {
  const { pathParams } = op
  const { hasQueryParams } = keyEntry
  const bang = call.nonNullPathParams ? '!' : ''
  const queryKeyCall = buildQueryKeyCall(
    keyFactoryName,
    keyEntry,
    pathParams,
    hasQueryParams,
    call.nonNullPathParams
  )
  const queryFnArgs = [
    ...pathParams.map((p) => `${p}${bang}`),
    ...(hasQueryParams ? ['params'] : []),
  ]

  const lines = [
    `  return ${call.callee}<${queryDataType(op.funcName)}, ${op.errorType}, TData>({`,
    `    queryKey: ${queryKeyCall},`,
    `    queryFn: () => ${op.funcName}(${queryFnArgs.join(', ')}),`,
    `    staleTime: ${timing.staleTime},`,
    `    gcTime: ${timing.gcTime},`,
  ]
  if (call.enabledExpr !== undefined) lines.push(`    enabled: ${call.enabledExpr},`)
  lines.push(`    ...options,`, `  })`, `}`)
  return lines
}

/**
 * Generates a plain queryOptions(...) factory for a GET operation.
 * The factory is suitable for use in RSC / server-side prefetching:
 *   await queryClient.prefetchQuery(listTasksQueryOptions(params))
 */
function buildQueryOptionsFactory(
  op: OperationMeta,
  keyFactoryName: string,
  keyEntry: KeyEntry,
  staleTime: number,
  gcTime: number
): string {
  const dataType = queryDataType(op.funcName)
  const leadingParts = buildQueryParams(op, keyEntry, false)
  const factoryName = queryOptionsFuncName(op.funcName)
  const implName = `_${factoryName}`
  const delegateArgs = [...op.pathParams, ...(keyEntry.hasQueryParams ? ['params'] : []), 'options']

  // The queryOptions result type is whichever `queryOptions` overload TanStack
  // resolves, which differs between 5.x releases and cannot be named here. The
  // private generic function returns it; the exported overloads borrow its
  // return type, at the type argument or at the default.
  return [
    `function ${implName}<TData = ${dataType}>(`,
    `  ${[...leadingParts, buildQueryOptionsParam(op, 'UseQueryOptions', 'TData')].join(',\n  ')},`,
    `) {`,
    ...buildQueryCall(
      op,
      keyFactoryName,
      keyEntry,
      { staleTime, gcTime },
      { callee: 'queryOptions', nonNullPathParams: false }
    ),
    ``,
    ...buildOverloadedHead({
      name: factoryName,
      deprecated: op.deprecated,
      typeParam: 'TData',
      typeDefault: dataType,
      params: (typeArg) => [
        ...leadingParts,
        buildQueryOptionsParam(op, 'UseQueryOptions', typeArg),
      ],
      result: (typeArg) => `ReturnType<typeof ${implName}<${typeArg}>>`,
    }),
    `  return ${implName}(${delegateArgs.join(', ')})`,
    `}`,
  ].join('\n')
}

// ── Query hook generation ──────────────────────────────────────────────────────

function buildQueryHook(
  op: OperationMeta,
  keyFactoryName: string,
  keyEntry: KeyEntry,
  staleTime: number,
  gcTime: number
): string {
  const dataType = queryDataType(op.funcName)
  const leadingParts = buildQueryParams(op, keyEntry, true)

  // The enabled guard of a path-param hook: a nullish path param disables the query.
  const enabledExpr =
    op.pathParams.length > 0
      ? `${op.pathParams.map((p) => `${p} != null`).join(' && ')} && (options?.enabled ?? true)`
      : undefined

  return [
    ...buildOverloadedHead({
      name: op.hookName,
      deprecated: op.deprecated,
      typeParam: 'TData',
      typeDefault: dataType,
      params: (typeArg) => [
        ...leadingParts,
        buildQueryOptionsParam(op, 'UseQueryOptions', typeArg),
      ],
      result: (typeArg) => `UseQueryResult<${typeArg}, ${op.errorType}>`,
    }),
    ...buildQueryCall(
      op,
      keyFactoryName,
      keyEntry,
      { staleTime, gcTime },
      { callee: 'useQuery', nonNullPathParams: true, enabledExpr }
    ),
  ].join('\n')
}

/**
 * Suspense hooks require path params: no nullish widening, since suspense
 * does not support `enabled`.
 */
function buildSuspenseQueryHook(
  op: OperationMeta,
  keyFactoryName: string,
  keyEntry: KeyEntry,
  staleTime: number,
  gcTime: number
): string {
  const dataType = queryDataType(op.funcName)
  const leadingParts = buildQueryParams(op, keyEntry, false)

  return [
    ...buildOverloadedHead({
      name: `useSuspense${capitalize(op.funcName)}`,
      deprecated: op.deprecated,
      typeParam: 'TData',
      typeDefault: dataType,
      params: (typeArg) => [
        ...leadingParts,
        buildQueryOptionsParam(op, 'UseSuspenseQueryOptions', typeArg),
      ],
      result: (typeArg) => `UseSuspenseQueryResult<${typeArg}, ${op.errorType}>`,
    }),
    ...buildQueryCall(
      op,
      keyFactoryName,
      keyEntry,
      { staleTime, gcTime },
      { callee: 'useSuspenseQuery', nonNullPathParams: false }
    ),
  ].join('\n')
}

// ── Dynamic parallel queries (useQueries) ─────────────────────────────────────

/**
 * Builds `useXxxQueries` for a GET operation: one query per entry of
 * `paramsList`, each built by the operation's queryOptions factory so keys,
 * timing and queryFn stay identical to the single-query hook.
 *
 * Entry shape: the bare argument when the factory takes exactly one (a path
 * param, or the params object), otherwise a labeled tuple of the factory's
 * positional arguments. Returns undefined for operations without parameters
 * (there is nothing to vary between parallel queries).
 */
function buildQueriesHook(op: OperationMeta, hookName: string): string | undefined {
  const { funcName, pathParams, hasQueryParams, hasRequiredQueryParams } = op
  const argNames = hasQueryParams ? [...pathParams, 'params'] : [...pathParams]
  if (argNames.length === 0) return undefined

  const dataType = queryDataType(funcName)
  const resultType = `UseQueryResult<${dataType}, ${op.errorType}>[]`
  let entryType: string
  let mapArg: string
  if (argNames.length === 1) {
    entryType = `Parameters<typeof ${funcName}>[0]`
    mapArg = argNames[0]!
  } else {
    const labeled = argNames.map((name, i) => {
      const optional = name === 'params' && !hasRequiredQueryParams ? '?' : ''
      return `${name}${optional}: Parameters<typeof ${funcName}>[${i}]`
    })
    entryType = `readonly [${labeled.join(', ')}]`
    mapArg = `[${argNames.join(', ')}]`
  }

  const lines: string[] = []
  lines.push(
    ...buildOverloadedHead({
      name: hookName,
      deprecated: op.deprecated,
      typeParam: 'TCombinedResult',
      typeDefault: resultType,
      params: (typeArg) => [
        `paramsList: ReadonlyArray<${entryType}>`,
        `options?: Omit<UseQueryOptions<${dataType}, ${op.errorType}>, 'queryKey' | 'queryFn'>`,
        `combine?: (results: ${resultType}) => ${typeArg}`,
      ],
      result: (typeArg) => typeArg,
      implementationResult: 'TCombinedResult',
    })
  )
  lines.push(`  return useQueries({`)
  lines.push(
    `    queries: paramsList.map((${mapArg}) => ${queryOptionsFuncName(funcName)}(${argNames.join(', ')}, options)),`
  )
  lines.push(`    combine,`)
  lines.push(`  })`)
  lines.push(`}`)
  return lines.join('\n')
}

// ── Infinite query hook generation ────────────────────────────────────────────

/**
 * Builds the query key call for the infinite hook.
 * Reuses the existing list key entry with an appended 'infinite' segment so
 * infinite queries are namespaced away from regular list queries.
 */
function buildInfiniteQueryKeyCall(
  keyFactoryName: string,
  keyEntry: KeyEntry,
  hasQueryParams: boolean
): string {
  const base = `${keyFactoryName}.${keyEntry.key}`
  const listCall = hasQueryParams ? `${base}(params)` : `${base}()`
  return `[...${listCall}, 'infinite']`
}

/**
 * Builds a `useXxxInfinite` hook for a paginated list operation.
 *
 * The hook:
 * - Is named `use${capitalize(funcName)}Infinite` (mirrors useSuspense* suffix).
 * - Accepts all params as the regular list hook (path params are none for list ops).
 * - Injects `pageParam` from React Query into the client call.
 * - Provides default `initialPageParam: undefined` and a placeholder
 *   `getNextPageParam: () => undefined`; callers override both via `options`.
 */
function buildInfiniteQueryHook(
  op: OperationMeta,
  keyFactoryName: string,
  keyEntry: KeyEntry,
  pageParamName: string,
  staleTime: number,
  gcTime: number
): string {
  const lines: string[] = []
  const { funcName, hasQueryParams, hasRequiredQueryParams, deprecated } = op
  const infiniteHookName = `use${capitalize(funcName)}Infinite`
  const dataType = queryDataType(funcName)

  const leadingParts: string[] = []
  if (hasQueryParams) {
    const paramsToken = hasRequiredQueryParams ? 'params' : 'params?'
    leadingParts.push(`${paramsToken}: Parameters<typeof ${funcName}>[0]`)
  }
  const optionsPart = (typeArg: string) =>
    `options?: Omit<UseInfiniteQueryOptions<${dataType}, ${op.errorType}, ${typeArg}, QueryKey, unknown>, 'queryKey' | 'queryFn' | 'getNextPageParam' | 'initialPageParam'>`
  const infiniteDataType = `InfiniteData<${dataType}>`

  const queryKeyCall = buildInfiniteQueryKeyCall(keyFactoryName, keyEntry, hasQueryParams)

  // Build queryFn: merges pageParam into the params object under the detected param name
  let queryFnBody: string
  if (hasQueryParams) {
    queryFnBody = `({ pageParam }) => ${funcName}({ ...params, ${JSON.stringify(pageParamName)}: pageParam as never })`
  } else {
    queryFnBody = `({ pageParam }) => ${funcName}({ ${JSON.stringify(pageParamName)}: pageParam as never } as never)`
  }

  lines.push(
    ...buildOverloadedHead({
      name: infiniteHookName,
      deprecated,
      typeParam: 'TData',
      typeDefault: infiniteDataType,
      params: (typeArg) => [...leadingParts, optionsPart(typeArg)],
      result: (typeArg) => `UseInfiniteQueryResult<${typeArg}, ${op.errorType}>`,
    })
  )
  lines.push(`  return useInfiniteQuery<${dataType}, ${op.errorType}, TData, QueryKey, unknown>({`)
  lines.push(`    queryKey: ${queryKeyCall},`)
  lines.push(`    queryFn: ${queryFnBody},`)
  lines.push(`    initialPageParam: undefined,`)
  lines.push(`    // Override getNextPageParam in options to enable actual pagination.`)
  lines.push(`    getNextPageParam: () => undefined,`)
  lines.push(`    staleTime: ${staleTime},`)
  lines.push(`    gcTime: ${gcTime},`)
  lines.push(`    ...options,`)
  lines.push(`  })`)
  lines.push(`}`)

  return lines.join('\n')
}

// ── Mutation hook generation ───────────────────────────────────────────────────

interface MutationInvalidateInfo {
  keyFactoryName: string
  detailKeyName: string | undefined
}

/**
 * Computes the `variablesType` and `mutationFnBody` strings for a mutation hook.
 *
 * The client function argument order is: ...pathParams, body?, params?
 * The dispatch is over three boolean flags: pathParam count (0, 1, >1) x hasBody x hasQueryParams.
 */
function buildMutationVars(
  op: OperationMeta,
  paramsArgIndex: number
): { variablesType: string; mutationFnBody: string } {
  const { funcName, pathParams, hasBody, hasQueryParams } = op

  // No path params
  if (pathParams.length === 0) {
    if (!hasBody && !hasQueryParams) {
      return { variablesType: 'void', mutationFnBody: `() => ${funcName}()` }
    }
    if (!hasBody && hasQueryParams) {
      // params-only mutation: fn(params)
      return {
        variablesType: `Parameters<typeof ${funcName}>[0]`,
        mutationFnBody: `(vars) => ${funcName}(vars)`,
      }
    }
    if (hasBody && !hasQueryParams) {
      // body-only mutation: fn(body)
      return {
        variablesType: `Parameters<typeof ${funcName}>[0]`,
        mutationFnBody: `(vars) => ${funcName}(vars)`,
      }
    }
    // body + params: fn(body, params)
    return {
      variablesType: `{ body: Parameters<typeof ${funcName}>[0]; params: Parameters<typeof ${funcName}>[${paramsArgIndex}] }`,
      mutationFnBody: `({ body, params }) => ${funcName}(body, params)`,
    }
  }

  // Exactly one path param
  if (pathParams.length === 1) {
    const param = pathParams[0]!
    if (!hasBody && !hasQueryParams) {
      return {
        variablesType: `Parameters<typeof ${funcName}>[0]`,
        mutationFnBody: `(${param}) => ${funcName}(${param})`,
      }
    }
    if (!hasBody && hasQueryParams) {
      // 1 path param + params only
      return {
        variablesType: `{ ${param}: Parameters<typeof ${funcName}>[0]; params: Parameters<typeof ${funcName}>[${paramsArgIndex}] }`,
        mutationFnBody: `({ ${param}, params }) => ${funcName}(${param}, params)`,
      }
    }
    if (hasBody && !hasQueryParams) {
      return {
        variablesType: `{ ${param}: Parameters<typeof ${funcName}>[0]; body: Parameters<typeof ${funcName}>[1] }`,
        mutationFnBody: `({ ${param}, body }) => ${funcName}(${param}, body)`,
      }
    }
    // 1 path param + body + params
    return {
      variablesType: `{ ${param}: Parameters<typeof ${funcName}>[0]; body: Parameters<typeof ${funcName}>[1]; params: Parameters<typeof ${funcName}>[${paramsArgIndex}] }`,
      mutationFnBody: `({ ${param}, body, params }) => ${funcName}(${param}, body, params)`,
    }
  }

  // Multiple path params. Each path param type is derived from its positional
  // index in the client function so integer params stay number (#300).
  const fields = pathParams.map((p, i) => `${p}: Parameters<typeof ${funcName}>[${i}]`).join('; ')
  if (!hasBody && !hasQueryParams) {
    const destructured = pathParams.join(', ')
    return {
      variablesType: `{ ${fields} }`,
      mutationFnBody: `({ ${destructured} }) => ${funcName}(${destructured})`,
    }
  }
  if (!hasBody && hasQueryParams) {
    // multiple path params + params only
    const destructured = [...pathParams, 'params'].join(', ')
    return {
      variablesType: `{ ${fields}; params: Parameters<typeof ${funcName}>[${paramsArgIndex}] }`,
      mutationFnBody: `({ ${destructured} }) => ${funcName}(${[...pathParams, 'params'].join(', ')})`,
    }
  }
  if (hasBody && !hasQueryParams) {
    // multiple path params + body
    const destructured = [...pathParams, 'body'].join(', ')
    return {
      variablesType: `{ ${fields}; body: Parameters<typeof ${funcName}>[${pathParams.length}] }`,
      mutationFnBody: `({ ${destructured} }) => ${funcName}(${[...pathParams, 'body'].join(', ')})`,
    }
  }
  // multiple path params + body + params
  const destructured = [...pathParams, 'body', 'params'].join(', ')
  return {
    variablesType: `{ ${fields}; body: Parameters<typeof ${funcName}>[${pathParams.length}]; params: Parameters<typeof ${funcName}>[${paramsArgIndex}] }`,
    mutationFnBody: `({ ${destructured} }) => ${funcName}(${[...pathParams, 'body', 'params'].join(', ')})`,
  }
}

/**
 * Emits the auto-invalidation `onSuccess` for a mutation hook. `optionsRef` is
 * the expression holding the caller's options (`options?`, or the optimistic
 * wrapper's `mutationOptions`) whose `onSuccess` is composed inside.
 */
function buildAutoInvalidateOnSuccess(
  op: OperationMeta,
  invalidateInfo: MutationInvalidateInfo,
  optionsRef: string
): string[] {
  const { pathParams, hasBody, hasQueryParams } = op
  const { keyFactoryName, detailKeyName } = invalidateInfo
  const canInvalidateDetail =
    detailKeyName !== undefined &&
    pathParams.length >= 1 &&
    (op.method === 'put' || op.method === 'patch')

  // How to reference the first path param from variables in onSuccess: a lone
  // path param IS the variables value, otherwise it is a property.
  const detailIdRef =
    pathParams.length === 1 && !hasBody && !hasQueryParams
      ? 'variables'
      : `variables.${pathParams[0]}`

  const lines: string[] = []
  lines.push(`    onSuccess: (...args) => {`)
  if (canInvalidateDetail) {
    lines.push(`      const [, variables] = args`)
  }
  lines.push(`      queryClient.invalidateQueries({ queryKey: ${keyFactoryName}.all() })`)
  if (canInvalidateDetail) {
    lines.push(
      `      queryClient.invalidateQueries({ queryKey: ${keyFactoryName}.${detailKeyName}(${detailIdRef}) })`
    )
  }
  lines.push(`      ${optionsRef}.onSuccess?.(...args)`)
  lines.push(`    },`)
  return lines
}

/**
 * The `mutationKey` line of a mutation hook (empty when `mutationKeys` is off). It is the
 * client function name, unique per operation, and precedes the `...options` spread so a
 * caller may still override it.
 */
function buildMutationKeyLines(funcName: string, mutationKeys: boolean): string[] {
  return mutationKeys ? [`    mutationKey: [${JSON.stringify(funcName)}],`] : []
}

function buildMutationHook(
  op: OperationMeta,
  autoInvalidate: boolean,
  invalidateInfo: MutationInvalidateInfo | undefined,
  optimistic = false,
  mutationKeys = false
): string {
  const lines: string[] = []
  const { funcName, hookName, pathParams, hasBody } = op

  // Compute the index of the params argument in the client function signature
  const paramsArgIndex = pathParams.length + (hasBody ? 1 : 0)

  const { variablesType, mutationFnBody } = buildMutationVars(op, paramsArgIndex)
  const dataType = `Awaited<ReturnType<typeof ${funcName}>>`

  // @deprecated JSDoc on deprecated operations
  if (op.deprecated) {
    lines.push(`/** @deprecated */`)
  }
  if (optimistic) {
    // TContext types the caller's own onMutate result; TQueryData is inferred
    // from the optimistic updater's `old` parameter annotation.
    lines.push(`export function ${hookName}<TContext = unknown, TQueryData = unknown>(`)
    lines.push(
      `  options?: Omit<UseMutationOptions<${dataType}, ${op.errorType}, ${variablesType}, TContext>, 'mutationFn'> & { optimistic?: OptimisticUpdate<${variablesType}, TQueryData> },`
    )
  } else {
    lines.push(`export function ${hookName}(`)
    lines.push(
      `  options?: Omit<UseMutationOptions<${dataType}, ${op.errorType}, ${variablesType}>, 'mutationFn'>,`
    )
  }
  lines.push(`) {`)

  const shouldInvalidate = autoInvalidate && invalidateInfo !== undefined
  if (shouldInvalidate || optimistic) {
    lines.push(`  const queryClient = useQueryClient()`)
  }
  if (optimistic) {
    lines.push(`  const mutationOptions = _withOptimisticUpdate(queryClient, options)`)
    lines.push(
      `  return useMutation<${dataType}, ${op.errorType}, ${variablesType}, OptimisticContext<TContext>>({`
    )
  } else {
    lines.push(`  return useMutation<${dataType}, ${op.errorType}, ${variablesType}>({`)
  }
  lines.push(...buildMutationKeyLines(funcName, mutationKeys))
  lines.push(`    mutationFn: ${mutationFnBody},`)
  // Spread options first so caller can override mutationFn-unrelated options (e.g. retry, meta).
  // onSuccess must come AFTER the spread so the auto-invalidation logic always runs —
  // the caller's onSuccess is composed via options?.onSuccess?.(...args) inside.
  lines.push(optimistic ? `    ...mutationOptions,` : `    ...options,`)

  if (shouldInvalidate) {
    lines.push(
      ...buildAutoInvalidateOnSuccess(
        op,
        invalidateInfo,
        optimistic ? 'mutationOptions' : 'options?'
      )
    )
  }

  lines.push(`  })`)
  lines.push(`}`)

  return lines.join('\n')
}

/**
 * Shared optimistic-update helpers, emitted once when `optimisticUpdates` is on.
 *
 * Follows the TanStack Query v5 optimistic-update recipe: onMutate cancels
 * in-flight queries for the key, snapshots the cached value and applies the
 * updater; onError rolls back (or resets an entry that was not cached before);
 * onSettled invalidates the key so the server state wins. The caller's own
 * onMutate / onError / onSuccess / onSettled still run, receiving their own
 * onMutate result as context. Extra callback arguments are forwarded with rest
 * parameters so the helper works across @tanstack/react-query 5.x signatures.
 */
function buildOptimisticHelpers(): string {
  return `/** Optimistic cache update for a generated mutation hook (the \`optimistic\` option). */
export interface OptimisticUpdate<TVariables, TQueryData = unknown> {
  /** Cache entry to update before the request runs; may be derived from the variables. */
  queryKey: QueryKey | ((variables: TVariables) => QueryKey)
  /** Next cache value, from the current one (undefined when not cached) and the variables. */
  updater: (old: TQueryData | undefined, variables: TVariables) => TQueryData | undefined
}

/** Mutation context threaded from onMutate to onError / onSettled by optimistic hooks. */
export interface OptimisticContext<TContext> {
  /** The optimistically updated key, when an \`optimistic\` option was given. */
  queryKey: QueryKey | undefined
  /** Whether the key held data before the optimistic update. */
  hadPrevious: boolean
  /** Snapshot taken before the optimistic update, restored on error. */
  previous: unknown
  /** The caller's own onMutate result. */
  context: TContext | undefined
}

function _withOptimisticUpdate<TData, TError, TVariables, TContext, TQueryData>(
  queryClient: QueryClient,
  options:
    | (Omit<UseMutationOptions<TData, TError, TVariables, TContext>, 'mutationFn'> & {
        optimistic?: OptimisticUpdate<TVariables, TQueryData>
      })
    | undefined,
): Omit<UseMutationOptions<TData, TError, TVariables, OptimisticContext<TContext>>, 'mutationFn'> {
  const { optimistic, onMutate, onError, onSuccess, onSettled, ...rest } = options ?? {}
  return {
    ...rest,
    onMutate: async (variables, ...args) => {
      let queryKey: QueryKey | undefined
      let previous: unknown
      let hadPrevious = false
      if (optimistic !== undefined) {
        const key =
          typeof optimistic.queryKey === 'function'
            ? optimistic.queryKey(variables)
            : optimistic.queryKey
        queryKey = key
        await queryClient.cancelQueries({ queryKey: key })
        previous = queryClient.getQueryData(key)
        hadPrevious = previous !== undefined
        queryClient.setQueryData<TQueryData>(key, (old) => optimistic.updater(old, variables))
      }
      const context = await onMutate?.(variables, ...args)
      return { queryKey, hadPrevious, previous, context }
    },
    onError: (error, variables, result, ...args) => {
      if (result?.queryKey !== undefined) {
        if (result.hadPrevious) {
          queryClient.setQueryData(result.queryKey, result.previous)
        } else {
          void queryClient.resetQueries({ queryKey: result.queryKey, exact: true })
        }
      }
      return onError?.(error, variables, result?.context, ...args)
    },
    onSuccess: (data, variables, result, ...args) =>
      onSuccess?.(data, variables, result.context as TContext, ...args),
    onSettled: (data, error, variables, result, ...args) => {
      if (result?.queryKey !== undefined) {
        void queryClient.invalidateQueries({ queryKey: result.queryKey })
      }
      return onSettled?.(data, error, variables, result?.context, ...args)
    },
  }
}`
}

// ── Main generator ─────────────────────────────────────────────────────────────

// Cognitive complexity is dominated by the two nested for-loops that existed
// before #189; the pagination detection call added here is a single ternary.
// fallow-ignore-next-line complexity
/**
 * Walks all paths in the spec and produces a flat list of OperationMeta records.
 *
 * Name deduplication mirrors the client generator so that funcName values stay in
 * sync with client exports (e.g. getConfig -> getConfig_2, fetch -> fetch_2).
 */
function collectOperations(
  spec: OpenAPIV3_1.Document,
  infiniteQuery: boolean | 'auto' = 'auto',
  errorTypeNames: ReadonlyMap<string, string> = new Map()
): OperationMeta[] {
  const paths = spec.paths as Record<string, Record<string, OperationObject>> | undefined

  // Build the writable-variant map so getBodyInfo can redirect request-body schemas
  // that have readOnly/writeOnly props to their XWritable variant.
  const writableVariantMap = buildWritableVariantMap(spec)

  // Pre-seed with client-internal names so that operation names derived from the spec
  // receive the same numeric suffix that the client generator assigns. This keeps hook
  // imports in sync with client exports (e.g. getConfig -> getConfig_2, fetch -> fetch_2).
  const usedFuncNames = new Set<string>(CLIENT_INTERNAL_NAMES)
  const usedHookNames = new Set<string>()

  const operations: OperationMeta[] = []

  if (paths !== undefined) {
    for (const [path, pathItem] of Object.entries(paths)) {
      for (const method of SUPPORTED_METHODS) {
        const operation = pathItem[method] as OperationObject | undefined
        if (operation === undefined) continue

        // Derive and deduplicate the client function name. Must mirror the dedup
        // logic in openapi-zod-ts/client.ts so the import list stays in sync.
        let funcName: string
        if (operation.operationId !== undefined) {
          funcName = sanitizeOperationId(operation.operationId)
        } else {
          funcName = deriveOperationName(method, path)
        }
        funcName = uniquifyName(funcName, usedFuncNames)

        const hookName = uniquifyName('use' + capitalize(funcName), usedHookNames)
        const pathParams = extractPathParams(path)
        const { hasBody, bodyTypeName } = getBodyInfo(operation, writableVariantMap)
        // Use getParamPresence from openapi-zod-ts — it resolves $ref parameters and
        // merges path-item level parameters, exactly mirroring the client generator's
        // rule: params is present when any query or header param exists; it is required
        // when at least one of those params is required.
        const { hasParams, hasRequiredParams } = getParamPresence(
          pathItem as PathItemObject,
          operation,
          spec
        )
        const hasQueryParams = hasParams
        const hasRequiredQueryParams = hasRequiredParams
        const deprecated = operation.deprecated === true

        // Pagination detection only applies to GET operations
        const { isPaginated, pageParamName } =
          method === 'get'
            ? detectPagination(
                operation,
                pathItem as PathItemObject,
                spec,
                pathParams,
                infiniteQuery
              )
            : { isPaginated: false, pageParamName: undefined }

        operations.push({
          funcName,
          hookName,
          method,
          path,
          pathParams,
          hasBody,
          bodyTypeName,
          hasQueryParams,
          hasRequiredQueryParams,
          deprecated,
          isPaginated,
          pageParamName,
          errorType: errorTypeNames.get(funcName) ?? 'ApiError',
        })
      }
    }
  }

  return operations
}

/** Which @tanstack/react-query exports the generated file uses. */
interface ReactQueryImportNeeds {
  queries: boolean
  useQueries: boolean
  suspense: boolean
  infinite: boolean
  mutations: boolean
  queryClient: boolean
  optimistic: boolean
}

function buildReactQueryImports(needs: ReactQueryImportNeeds): string[] {
  const groups: Array<[boolean, string[]]> = [
    [needs.queries, ['queryOptions', 'useQuery', 'type UseQueryOptions', 'type UseQueryResult']],
    [needs.useQueries, ['useQueries']],
    [
      needs.suspense,
      ['useSuspenseQuery', 'type UseSuspenseQueryOptions', 'type UseSuspenseQueryResult'],
    ],
    [
      needs.infinite,
      [
        'useInfiniteQuery',
        'type UseInfiniteQueryOptions',
        'type UseInfiniteQueryResult',
        'type InfiniteData',
        'type QueryKey',
      ],
    ],
    [needs.mutations, ['useMutation', 'type UseMutationOptions']],
    [needs.queryClient, ['useQueryClient']],
    // The optimistic helpers need QueryKey too; infinite hooks may already import it.
    [
      needs.optimistic,
      needs.infinite ? ['type QueryClient'] : ['type QueryClient', 'type QueryKey'],
    ],
  ]
  return groups.flatMap(([needed, names]) => (needed ? names : []))
}

/** Client imports: every operation function, ApiError, and per-operation error aliases in use. */
function buildClientImports(operations: OperationMeta[]): string[] {
  const funcNames = operations.map((op) => op.funcName).sort()
  const errorAliases = [...new Set(operations.map((op) => op.errorType))]
    .filter((t) => t !== 'ApiError')
    .sort()
    .map((t) => `type ${t}`)
  return [...funcNames, 'type ApiError', ...errorAliases]
}

export function generateHooks(
  spec: OpenAPIV3_1.Document,
  options: HookGenOptions
): { filename: string; content: string } {
  const {
    staleTime,
    gcTime,
    suspense = false,
    autoInvalidate = false,
    infiniteQuery = 'auto',
    typedErrors = false,
    queries = false,
    optimisticUpdates = false,
    mutationKeys = false,
  } = options

  // Collect all operations (metadata extraction separated from string emission)
  const errorTypeNames = typedErrors ? buildOperationErrorTypeNames(spec) : undefined
  const operations = collectOperations(spec, infiniteQuery, errorTypeNames)

  // Separate GET vs mutation operations
  const getOps = operations.filter((op) => op.method === 'get')
  const mutationOps = operations.filter((op) => op.method !== 'get')

  // Group GET ops by resource for key factories
  const resourceToGetOps = new Map<string, OperationMeta[]>()
  for (const op of getOps) {
    const resource = primaryResource(op.path)
    const existing = resourceToGetOps.get(resource) ?? []
    existing.push(op)
    resourceToGetOps.set(resource, existing)
  }

  // Build key factories and track which key factory + entry each GET op uses
  const opToKeyInfo = new Map<string, { factoryName: string; keyEntry: KeyEntry }>()
  const keyFactoryBlocks: string[] = []

  for (const [resource, ops] of resourceToGetOps.entries()) {
    const factoryName = `${toKeyFactoryName(resource)}Keys`

    // Determine entry keys — list vs detail, or operationId-derived if ambiguous
    const listOps = ops.filter((op) => op.pathParams.length === 0)
    const detailOps = ops.filter((op) => op.pathParams.length > 0)

    const entries: KeyEntry[] = []

    if (listOps.length === 1) {
      const op = listOps[0]!
      const entry: KeyEntry = {
        key: 'list',
        funcName: op.funcName,
        pathParams: [],
        hasQueryParams: op.hasQueryParams,
        hasRequiredQueryParams: op.hasRequiredQueryParams,
      }
      entries.push(entry)
      opToKeyInfo.set(op.funcName, { factoryName, keyEntry: entry })
    } else if (listOps.length > 1) {
      for (const op of listOps) {
        const entry: KeyEntry = {
          key: op.funcName,
          funcName: op.funcName,
          pathParams: [],
          hasQueryParams: op.hasQueryParams,
          hasRequiredQueryParams: op.hasRequiredQueryParams,
        }
        entries.push(entry)
        opToKeyInfo.set(op.funcName, { factoryName, keyEntry: entry })
      }
    }

    if (detailOps.length === 1) {
      const op = detailOps[0]!
      const entry: KeyEntry = {
        key: 'detail',
        funcName: op.funcName,
        pathParams: op.pathParams,
        hasQueryParams: op.hasQueryParams,
        hasRequiredQueryParams: op.hasRequiredQueryParams,
      }
      entries.push(entry)
      opToKeyInfo.set(op.funcName, { factoryName, keyEntry: entry })
    } else if (detailOps.length > 1) {
      for (const op of detailOps) {
        const entry: KeyEntry = {
          key: op.funcName,
          funcName: op.funcName,
          pathParams: op.pathParams,
          hasQueryParams: op.hasQueryParams,
          hasRequiredQueryParams: op.hasRequiredQueryParams,
        }
        entries.push(entry)
        opToKeyInfo.set(op.funcName, { factoryName, keyEntry: entry })
      }
    }

    keyFactoryBlocks.push(buildKeyFactory(resource, entries))
  }

  // Build queryOptions factories and query hooks (and suspense/infinite variants if enabled)
  const queryOptionsBlocks: string[] = []
  const queryHookBlocks: string[] = []
  let needsUseInfiniteQuery = false
  let needsUseQueries = false
  // useXxxQueries names must not collide with any operation's own hook name.
  const usedHookNames = new Set(operations.map((op) => op.hookName))
  for (const op of getOps) {
    const info = opToKeyInfo.get(op.funcName)
    if (info === undefined) continue
    const { factoryName, keyEntry } = info
    const resource = primaryResource(op.path)
    const resourceOverride = options.overrides?.[resource]
    const effectiveStaleTime = resourceOverride?.staleTime ?? staleTime
    const effectiveGcTime = resourceOverride?.gcTime ?? gcTime
    queryOptionsBlocks.push(
      buildQueryOptionsFactory(op, factoryName, keyEntry, effectiveStaleTime, effectiveGcTime)
    )
    queryHookBlocks.push(
      buildQueryHook(op, factoryName, keyEntry, effectiveStaleTime, effectiveGcTime)
    )
    if (suspense) {
      queryHookBlocks.push(
        buildSuspenseQueryHook(op, factoryName, keyEntry, effectiveStaleTime, effectiveGcTime)
      )
    }
    if (queries) {
      const queriesHookName = uniquifyName(`${op.hookName}Queries`, usedHookNames)
      const queriesHook = buildQueriesHook(op, queriesHookName)
      if (queriesHook !== undefined) {
        needsUseQueries = true
        queryHookBlocks.push(queriesHook)
      }
    }
    if (op.isPaginated && op.pageParamName !== undefined) {
      needsUseInfiniteQuery = true
      queryHookBlocks.push(
        buildInfiniteQueryHook(
          op,
          factoryName,
          keyEntry,
          op.pageParamName,
          effectiveStaleTime,
          effectiveGcTime
        )
      )
    }
  }

  // Build resource → detailKeyName map for auto-invalidate
  // detailKeyName is 'detail' when exactly one detail op exists (canonical name),
  // or undefined when zero or multiple detail ops exist (ambiguous — skip detail invalidation)
  const resourceDetailKeyName = new Map<string, string | undefined>()
  for (const [resource, ops] of resourceToGetOps.entries()) {
    const detailOps = ops.filter((op) => op.pathParams.length > 0)
    resourceDetailKeyName.set(resource, detailOps.length === 1 ? 'detail' : undefined)
  }

  // Build mutation hooks
  const mutationHookBlocks: string[] = []
  for (const op of mutationOps) {
    let invalidateInfo: MutationInvalidateInfo | undefined
    if (autoInvalidate) {
      const resource = primaryResource(op.path)
      // Only invalidate if a key factory exists for this resource (i.e. it has at least one GET op).
      // A mutation-only resource has no key factory — emitting invalidateQueries against it would
      // reference an undefined variable and crash at runtime.
      if (resourceToGetOps.has(resource)) {
        const keyFactoryName = `${toKeyFactoryName(resource)}Keys`
        const detailKeyName = resourceDetailKeyName.get(resource)
        invalidateInfo = { keyFactoryName, detailKeyName }
      }
    }
    mutationHookBlocks.push(
      buildMutationHook(op, autoInvalidate, invalidateInfo, optimisticUpdates, mutationKeys)
    )
  }

  // Determine which react-query exports to import
  const hasQueries = getOps.length > 0
  const hasMutations = mutationOps.length > 0
  const needsOptimistic = optimisticUpdates && hasMutations
  const rqImports = buildReactQueryImports({
    queries: hasQueries,
    useQueries: needsUseQueries,
    suspense: suspense && hasQueries,
    infinite: needsUseInfiniteQuery,
    mutations: hasMutations,
    queryClient: (autoInvalidate || optimisticUpdates) && hasMutations,
    optimistic: needsOptimistic,
  })

  // Build file content
  const lines: string[] = []
  lines.push('// This file is auto-generated by @codewithagents/openapi-react-query — do not edit')
  lines.push('')
  if (rqImports.length > 0) {
    lines.push(`import { ${rqImports.join(', ')} } from '@tanstack/react-query'`)
  }
  lines.push(`import { ${buildClientImports(operations).join(', ')} } from './client.js'`)
  lines.push('')

  if (keyFactoryBlocks.length > 0) {
    lines.push('// ── Query key factories ──────────────────────────────────────')
    lines.push('')
    lines.push(keyFactoryBlocks.join('\n\n'))
    lines.push('')
  }

  if (queryOptionsBlocks.length > 0) {
    lines.push('// ── Query options factories ──────────────────────────────────')
    lines.push('')
    lines.push(queryOptionsBlocks.join('\n\n'))
    lines.push('')
  }

  if (queryHookBlocks.length > 0) {
    lines.push('// ── Queries ──────────────────────────────────────────────────')
    lines.push('')
    lines.push(queryHookBlocks.join('\n\n'))
    lines.push('')
  }

  if (mutationHookBlocks.length > 0) {
    lines.push('// ── Mutations ────────────────────────────────────────────────')
    lines.push('')
    if (needsOptimistic) {
      lines.push(buildOptimisticHelpers())
      lines.push('')
    }
    lines.push(mutationHookBlocks.join('\n\n'))
    lines.push('')
  }

  return {
    filename: 'hooks.ts',
    content: lines.join('\n'),
  }
}
