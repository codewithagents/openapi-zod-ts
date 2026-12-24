# openapi-react-query

Published as `@codewithagents/openapi-react-query`.

Generate typed React Query v5 hooks (`useQuery`, `useMutation`, key factories) from OpenAPI 3.x specs. 3.1.x is the primary target (including 3.1.1); 3.0.x is supported in practice (8 of the 13 showcase specs are 3.0.x and all compile under `tsc --strict`).

## What it generates (`hooks.ts`)
- **Key factories** per primary resource: `all()`, `list(params)`, `detail(id)`
- **`useQuery` hooks** for GET operations
- **`useMutation` hooks** for POST/PUT/PATCH/DELETE
- Types fully derived from the generated client, no duplication:
  - `Awaited<ReturnType<typeof fn>>` for data type
  - `Parameters<typeof fn>[N]` for variables type

## Dependencies
- **Runtime dep**: `openapi-zod-ts` (uses `parseSpec`); these hooks consume the client output that `openapi-zod-ts` emits
- **Peer dep**: `@tanstack/react-query ^5`
- Build order matters: build `openapi-zod-ts` first, then this package: `pnpm --filter openapi-zod-ts build`

## Config
Default: `openapi-react-query.config.json` in CWD. Fields:
- `input_openapi` (required): path to OpenAPI 3.x spec
- `output` (required): directory to write generated files
- `stale_time?`: staleTime in ms for all useQuery hooks (default: 0)
- `gc_time?`: gcTime in ms for all useQuery hooks (default: 300000)
- `suspense?`: when true, generates `useSuspense*` variants alongside each `useQuery` hook (default: false)
- `overrides?`: per-resource cache timing overrides; key is resource name, value is `{ stale_time?, gc_time? }`
- `auto_invalidate?`: when true, mutation hooks auto-invalidate related resource queries on success (default: false)
- `skip_invalidate?`: operation ids (as the spec writes them, or the client function name of an operation without one) whose mutation hooks get no auto-invalidation; an id that names no mutation throws, also with `auto_invalidate` off (default: none)
- `infinite_query?`: `boolean | 'auto'`, controls `useXxxInfinite` generation (default: `'auto'`)
- `typed_errors?`: when true, hooks type TError as the client's per-operation alias (`GetPetError`, from `buildOperationErrorTypeNames`) instead of bare `ApiError` (default: false; opt-in because narrowing to documented statuses breaks `error.status === <undocumented>` comparisons)
- `queries?`: when true, emits `useXxxQueries(paramsList, options?, combine?)` (a `useQueries` wrapper over the queryOptions factory) per GET op with parameters (default: false)
- `optimistic_updates?`: when true, mutation hooks take `<TContext, TQueryData>` generics and an `optimistic?: { queryKey, updater }` option, routed through a once-emitted `_withOptimisticUpdate` helper (default: false)
- `mutation_keys?`: when true, every mutation hook sets `mutationKey: ["<funcName>"]` (the client function name) on the line before `mutationFn`; the `...options` spread follows so a caller may override it (default: false)
- `use_mutation_import?`: module specifier `useMutation` is imported from instead of `@tanstack/react-query`, written into `hooks.ts` as given (relative to `output`); types and every other import stay with the library, and `useMutation` stays a reserved hook name
- `query_key_roots?`: when true, also writes `query-key-roots.ts` with the sorted first segment of every key factory as `queryKeyRoots` (default: false); its own import-free file, so a server or a test can read it without loading React Query, and the constant cannot collide with an operation imported into `hooks.ts`

`--config <path>` resolves relative paths from config file's directory (same pattern as openapi-zod-ts).

## Key non-obvious decisions
- **Every query hook / factory has a `TData` generic** defaulting to `Awaited<ReturnType<typeof fn>>` (`InfiniteData<...>` for infinite hooks), so `select` changes the `data` type. Mutations have no `TData`; with `optimistic_updates` they take `<TContext, TQueryData>` instead.
- **A generic query hook or factory must end in its non-generic default signature.** `ReturnType` / `Parameters` read the last signature with type parameters erased to `unknown`, so a lone `fn<TData = Data>` types `data` as `unknown` for every `ReturnType<typeof useX>` wrapper. Query, suspense, infinite and `useXxxQueries` hooks (`buildOverloadedHead`) are an overload list: generic first, default last, then the implementation. The generic signature returns its result under `NoInfer` (`UseQueryResult<NoInfer<TData>, E>`), so a result annotation is not an inference site for `TData`: without it `const r: UseQueryResult<string, E> = useGetTask(id)` compiles while `data` is a Task. Factories are the same list typed `ReturnType<typeof _xQueryOptions<T>>` over a private generic `_xQueryOptions` (the `queryOptions` result type cannot be named across TanStack 5.x); keep them `export function`s, as an exported `const` changes `.name`, hits the TDZ in an ESM import cycle and routes CommonJS calls through `exports`. The generic optimistic mutation hooks (`<TContext = unknown, TQueryData = unknown>`) have one signature: `ReturnType` reads the `unknown` defaults. Guarded by `packages/integration/src/consumer-simulation*.ts`, run by `pnpm --filter @codewithagents/integration run lint`.
- **`@deprecated` goes on every declaration of an overload list, the implementation included**: TypeScript flags a symbol (an import, a bare reference) only when all of its declarations carry the tag.
- **Multiple detail ops produce an operation-name key segment**: when a resource has >1 GET with path params (e.g. `/items/{id}` and `/items/{id}/usage`), each key includes the operation name to prevent cache collisions: `['items', 'getItemById', id]` vs `['items', 'getItemUsage', id]`. Single detail ops keep the canonical `['resource', id]` shape.
- **A PUT / PATCH calls `keys.detail(id)` only when the id is the factory's one required argument** (`buildDetailInvalidationKey`). A required `params` or a second path param makes that call a type error, so the key is the prefix `[...keys.all(), id]`, which matches every detail of the id.
- **`...options` spread before `onSuccess` in auto-invalidate hooks**, so the generated `onSuccess` (which calls `queryClient.invalidateQueries`) always wins; the caller's `onSuccess` is composed inside via `options?.onSuccess?.(...args)`.

## Test / build
```
pnpm test    # vitest
pnpm build   # tsc + chmod +x dist/cli.js
```

Stryker mutation testing runs locally on this package (config: `stryker.config.json`), alongside `openapi-zod-ts`.
