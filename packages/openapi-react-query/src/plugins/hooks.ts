import type { OpenAPIV3_1 } from 'openapi-types'
import {
  sanitizeOperationId,
  clientOperations,
  type ClientMethod,
  uniquifyName,
  buildWritableVariantMap,
  resolveBodyRefToWritableName,
  collectResponseStreams,
  getParamPresence,
  getQueryParamKeys,
  buildOperationErrorTypeNames,
} from 'openapi-zod-ts'

type OperationObject = OpenAPIV3_1.OperationObject
type ReferenceObject = OpenAPIV3_1.ReferenceObject
type PathItemObject = OpenAPIV3_1.PathItemObject

export interface HookGenOptions {
  staleTime: number
  gcTime: number
  suspense?: boolean
  overrides?: Record<string, { staleTime: number; gcTime: number }>
  autoInvalidate?: boolean
  /**
   * Operation ids of mutations whose hooks get no auto-invalidation: a read sent as POST, or a
   * write whose refetch would have a side effect on the server. An operation without an
   * `operationId` is listed by its client function name. Throws for an id that names no mutation,
   * also when `autoInvalidate` is off and the list changes nothing. Default: none.
   */
  skipInvalidate?: readonly string[]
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
  /**
   * Module specifier the hooks import `useMutation` from instead of `@tanstack/react-query`,
   * written as given. The module's `useMutation` takes the library's type parameters
   * (`TData, TError, TVariables`, and `TContext` with `optimisticUpdates`), options and result;
   * everything else, the types included, still comes from the library. Default: the library.
   */
  useMutationImport?: string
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

function extractPathParams(path: string): string[] {
  const matches = path.match(/\{([^}]+)\}/g)
  if (matches === null) return []
  return matches.map((m) => sanitizeOperationId(m.slice(1, -1)))
}

/** Extract primary resource name from path (first static segment after stripping API prefix) */
export function primaryResource(path: string): string {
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
  /** The spec's `operationId`, or the client function name when the operation has none. */
  operationId: string
  clientName: string
  funcName: string
  hookName: string
  method: ClientMethod
  path: string
  pathParams: string[]
  hasBody: boolean
  bodyTypeName: string | undefined
  hasQueryParams: boolean
  hasRequiredQueryParams: boolean
  deprecated: boolean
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

function paginationKey(keys: ReadonlyMap<string, string>, forced: boolean): string | undefined {
  const names = [...keys.keys()]
  const match = names.find((name) => PAGINATION_PARAM_NAMES.has(name))
  const wireName = match ?? (forced ? names[0] : undefined)
  return wireName === undefined ? undefined : keys.get(wireName)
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
 * Returns the client property for pageParam, or undefined to skip the hook.
 */
function detectPagination(
  operation: OperationObject,
  pathItem: PathItemObject,
  spec: OpenAPIV3_1.Document,
  pathParams: string[],
  infiniteQuery: boolean | 'auto'
): string | undefined {
  const xInfinite = (operation as Record<string, unknown>)['x-infinite']
  if (xInfinite === false) return undefined
  if (xInfinite !== true && (pathParams.length > 0 || infiniteQuery === false)) return undefined

  // Detect pagination on the wire, but inject into the client-facing property.
  const keys = getQueryParamKeys(pathItem, operation, spec)
  const key = paginationKey(keys, xInfinite === true || infiniteQuery === true)
  if (key === undefined && xInfinite === true) {
    const opId = operation.operationId ?? '(unknown operationId)'
    console.warn(
      `[openapi-react-query] x-infinite: true on "${opId}" but no query params were found. ` +
        `No useXxxInfinite hook will be emitted. ` +
        `Add at least one query parameter to the operation or remove x-infinite.`
    )
  }
  return key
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

function buildKeyEntry(resource: string, entry: KeyEntry): string {
  const names = [...entry.pathParams]
  const args = names.map((name, i) => `${name}: Parameters<typeof ${entry.funcName}>[${i}]`)
  if (entry.hasQueryParams) {
    const token = entry.hasRequiredQueryParams ? 'params' : 'params?'
    args.push(`${token}: Parameters<typeof ${entry.funcName}>[${names.length}]`)
    names.push('params')
  }
  // Only the canonical detail key omits the operation segment. Annotate
  // parameterized tuples explicitly for isolated declaration emit.
  const prefix = [JSON.stringify(resource)]
  if (entry.pathParams.length === 0 || entry.key !== 'detail') prefix.push(`'${entry.key}'`)
  const types = [...prefix, ...names.map((name) => `typeof ${name}`)]
  const result = names.length ? `: readonly [${types.join(', ')}]` : ''
  return `  ${entry.key}: (${args.join(', ')})${result} =>${result ? '\n    ' : ' '}[${[...prefix, ...names].join(', ')}] as const,`
}

function buildKeyFactory(resource: string, entries: KeyEntry[]): string {
  const factoryName = `${toKeyFactoryName(resource)}Keys`
  const lines: string[] = []
  lines.push(`export const ${factoryName} = {`)
  lines.push(`  all: () => [${JSON.stringify(resource)}] as const,`)

  for (const entry of entries) {
    lines.push(buildKeyEntry(resource, entry))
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
  params: (typeArg: string, genericOverload: boolean) => string[]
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
    lines.push(`  ${fn.params(typeArg, typeParams !== '' && end === '').join(',\n  ')},`)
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
  // TanStack 5.0 splits the defined/undefined initialData overloads. Hide
  // the optional field from overload resolution, not from the runtime spread.
  const spread =
    call.callee === 'queryOptions'
      ? "...options as Omit<NonNullable<typeof options>, 'initialData'>"
      : '...options'
  lines.push(`    ${spread},`)
  if (call.enabledExpr !== undefined) lines.push(`    enabled: ${call.enabledExpr},`)
  lines.push(`  })`, `}`)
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
  const factoryName = queryOptionsFuncName(op.clientName)
  const implName = `_${factoryName}`
  const delegateArgs = [...op.pathParams, ...(keyEntry.hasQueryParams ? ['params'] : []), 'options']

  // The queryOptions result type is whichever `queryOptions` overload TanStack
  // resolves, which differs between 5.x releases and cannot be named here. The
  // private generic function returns it; the exported overloads borrow its
  // return type, at the type argument or at the default.
  return [
    `function ${implName}<TData = ${dataType}>(`,
    `  ${[...leadingParts, buildQueryOptionsParam(op, 'UseQueryOptions', 'TData')].join(',\n  ')},`,
    `): _FactoryOptions<${dataType}, ${op.errorType}, TData> {`,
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
  hookName: string,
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
      name: hookName,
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
      params: (typeArg, requiresCombine) => [
        `paramsList: ReadonlyArray<${entryType}>`,
        `options${requiresCombine ? ': undefined |' : '?:'} Omit<UseQueryOptions<${dataType}, ${op.errorType}>, 'queryKey' | 'queryFn'>`,
        `combine${requiresCombine ? '' : '?'}: (results: ${resultType}) => ${typeArg}`,
      ],
      result: (typeArg) => typeArg,
      implementationResult: 'TCombinedResult',
    })
  )
  lines.push(`  return useQueries({`)
  lines.push(
    `    queries: paramsList.map((${mapArg}) => ${queryOptionsFuncName(op.clientName)}(${argNames.join(', ')}, options)),`
  )
  lines.push(`    combine,`)
  lines.push(`  })`)
  lines.push(`}`)
  return lines.join('\n')
}

// ── Infinite query hook generation ────────────────────────────────────────────

function clientIdentifier(name: string): string {
  if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)) throw new Error('Invalid client identifier')
  return name
}

/**
 * Builds a `useXxxInfinite` hook for a paginated list operation.
 *
 * The hook:
 * - Is named `use${capitalize(funcName)}Infinite` (mirrors useSuspense* suffix).
 * - Accepts all params as the regular list hook (path params are none for list ops).
 * - Injects `pageParam` from React Query into the client call.
 * - Provides default `initialPageParam: undefined` and a placeholder
 *   `getNextPageParam: () => undefined`; these fields are omitted from the public options.
 */
function buildInfiniteQueryHook(
  infiniteHookName: string,
  op: OperationMeta,
  keyFactoryName: string,
  keyEntry: KeyEntry,
  pageParamName: string,
  staleTime: number,
  gcTime: number
): string {
  const lines: string[] = []
  const { funcName, pathParams, deprecated } = op
  const dataType = queryDataType(funcName)

  const leadingParts = buildQueryParams(op, keyEntry, false)
  // v5.0 had an extra TQueryData before QueryKey; rely on the shared defaults.
  const optionsPart = (typeArg: string) =>
    `options?: Omit<UseInfiniteQueryOptions<${dataType}, ${op.errorType}, ${typeArg}>, 'queryKey' | 'queryFn' | 'getNextPageParam' | 'initialPageParam'>`
  const infiniteDataType = `InfiniteData<${dataType}>`

  const key = buildQueryKeyCall(keyFactoryName, keyEntry, pathParams, true, false)
  const queryKeyCall = `[...${key}, 'infinite']`
  // The initial request has no pageParam. Preserve the caller's value then,
  // and override only when TanStack supplies a page (including zero).
  // A path parameter or even the client function can itself be named pageParam.
  const pageValue = uniquifyName('pageParam', new Set([funcName, ...pathParams]))
  const binding = pageValue === 'pageParam' ? pageValue : `pageParam: ${pageValue}`
  const page = `${pageValue} === undefined ? params : { ...params, ${JSON.stringify(pageParamName)}: ${pageValue} as never }`
  // Keep identifier positions distinct from the JSON-quoted property above.
  const args = pathParams.map(clientIdentifier)
  args.push(page)
  const queryFnBody = `({ ${binding} }) => ${clientIdentifier(funcName)}(${args.join(', ')})`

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
  lines.push(`    // No next page is inferred; this hook fetches only the initial page.`)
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
  /** The resource's only detail GET, or undefined when it has none or several (no `detail` key). */
  detailOp: OperationMeta | undefined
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
 * What a mutation invalidates on success. Undefined for a resource without a GET operation: it has
 * no key factory, so an invalidateQueries call would reference an undefined variable.
 */
function findInvalidateInfo(
  op: OperationMeta,
  resourceToGetOps: ReadonlyMap<string, OperationMeta[]>
): MutationInvalidateInfo | undefined {
  const resource = primaryResource(op.path)
  const getOps = resourceToGetOps.get(resource)
  if (getOps === undefined) return undefined
  const detailOps = getOps.filter((getOp) => getOp.pathParams.length > 0)
  return {
    keyFactoryName: `${toKeyFactoryName(resource)}Keys`,
    detailOp: detailOps.length === 1 ? detailOps[0] : undefined,
  }
}

/** Fails on a listed id without a mutation hook, so a renamed operation is noticed. */
function assertNamesMutations(operationIds: readonly string[], mutationOps: OperationMeta[]): void {
  const known = new Set(mutationOps.map((op) => op.operationId))
  const unknown = operationIds.filter((id) => !known.has(id))
  if (unknown.length === 0) return
  throw new Error(
    `"skip_invalidate" names no mutation in the spec: ${unknown.map((id) => JSON.stringify(id)).join(', ')}. ` +
      `List the operationId of a POST, PUT, PATCH or DELETE operation.`
  )
}

/**
 * The query key a PUT / PATCH invalidates for the id it wrote. A detail factory that needs more
 * than that id (a required `params`, a second path param) cannot be called from the mutation's
 * variables, so the key is the prefix that every detail of the id starts with.
 */
function buildDetailInvalidationKey(
  keyFactoryName: string,
  detailOp: OperationMeta,
  idRef: string
): string {
  const takesOnlyTheId = detailOp.pathParams.length === 1 && !detailOp.hasRequiredQueryParams
  return takesOnlyTheId
    ? `${keyFactoryName}.detail(${idRef})`
    : `[...${keyFactoryName}.all(), ${idRef}]`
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
  const { keyFactoryName } = invalidateInfo
  const updatesOneEntry = pathParams.length >= 1 && (op.method === 'put' || op.method === 'patch')
  const detailOp = updatesOneEntry ? invalidateInfo.detailOp : undefined

  // How to reference the first path param from variables in onSuccess: a lone
  // path param IS the variables value, otherwise it is a property.
  const detailIdRef =
    pathParams.length === 1 && !hasBody && !hasQueryParams
      ? 'variables'
      : `variables.${pathParams[0]}`

  const lines: string[] = []
  lines.push(`    onSuccess: (...args) => {`)
  if (detailOp !== undefined) {
    lines.push(`      const [, variables] = args`)
  }
  lines.push(`      queryClient.invalidateQueries({ queryKey: ${keyFactoryName}.all() })`)
  if (detailOp !== undefined) {
    const detailKey = buildDetailInvalidationKey(keyFactoryName, detailOp, detailIdRef)
    lines.push(`      queryClient.invalidateQueries({ queryKey: ${detailKey} })`)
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
  const context = optimistic ? ', OptimisticContext<TContext>' : ''
  const typeArgs = `${dataType}, ${op.errorType}, ${variablesType}${context}`
  lines.push(`): UseMutationResult<${typeArgs}> {`)

  if (invalidateInfo !== undefined || optimistic) {
    lines.push(`  const queryClient = useQueryClient()`)
  }
  if (optimistic) {
    lines.push(`  const mutationOptions = _withOptimisticUpdate(queryClient, options)`)
  }
  lines.push(`  return useMutation<${typeArgs}>({`)
  lines.push(...buildMutationKeyLines(op.clientName, mutationKeys))
  lines.push(`    mutationFn: ${mutationFnBody},`)
  // Spread options first so caller can override mutationFn-unrelated options (e.g. retry, meta).
  // onSuccess must come AFTER the spread so the auto-invalidation logic always runs —
  // the caller's onSuccess is composed via options?.onSuccess?.(...args) inside.
  lines.push(optimistic ? `    ...mutationOptions,` : `    ...options,`)

  if (invalidateInfo !== undefined) {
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
      onSuccess?.(data, variables, result?.context as TContext, ...args),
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

/**
 * The client operations that get a hook: a streaming-only operation has no cache entry. Skipped
 * after the client has named them, so every other operation keeps its client name.
 */
export function* hookOperations(spec: OpenAPIV3_1.Document) {
  const streams = collectResponseStreams(spec)
  for (const operation of clientOperations(spec)) {
    if (!streams.get(operation.path, operation.method)) yield operation
  }
}

function collectOperations(
  spec: OpenAPIV3_1.Document,
  infiniteQuery: boolean | 'auto' = 'auto',
  errorTypeNames: ReadonlyMap<string, string> = new Map()
): OperationMeta[] {
  const writableVariantMap = buildWritableVariantMap(spec)
  const operations: OperationMeta[] = []

  for (const { path, pathItem, method, operation, funcName } of hookOperations(spec)) {
    const hookName = 'use' + capitalize(funcName)
    const pathParams = extractPathParams(path)
    const { hasBody, bodyTypeName } = getBodyInfo(operation, writableVariantMap)
    // Use getParamPresence from openapi-zod-ts — it resolves $ref parameters and
    // merges path-item level parameters, exactly mirroring the client generator's
    // rule: params is present when any query or header param exists; it is required
    // when at least one of those params is required.
    const { hasParams, hasRequiredParams } = getParamPresence(pathItem, operation, spec)
    const hasQueryParams = hasParams
    const hasRequiredQueryParams = hasRequiredParams
    const deprecated = operation.deprecated === true

    // Pagination detection only applies to GET operations
    const pageParamName =
      method === 'get'
        ? detectPagination(operation, pathItem, spec, pathParams, infiniteQuery)
        : undefined

    operations.push({
      operationId: operation.operationId ?? funcName,
      clientName: funcName,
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
      pageParamName,
      errorType: errorTypeNames.get(funcName) ?? 'ApiError',
    })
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
    [needs.mutations, ['useMutation', 'type UseMutationOptions', 'type UseMutationResult']],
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
  const funcNames = operations
    .map(({ clientName, funcName }) =>
      clientName === funcName ? funcName : `${clientName} as ${funcName}`
    )
    .sort()
  const errorAliases = [...new Set(operations.map((op) => op.errorType))]
    .filter((t) => t !== 'ApiError')
    .sort()
    .map((t) => `type ${t}`)
  return [...funcNames, 'type ApiError', ...errorAliases]
}

function hookFileHeader(
  operations: OperationMeta[],
  rqImports: string[],
  useMutationImport: string | undefined
): string[] {
  const lines: string[] = []
  const ownUseMutation = useMutationImport !== undefined && rqImports.includes('useMutation')
  const libraryImports = ownUseMutation
    ? rqImports.filter((name) => name !== 'useMutation')
    : rqImports
  lines.push('// This file is auto-generated by @codewithagents/openapi-react-query — do not edit')
  lines.push('')
  if (libraryImports.length > 0) {
    lines.push(`import { ${libraryImports.join(', ')} } from '@tanstack/react-query'`)
  }
  if (ownUseMutation) {
    lines.push(`import { useMutation } from ${JSON.stringify(useMutationImport)}`)
  }
  if (operations.length > 0) {
    lines.push(`import { ${buildClientImports(operations).join(', ')} } from './client.js'`)
  } else {
    lines.push('export {}')
  }
  lines.push('')
  return lines
}

function allocateHookNames(operations: OperationMeta[], rqImports: string[]): Set<string> {
  // Keep the client export stable even when its local binding would shadow
  // a TanStack import. Allocate all primary hooks before their variants.
  const reserved = new Set(rqImports)
  for (const op of operations) {
    if (op.method === 'get') reserved.add(queryOptionsFuncName(op.clientName))
  }
  const usedHookNames = new Set([...reserved, ...operations.map((op) => op.clientName)])
  for (const op of operations) {
    if (reserved.has(op.clientName)) {
      op.funcName = uniquifyName(`_${op.clientName}Client`, usedHookNames)
    }
    op.hookName = uniquifyName(op.hookName, usedHookNames)
  }

  return usedHookNames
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
    skipInvalidate = [],
    infiniteQuery = 'auto',
    typedErrors = false,
    queries = false,
    optimisticUpdates = false,
    mutationKeys = false,
    useMutationImport,
  } = options

  // Collect all operations (metadata extraction separated from string emission)
  const errorTypeNames = typedErrors ? buildOperationErrorTypeNames(spec) : undefined
  const operations = collectOperations(spec, infiniteQuery, errorTypeNames)

  // Separate GET vs mutation operations
  const getOps = operations.filter((op) => op.method === 'get')
  const mutationOps = operations.filter((op) => op.method !== 'get')
  assertNamesMutations(skipInvalidate, mutationOps)

  // Group GET ops by resource for key factories
  const resourceToGetOps = new Map<string, OperationMeta[]>()
  for (const op of getOps) {
    const resource = primaryResource(op.path)
    const existing = resourceToGetOps.get(resource) ?? []
    existing.push(op)
    resourceToGetOps.set(resource, existing)
  }

  // The mutations that invalidate their resource on success
  const invalidations = new Map<OperationMeta, MutationInvalidateInfo>()
  for (const op of autoInvalidate ? mutationOps : []) {
    if (skipInvalidate.includes(op.operationId)) continue
    const info = findInvalidateInfo(op, resourceToGetOps)
    if (info !== undefined) invalidations.set(op, info)
  }

  // Determine which react-query exports to import
  const hasQueries = getOps.length > 0
  const hasMutations = mutationOps.length > 0
  const needsOptimistic = optimisticUpdates && hasMutations
  const rqImports = buildReactQueryImports({
    queries: hasQueries,
    useQueries: queries && getOps.some((op) => op.hasQueryParams || op.pathParams.length > 0),
    suspense: suspense && hasQueries,
    infinite: getOps.some((op) => op.pageParamName !== undefined),
    mutations: hasMutations,
    queryClient: invalidations.size > 0 || needsOptimistic,
    optimistic: needsOptimistic,
  })

  const usedHookNames = allocateHookNames(operations, rqImports)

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
          key: op.clientName,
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
          key: op.clientName,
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
        buildSuspenseQueryHook(
          uniquifyName(`useSuspense${capitalize(op.clientName)}`, usedHookNames),
          op,
          factoryName,
          keyEntry,
          effectiveStaleTime,
          effectiveGcTime
        )
      )
    }
    if (queries) {
      const queriesHookName = uniquifyName(`${op.hookName}Queries`, usedHookNames)
      const queriesHook = buildQueriesHook(op, queriesHookName)
      if (queriesHook !== undefined) {
        queryHookBlocks.push(queriesHook)
      }
    }
    if (op.pageParamName !== undefined) {
      queryHookBlocks.push(
        buildInfiniteQueryHook(
          uniquifyName(`use${capitalize(op.clientName)}Infinite`, usedHookNames),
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

  // Build mutation hooks
  const mutationHookBlocks = mutationOps.map((op) =>
    buildMutationHook(op, invalidations.get(op), optimisticUpdates, mutationKeys)
  )

  const lines = hookFileHeader(operations, rqImports, useMutationImport)
  if (keyFactoryBlocks.length > 0) {
    lines.push('// ── Query key factories ──────────────────────────────────────')
    lines.push('')
    lines.push(keyFactoryBlocks.join('\n\n'))
    lines.push('')
  }

  if (queryOptionsBlocks.length > 0) {
    lines.push('// ── Query options factories ──────────────────────────────────')
    lines.push('')
    lines.push(
      `// TanStack v5 added a middle overload for options without skipToken.
// Preserve its tagged key and exact result without importing version-specific types.
type _FactoryOptions<Q, E, D> = typeof queryOptions<Q, E, D> extends {
  (options: infer B): infer S
  (options: infer C): infer T
} ? Omit<UseQueryOptions<Q, E, D>, 'queryFn'> extends B ? S
  : Omit<UseQueryOptions<Q, E, D>, 'queryFn'> extends C ? T
  : UseQueryOptions<Q, E, D> & Pick<ReturnType<typeof queryOptions<Q, E, D>>, 'queryKey'>
  : never`,
      ''
    )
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
