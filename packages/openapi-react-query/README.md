# @codewithagents/openapi-react-query

[![npm](https://img.shields.io/npm/v/@codewithagents/openapi-react-query.svg)](https://npmjs.com/package/@codewithagents/openapi-react-query)
[![CI](https://github.com/codewithagents/openapi-zod-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/codewithagents/openapi-zod-ts/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/codewithagents/openapi-zod-ts/graph/badge.svg?flag=openapi-react-query)](https://codecov.io/gh/codewithagents/openapi-zod-ts)
[![CodeQL](https://github.com/codewithagents/openapi-zod-ts/actions/workflows/codeql.yml/badge.svg)](https://github.com/codewithagents/openapi-zod-ts/actions/workflows/codeql.yml)

📖 **[Full documentation](https://openapi.codewithagents.de/openapi-react-query)**

`@codewithagents/openapi-react-query` is an OpenAPI React Query codegen tool that generates typed TanStack Query v5 hooks (`useQuery`, `useMutation`, key factories) directly from your OpenAPI 3.1 spec, with no hand-written boilerplate and full TypeScript strict-mode compliance.

- **Query and mutation hooks.** Each finite GET generates a `useQuery` variant and each finite write generates a `useMutation` hook. Types come directly from the generated client.
- **`queryOptions()` factories**: a plain `xxxQueryOptions()` factory alongside every `useQuery` hook, enabling `queryClient.prefetchQuery()` in Next.js App Router server components and `<HydrationBoundary>` SSR patterns.
- **Smart detail hooks**: path-param hooks disable automatically when the param is `null` or `undefined`. No `enabled: !!id` at every call site.
- **Key factories included**: structured cache keys per resource (`all()`, `list(params)`, `detail(id)`) for consistent invalidation.
- **Auto-invalidate on mutation**: set `auto_invalidate: true` and mutation hooks invalidate related queries on success, with no `useQueryClient` boilerplate required.
- **Suspense variants**: set `suspense: true` to generate `useSuspense*` hooks alongside every query hook.
- **Prettier-clean output**: every generated file passes `prettier --check` out of the box.

This package consumes the typed fetch client emitted by [`openapi-zod-ts`](https://www.npmjs.com/package/openapi-zod-ts): it has a runtime dependency on it, so `openapi-zod-ts` must run first. The generated hooks derive their data and variable types directly from that client output. It sits alongside the other generators in the toolchain, [`@codewithagents/openapi-server`](https://www.npmjs.com/package/@codewithagents/openapi-server) (service interface plus optional `hono | express | fastify | none` router) and [`@codewithagents/openapi-msw`](https://www.npmjs.com/package/@codewithagents/openapi-msw) (seeded MSW v2 handlers), plus the [`@codewithagents/api-errors`](https://www.npmjs.com/package/@codewithagents/api-errors) runtime helper. See the [petstore-fastify demo](https://github.com/codewithagents/openapi-zod-ts/tree/main/packages/petstore-fastify) for the canonical full-stack example that wires these together.

## Install

```bash
npm install -D @codewithagents/openapi-react-query openapi-zod-ts
npm install @tanstack/react-query
```

`@tanstack/react-query ^5` is a peer dependency, and React Query v5 requires React 18 or later. The generated hooks use `NoInfer`, so the project that compiles them needs TypeScript 5.4 or later. `openapi-zod-ts` is a runtime dependency of this generator and must produce its client output first (see [Generate](#generate)).

## Configure

See the [full configuration reference](https://openapi.codewithagents.de/openapi-react-query#configuration) in the docs for all options including `overrides` and the `--config` CLI flag.

Create `openapi-react-query.config.json` in your project root:

```json
{
  "input_openapi": "./openapi.json",
  "output": "./src/api",
  "stale_time": 30000,
  "gc_time": 300000,
  "suspense": false,
  "auto_invalidate": false,
  "infinite_query": "auto"
}
```

| Field | Required | Default | Description |
|---|---|---|---|
| `input_openapi` | Yes | n/a | OpenAPI 3.x spec (JSON or YAML) |
| `output` | Yes | n/a | Directory to write generated files (same as openapi-zod-ts output) |
| `stale_time` | No | `0` | `staleTime` in ms applied to all `useQuery` hooks |
| `gc_time` | No | `300000` | `gcTime` in ms applied to all `useQuery` hooks |
| `suspense` | No | `false` | When `true`, generates a `useSuspense*` variant alongside every query hook |
| `auto_invalidate` | No | `false` | When `true`, mutation hooks auto-invalidate related queries on success |
| `skip_invalidate` | No | none | Operation ids of mutations that `auto_invalidate` leaves out, e.g. a read sent as `POST` (see [Mutations that must not invalidate](#mutations-that-must-not-invalidate)) |
| `infinite_query` | No | `'auto'` | `boolean \| 'auto'`. Generates a `useXxxInfinite` hook for paginated list operations. `'auto'` detects paginated GETs; `true` forces generation, `false` disables it |
| `typed_errors` | No | `false` | When `true`, hooks type their error as the client's per-operation error alias (e.g. `GetTaskError`), so `error.status` narrows `error.body` (see [Typed per-status errors](#typed-per-status-errors)) |
| `queries` | No | `false` | When `true`, generates a `useXxxQueries(paramsList, options?, combine?)` hook per GET operation with parameters, for a dynamic number of parallel queries (see [Dynamic parallel queries](#dynamic-parallel-queries)) |
| `optimistic_updates` | No | `false` | When `true`, mutation hooks accept an `optimistic: { queryKey, updater }` option that updates the cache before the request and rolls back on error (see [Optimistic updates](#optimistic-updates)) |
| `mutation_keys` | No | `false` | When `true`, every mutation hook sets `mutationKey: ["<funcName>"]` so a `QueryClient` default or a mutation observer can target one operation (see [Stable mutation keys](#stable-mutation-keys)) |
| `use_mutation_import` | No | `@tanstack/react-query` | Module the hooks import `useMutation` from, for a wrapper of your own (see [Your own `useMutation`](#your-own-usemutation)) |
| `query_key_roots` | No | `false` | When `true`, also writes `query-key-roots.ts` with the first segment of every key factory (see [The list of query key roots](#the-list-of-query-key-roots)) |
| `overrides` | No | none | Per-resource cache timing (see [Per-resource cache timing](#per-resource-cache-timing)) |

## Generate

Run both generators, openapi-zod-ts first:

```bash
npx openapi-zod-ts
npx openapi-react-query
```

Or add to `package.json`:

```json
{
  "scripts": {
    "generate": "openapi-zod-ts && openapi-react-query"
  }
}
```

Testing the hooks? The output directory also gets a generated `test-utils.ts` with `createTestQueryClient()` (no retries, `gcTime: 0`) and `createWrapper()` (a `QueryClientProvider` wrapper for `renderHook`), so you do not hand-write that setup. See [Testing](#testing).

## Streaming operations

Use the generated fetch client's `<operation>Events()` or `<operation>Items()` reader for long-lived subscriptions. Streaming-only responses declared in OpenAPI 3.2 or via `x-itemSchema` on 3.0/3.1 do not produce query keys, queries or mutations. If the operation also offers a regular JSON representation, the hook uses that representation. Unannotated 3.0/3.1 operations retain their existing hooks.

Keep the subscription lifecycle with its owner. Forward an `AbortSignal` and use the existing key factories to invalidate affected queries when an event arrives.

## What gets generated

Given a spec with a `/tasks` resource, `hooks.ts` contains:

**Key factory**: one per resource, used for cache invalidation:

```ts
// Key factory (id stays string here; the hook widens it to allow undefined/null)
export const taskKeys = {
  all: () => ['tasks'] as const,
  list: (params?) => ['tasks', 'list', params] as const,
  detail: (id: string) => ['tasks', id] as const,
}
```

**queryOptions factories**: one per GET operation, for use in RSC / server-side prefetching:

```ts
// Plain functions, no hooks, safe to call in any context (RSC, loaders, tests).
// The queryOptions call sits in a private generic function. The exported factory is
// an overload list over it, generic signature first and default signature last (see
// "Types read from the generated functions"), and delegates to it. Parameter types
// are elided: `options` is `Omit<UseQueryOptions<TaskPage, ApiError, TData>, 'queryKey' | 'queryFn'>`.
function _listTasksQueryOptions<TData = TaskPage>(params?, options?) {
  return queryOptions({
    queryKey: taskKeys.list(params),
    queryFn: () => listTasks(params),
    staleTime: 30000,
    gcTime: 300000,
    ...options,
  })
}

export function listTasksQueryOptions<TData = TaskPage>(params?, options?): ReturnType<typeof _listTasksQueryOptions<NoInfer<TData>>>
export function listTasksQueryOptions(params?, options?): ReturnType<typeof _listTasksQueryOptions<TaskPage>>
export function listTasksQueryOptions<TData = TaskPage>(params?, options?) {
  return _listTasksQueryOptions(params, options)
}

// getTaskQueryOptions(id: string, options?) has the same three declarations around a
// private _getTaskQueryOptions that calls queryOptions with taskKeys.detail(id) and getTask(id)
```

**Query hooks**: one per GET operation, consuming the factory above:

```ts
export function useListTasks(params?, options?) {
  return useQuery({
    queryKey: taskKeys.list(params),
    queryFn: () => listTasks(params),
    staleTime: 30000,
    gcTime: 300000,
    ...options,   // override any option per call site
  })
}

// Detail hook: id widened to allow undefined/null, auto-disabled until id is set
export function useGetTask(
  id: string | undefined | null,
  options?,
) {
  return useQuery({
    queryKey: taskKeys.detail(id!),
    queryFn: () => getTask(id!),
    ...options,
    enabled: id != null && (options?.enabled ?? true),
  })
}
```

Detail hooks (those with a path parameter) automatically disable when the parameter is `null` or `undefined`. No more `enabled: !!id` at every call site.

The query hook samples elide the `TData` generic and the overload signatures that precede each implementation: see [Types read from the generated functions](#types-read-from-the-generated-functions).

**Mutation hooks**: one per POST/PUT/PATCH/DELETE:

```ts
export function useCreateTask(options?) {
  return useMutation({ mutationFn: (vars) => createTask(vars), ...options })
}

export function useUpdateTask(options?) {
  return useMutation({ mutationFn: ({ id, body }) => updateTask(id, body), ...options })
}
```

All types are derived from the generated client, no duplication:
- Data type: `Awaited<ReturnType<typeof listTasks>>`
- Variables type: `Parameters<typeof createTask>[0]`

## Typed `select` transforms

Every query hook, `queryOptions` factory, `useSuspense*` hook and `useXxxInfinite` hook takes a `TData` generic that defaults to the response type. A `select` transform therefore changes the type of `data`:

```ts
const { data } = useGetTask(id, { select: (task) => task.title })
//      ^? string | undefined

const { data: count } = useListTasks({}, { select: (page) => page.items.length })
//      ^? number | undefined

// The queryOptions factory carries the select type into useQuery / useQueries
useQuery(getTaskQueryOptions(id, { select: (task) => task.id }))
```

Without `select`, `data` is still the raw response type, so existing call sites (including explicit `UseQueryResult<Task, ApiError>` annotations) keep compiling, and an annotation that disagrees with the response type, `const result: UseQueryResult<string, ApiError> = useGetTask(id)`, is still a type error: the generic signature returns `NoInfer<TData>`, whether or not the installed TanStack Query types `useQuery`'s own result that way, so the annotation does not choose `TData`.

### Types read from the generated functions

Each query hook, `useSuspense*` hook, `useXxxInfinite` hook, `useXxxQueries` hook and `queryOptions` factory is declared as two overload signatures followed by the implementation. A call resolves to the first, which is generic (`TData`, or `TCombinedResult` for `useXxxQueries`), so `select` changes the type of `data`. `ReturnType` and `Parameters` read the last, the same signature at its default type argument: `ReturnType<typeof useGetTask>` is `UseQueryResult<Task, ApiError>`, so a wrapper typed from the hook keeps `data: Task | undefined`, and `ReturnType<typeof useGetTask<string>>` gives the selected shape.

Two signatures with different type parameter lists are the only way to restore that `ReturnType` while keeping a typed `select`: a single generic signature is read with `TData` erased to `unknown`. The cost comes from how TypeScript treats an overloaded function. The first four rows are code that reads a hook as one signature and so sees the last one, where `select` is typed for the default data type. The last four have other causes: an overloaded type gives a stub no contextual parameter types, `NoInfer` keeps a result annotation from choosing `TData`, and TypeScript reports a failed call, and shows a hover, per signature.

| Pattern | What happens | Workaround |
| --- | --- | --- |
| A generic wrapper helper `(...a: A) => R`, such as `withLogging(useGetTask)('id', { select: (t) => t.title })` | `A` and `R` come from the last signature: `Type '(t: Task) => string' is not assignable to type '(data: Task) => Task'`. Hooks and factories alike. | Pass the instantiation: `withLogging(useGetTask<string>)`. |
| `useGetTask.call(...)` or `.apply(...)` with `select` | The same error. | Call the hook directly, or `(useGetTask<string>).call(...)`. |
| A wrapper whose options are typed `Parameters<typeof useGetTask>[1]` | The wrapper rejects `select`, with the same error. | Take a type parameter: `Parameters<typeof useGetTask<TData>>[1]`. |
| `vi.mocked(useGetTask).mockReturnValue(result)` | `result` is checked against the default data type, so a `UseQueryResult<string, ApiError>` is rejected. | `vi.mocked(useGetTask<string>)`. |
| A stub typed `typeof useGetTask` with untyped parameters, `const fake: typeof useGetTask = (id, options) => ...` (also a factory, or a mock helper such as `fn<typeof useGetTaskQueries>((paramsList, options, combine) => ...)`) | The parameters are not contextually typed from an overloaded type: `TS7006`, implicitly `any`. | Annotate the parameters, or type the stub as one signature: `typeof useGetTask<Task>`. |
| A call with a mistake in it | TypeScript reports `No overload matches this call` and lists a failure for each signature it tried. A wrong positional argument, or a wrong option in a call without `select`, gives the same reason under each overload. A call that passes `select` and has another mistake in `options` is also checked against the default signature, which types `select` for the response type, so its error (`Type '(t: Task) => string' is not assignable to type '(data: Task) => Task'`) is listed beside the real one. For a wrong value of a known option, only `Overload 2 of 2` is listed, with the `select` error first. | The `select` error is not a mistake: fix the other one and it disappears. |
| A result annotation that should type an inline `select` or `combine`, such as `const r: UseQueryResult<'ready', ApiError> = useGetTask(id, { select: () => 'ready' })`, or a tuple returned from `combine` | The annotation does not choose `TData` (or `TCombinedResult`), so the callback's return type is inferred on its own and widened (`'ready'` to `string`, a tuple to an array), and the result no longer matches the annotation. This is the cost of rejecting an annotation that disagrees with the data. | Pass the type argument, `useGetTask<'ready'>(id, { select: () => 'ready' })`, or keep the literal with `as const`. |
| Hover in the editor | Shows `(+1 overload)`. | None needed. |

## Typed per-status errors

`openapi-zod-ts` exports a per-operation error alias from `client.ts` for every operation that documents explicit `4xx` / `5xx` responses, e.g. `export type GetTaskError = ApiError<404, NotFound> | ApiError<422, ValidationProblem>`. With `typed_errors: true` the hooks use it as their error type:

```ts
const { error } = useGetTask(id)
if (error?.status === 422) {
  error.body.errors // ValidationProblem
}

useCreateTask({
  onError: (error) => {
    if (error.status === 409) toast(error.body.message)
  },
})
```

Operations without documented error statuses keep `ApiError`. This is opt-in because the alias only lists *documented* statuses: an existing comparison against an undocumented status (`error.status === 500`) stops compiling once the type is narrowed, and an undocumented status at runtime is still thrown as a plain `ApiError`.

## Dynamic parallel queries

When `queries: true` in config, every GET operation that takes parameters also gets a `useXxxQueries` hook: a `useQueries` wrapper that builds each query with the operation's `xxxQueryOptions` factory, so cache keys, timing and `queryFn` match the single-query hook exactly.

```ts
// One argument (a path param or the params object): pass the values directly
const results = useGetTaskQueries(taskIds) // UseQueryResult<Task, ApiError>[]

// Several arguments: pass one tuple per query, in client-function order
const repos = useGetRepoQueries([
  ['acme', 'web', { ref: 'main' }],
  ['acme', 'api', { ref: 'main' }],
])

// Shared options apply to every query; `combine` reduces the results
const titles = useGetTaskQueries(taskIds, { staleTime: 60_000 }, (results) =>
  results.flatMap((r) => (r.data ? [r.data.title] : []))
)
```

Operations without parameters get no `useXxxQueries` hook (there is nothing to vary). With `typed_errors: true` the results use the per-operation error alias.

## Next.js App Router SSR prefetch

The generated `queryOptions` factories work in React Server Components (RSC) without any client-boundary workarounds. Prefetch on the server, then pass the dehydrated cache to the client:

```tsx
// app/tasks/page.tsx  (React Server Component)
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query'
import { listTasksQueryOptions } from '@/src/api/hooks'
import { TaskList } from './TaskList'

export default async function TasksPage() {
  const queryClient = new QueryClient()
  await queryClient.prefetchQuery(listTasksQueryOptions())
  // or with params: listTasksQueryOptions({ status: 'open' })

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <TaskList />
    </HydrationBoundary>
  )
}
```

```tsx
// app/tasks/TaskList.tsx  ('use client')
'use client'
import { useListTasks } from '@/src/api/hooks'

export function TaskList() {
  // Cache is already populated from the server; renders without a loading state
  const { data } = useListTasks()
  return <ul>{data?.map(t => <li key={t.id}>{t.title}</li>)}</ul>
}
```

For detail pages, pass the id as a plain string (the factory does not widen to `string | undefined | null`):

```tsx
// app/tasks/[id]/page.tsx  (React Server Component)
import { dehydrate, HydrationBoundary, QueryClient } from '@tanstack/react-query'
import { getTaskQueryOptions } from '@/src/api/hooks'
import { TaskDetail } from './TaskDetail'

export default async function TaskPage({ params }: { params: { id: string } }) {
  const queryClient = new QueryClient()
  await queryClient.prefetchQuery(getTaskQueryOptions(params.id))

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <TaskDetail id={params.id} />
    </HydrationBoundary>
  )
}
```

The `queryOptions` factories also work with `useSuspenseQuery` at the call site:

```ts
const { data } = useSuspenseQuery(getTaskQueryOptions(id))
```

## Suspense variants

When `suspense: true` in config, a `useSuspense*` hook is generated alongside every query hook:

```ts
// Regular hook (always generated)
const { data, isLoading } = useGetTask(id)

// Suspense variant (generated when suspense: true)
// data is never undefined: wrap parent in <Suspense fallback={...}>
const { data } = useSuspenseGetTask(id)
```

Works with React 18 `<Suspense>` boundaries and Next.js App Router loading states.

## Auto-invalidate on mutation success

When `auto_invalidate: true` in config, mutation hooks automatically invalidate related cache entries on success. No `useQueryClient` boilerplate at the call site:

```ts
// With auto_invalidate: true, invalidation is generated inside the hook
const create = useCreateTask()
create.mutate({ title: 'New task' })
// taskKeys.all() is automatically invalidated on success

const update = useUpdateTask()
update.mutate({ id: '123', body: { title: 'Updated' } })
// taskKeys.all() AND taskKeys.detail('123') are invalidated on success
```

Invalidation scope:
- `POST` → invalidates `resourceKeys.all()`
- `PUT` / `PATCH` → invalidates `resourceKeys.all()` + `resourceKeys.detail(id)`
- `DELETE` → invalidates `resourceKeys.all()`

When the detail read needs more than the id (a required query or header parameter, or a second path parameter), `PUT` / `PATCH` invalidate the key prefix `[...resourceKeys.all(), id]` instead: it matches every cached detail of that id, whatever its other arguments were.

Your `onSuccess` callback (if provided in `options`) is called after invalidation.

### Mutations that must not invalidate

`skip_invalidate` names the mutations that must not invalidate, by the `operationId` the spec writes. Use it for a read that is sent as `POST`, or for a write whose refetch would have a side effect on the server:

```json
{
  "auto_invalidate": true,
  "skip_invalidate": ["searchTasks", "markTaskRead"]
}
```

The listed hooks get no generated `onSuccess` and no `useQueryClient` call, so they are the hooks you would get without `auto_invalidate`. All other mutation hooks keep invalidating.

- An id that names no mutation in the spec (a renamed operation, a typo, a GET) stops the generation with an error that names it. An operation without an `operationId` is listed by its generated client function name.
- With `auto_invalidate` off there is nothing to skip and the list does not change the output, but its ids are still checked.
- With `optimistic_updates: true` a listed hook still calls `useQueryClient`, because its `optimistic` option needs the client. When a call site passes `optimistic`, the key named there is still invalidated once the mutation settles.

## Optimistic updates

When `optimistic_updates: true` in config, every mutation hook accepts an `optimistic` option implementing the TanStack Query v5 optimistic-update recipe:

```ts
const update = useUpdateTask({
  optimistic: {
    // static key, or derived from the mutation variables
    queryKey: (vars) => taskKeys.detail(vars.id),
    // annotate `old` to type the cache entry
    updater: (old: Task | undefined, vars) => old && { ...old, ...vars.body },
  },
})
update.mutate({ id: '123', body: { title: 'Renamed' } }) // the UI updates immediately
```

What the generated hook does:
- **onMutate**: `cancelQueries` for the key (so an in-flight fetch cannot overwrite the optimistic value), snapshots `getQueryData`, then `setQueryData` with your `updater`.
- **onError**: restores the snapshot (or resets the entry if it was not cached before).
- **onSettled**: invalidates the key so the server state wins.

Your own `onMutate` / `onError` / `onSuccess` / `onSettled` still run. `onMutate` runs after the optimistic write, and whatever it returns is passed to your other callbacks as their context, exactly as without the option. With `auto_invalidate: true` the resource invalidation runs on success as well, except in the hooks of `skip_invalidate`. Without an `optimistic` option the hooks behave exactly like plain mutations. The hooks export `OptimisticUpdate<TVariables, TQueryData>` and `OptimisticContext<TContext>` types.

## Stable mutation keys

When `mutation_keys: true` in config, every mutation hook passes a stable, per-operation `mutationKey` to `useMutation`: a one-element array with the generated client function name, directly before `mutationFn`:

```ts
// The generated mutation hook (simplified, mutation_keys: true)
return useMutation({
  mutationKey: ['updateTask'],
  mutationFn: ({ id, body }) => updateTask(id, body),
  ...options,
})
```

A `QueryClient` default or an `isMutating` check can then target one operation by its key:

```ts
queryClient.setMutationDefaults(['updateTask'], { retry: 2 })

const saving = useIsMutating({ mutationKey: ['updateTask'] }) > 0
```

The name is the client function the hook calls: the `operationId` in camelCase, with a leading `_` for a reserved word and a numeric suffix such as `createItem_2` when two operations share a name, so every operation has its own key. Pass `mutationKey` in `options` to override it for one call site. It works with `auto_invalidate` and `optimistic_updates`. Without the option no `mutationKey` is emitted and the generated output is unchanged.

## Your own `useMutation`

`use_mutation_import` names a module of yours that the hooks import `useMutation` from instead of `@tanstack/react-query`. Use it for behavior every mutation should have, such as blocking a second send while the first is still running:

```json
{
  "output": "./src/api",
  "use_mutation_import": "../use-mutation.js"
}
```

```ts
// src/api/hooks.ts (generated)
import { type UseMutationOptions, type UseMutationResult /* ... */ } from '@tanstack/react-query'
import { useMutation } from '../use-mutation.js'
```

The specifier is written into `hooks.ts` as given: a relative path is relative to `output`, and a package name or a path alias works too. Everything else, the types included, still comes from the library.

The module exports a `useMutation` with the library's options and result:

```ts
// src/use-mutation.ts
import { useCallback, useRef } from 'react'
import {
  useMutation as useLibraryMutation,
  type UseMutateAsyncFunction,
  type UseMutateFunction,
  type UseMutationOptions,
  type UseMutationResult,
} from '@tanstack/react-query'

export function useMutation<TData, TError, TVariables, TContext = unknown>(
  options: UseMutationOptions<TData, TError, TVariables, TContext>
): UseMutationResult<TData, TError, TVariables, TContext> {
  const running = useRef<Promise<TData> | null>(null)
  const mutation = useLibraryMutation(options)
  const { mutateAsync: send } = mutation

  const mutateAsync = useCallback<UseMutateAsyncFunction<TData, TError, TVariables, TContext>>(
    (...args) => {
      if (running.current !== null) return running.current
      const answer = send(...args).finally(() => {
        running.current = null
      })
      running.current = answer
      return answer
    },
    [send]
  )
  const mutate = useCallback<UseMutateFunction<TData, TError, TVariables, TContext>>(
    (...args) => {
      mutateAsync(...args).catch(() => undefined)
    },
    [mutateAsync]
  )

  return { ...mutation, mutate, mutateAsync }
}
```

This sample answers every second send with the first one, also a send with other variables. If one hook instance serves several rows, compare the variables before you return the running request.

`TContext` is passed only with `optimistic_updates: true`; without that option a wrapper with the first three type parameters is enough. A spec without mutations does not import the module.

## The list of query key roots

With `query_key_roots: true` the generator also writes `query-key-roots.ts`: the first segment of every key factory in `hooks.ts`, sorted, as a const array.

```ts
// src/api/query-key-roots.ts (generated)
export const queryKeyRoots = ['pets', 'tasks'] as const
```

Use it to check that code which works per resource covers all of them, such as live updates that invalidate queries when the server reports a change. A resource that is new in the spec then fails to compile until you decide about it:

```ts
import type { queryKeyRoots } from './api/query-key-roots'

const liveUpdates: Record<(typeof queryKeyRoots)[number], boolean> = {
  pets: true,
  tasks: true,
}
```

The list is a file of its own, without imports, so that a server or a test can read it without loading React Query and the client. It holds what the key factories hold: a resource without a GET operation, or whose only read is a stream, has no query key and is not listed.

## Per-resource cache timing

Use `overrides` in config to set different `staleTime` / `gcTime` per resource:

```json
{
  "input_openapi": "./openapi.json",
  "output": "./src/api",
  "stale_time": 30000,
  "gc_time": 300000,
  "overrides": {
    "platforms": { "stale_time": 86400000 },
    "settings": { "stale_time": 5000, "gc_time": 60000 }
  }
}
```

The override key is the resource name as it appears in the API path (e.g. `platforms` for `/api/v1/platforms`). Non-overridden resources use the global `stale_time` / `gc_time`.

## Use it

```tsx
import { useListTasks, useCreateTask } from './src/api/hooks'

function TaskList() {
  const { data, isLoading } = useListTasks({ status: 'open' })

  // With auto_invalidate: true, useCreateTask invalidates taskKeys.all() automatically
  const create = useCreateTask()

  if (isLoading) return <Spinner />
  return (
    <>
      {data?.map(task => <Task key={task.id} task={task} />)}
      <button onClick={() => create.mutate({ title: 'New task' })}>Add</button>
    </>
  )
}
```

## Multiple specs

Use `--config` to point at different config files per vendor:

```bash
npx openapi-zod-ts --config ./config/payments.config.json
npx openapi-react-query --config ./config/payments.config.json
```

Relative paths in each config resolve from the config file's directory.

## Testing

The generator also produces a `test-utils.ts` file alongside `hooks.ts`. It exports `createTestQueryClient()` and `createWrapper()` to eliminate test boilerplate. See [Testing your hooks](https://openapi.codewithagents.de/openapi-react-query#testing-your-hooks) in the docs for copy-pasteable Vitest examples using MSW.

To mock the HTTP layer those tests hit, [`@codewithagents/openapi-msw`](https://www.npmjs.com/package/@codewithagents/openapi-msw) generates seeded MSW v2 handlers from the same OpenAPI spec, so the request mocks stay in sync with the client the hooks call.

## Troubleshooting

See the [Troubleshooting](https://openapi.codewithagents.de/openapi-react-query#troubleshooting) section in the docs for common issues: cache not invalidating, detail hooks firing with nullish ids, and hooks not working in React Server Components.

## License

MIT
