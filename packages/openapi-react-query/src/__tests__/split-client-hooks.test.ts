/**
 * Hooks generated against a split_by_tag client (openapi-zod-ts #196) must keep working
 * unchanged: hooks import from './client.js', which in split mode is a barrel that
 * re-exports ApiError and every per-tag module. This compiles the hooks together with the
 * full split client output under tsc --strict.
 */
import { posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import type { OpenAPIV3_1 } from 'openapi-types'
import {
  generateClientConfig,
  generateClientFiles,
  generateTypes,
  parseSpec,
  detectAuthSchemes,
} from 'openapi-zod-ts'
import { generateHooks, type HookGenOptions } from '../plugins/hooks.js'

const spec: OpenAPIV3_1.Document = {
  openapi: '3.1.0',
  info: { title: 'Fictional Split Hooks API', version: '1' },
  components: {
    schemas: {
      Pet: {
        type: 'object',
        required: ['id', 'name'],
        properties: { id: { type: 'string', readOnly: true }, name: { type: 'string' } },
      },
      Order: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string' }, quantity: { type: 'integer' } },
      },
    },
  },
  paths: {
    '/boards/{boardId}/cards': {
      get: {
        operationId: 'listCards',
        ...{ 'x-infinite': true },
        parameters: [
          { name: 'boardId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'page', in: 'query', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: 'OK' } },
      },
    },
    '/pets': {
      get: {
        operationId: 'listPets',
        tags: ['pets'],
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } },
              },
            },
          },
        },
      },
      post: {
        operationId: 'createPet',
        tags: ['pets'],
        requestBody: {
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
        },
        responses: {
          '201': {
            description: 'created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
          },
        },
      },
    },
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        tags: ['pets', 'Store Orders'],
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
          },
        },
      },
      delete: {
        operationId: 'deletePet',
        tags: ['pets'],
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '204': { description: 'deleted' } },
      },
    },
    '/store/orders': {
      get: {
        operationId: 'listOrders',
        tags: ['Store Orders'],
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Order' } },
              },
            },
          },
        },
      },
    },
    '/health': {
      get: {
        operationId: 'getHealth',
        responses: {
          '200': { description: 'ok', content: { 'text/plain': { schema: { type: 'string' } } } },
        },
      },
    },
  },
}

/**
 * Compile in-memory files under tsc --strict. Virtual files live inside this package's
 * directory so bare imports (@tanstack/react-query) resolve from its node_modules.
 */
function compile(files: Record<string, string>): string[] {
  const root = posix.join(import.meta.dirname.replace(/\\/g, '/'), '__virtual_split__')
  const virtual = new Map(Object.entries(files).map(([n, c]) => [posix.join(root, n), c]))
  const options: ts.CompilerOptions = {
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
  }
  const host = ts.createCompilerHost(options)
  const customHost: ts.CompilerHost = {
    ...host,
    getSourceFile: (name, lang) =>
      virtual.has(name)
        ? ts.createSourceFile(name, virtual.get(name)!, lang, true)
        : host.getSourceFile(name, lang),
    fileExists: (name) => virtual.has(name) || host.fileExists(name),
    readFile: (name) => virtual.get(name) ?? host.readFile(name),
    resolveModuleNameLiterals: (lits, containingFile, redirected, opts) =>
      lits.map((lit) => {
        if (lit.text.startsWith('.')) {
          const base = posix.join(posix.dirname(containingFile), lit.text.replace(/\.js$/, ''))
          const candidate = `${base}.ts`
          if (virtual.has(candidate)) {
            return {
              resolvedModule: {
                resolvedFileName: candidate,
                isExternalLibraryImport: false,
                extension: ts.Extension.Ts,
              },
            }
          }
        }
        return ts.resolveModuleName(lit.text, containingFile, opts, host, undefined, redirected)
      }),
  }
  const program = ts.createProgram([...virtual.keys()], options, customHost)
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file !== undefined && virtual.has(d.file.fileName))
    .map((d) => `${d.file!.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`)
}

describe('hooks against a split_by_tag client', () => {
  const clientFiles = generateClientFiles(spec, { splitByTag: true })
  const hooks = generateHooks(spec, { staleTime: 0, gcTime: 300_000 })

  it('the client really is split and hooks still import from ./client.js', () => {
    expect(clientFiles.map((f) => f.filename)).toContain('client/pets.ts')
    expect(hooks.content).toContain("from './client.js'")
  })

  it('hooks + split client compile under tsc --strict', () => {
    const files: Record<string, string> = {
      'models.ts': generateTypes(spec).content,
      'client-config.ts': generateClientConfig({}).content,
      'index.ts':
        "export * from './models.js'\nexport * from './client-config.js'\nexport * from './client.js'\n",
      [hooks.filename]: hooks.content,
      'consumer.ts': `import { useListCardsInfinite } from './hooks.js'
        useListCardsInfinite('board-7', { page: 2 })`,
    }
    for (const f of clientFiles) files[f.filename] = f.content
    expect(compile(files)).toEqual([])

    // Sanity: the harness does catch a broken split (a tag module missing).
    delete files['client/pets.ts']
    expect(compile(files).length).toBeGreaterThan(0)
  }, 30_000)
})

describe('hook bindings and declaration emit (#464)', () => {
  const operations = [
    'query',
    'queries',
    'useQuery',
    'suspenseQuery',
    'queryInfinite',
    'infiniteQuery',
    'queryOptions',
    'queryQueryOptions',
    'client',
    'queryClient',
    'mutation',
    'pageParam',
  ]
  const collisions: OpenAPIV3_1.Document = {
    ...spec,
    paths: {
      '/items/{page-param}': {
        get: {
          operationId: 'getItem',
          ...{ 'x-infinite': true },
          parameters: [
            { name: 'page-param', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'cursor', in: 'query', schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'OK' } },
        },
      },
      ...Object.fromEntries(
        operations.map((operationId) => [
          '/items/' + operationId,
          {
            [operationId === 'mutation' ? 'post' : 'get']: {
              operationId,
              parameters: [{ name: 'page', in: 'query', schema: { type: 'integer' } }],
              responses: {
                '200': {
                  description: 'OK',
                  content: { 'text/plain': { schema: { type: 'string' } } },
                },
              },
            },
          },
        ])
      ),
    },
  }
  const hooks = generateHooks(collisions, {
    staleTime: 0,
    gcTime: 0,
    suspense: true,
    queries: true,
    optimisticUpdates: true,
  })

  it('keeps client exports, primary and derived hooks distinct from TanStack imports', () => {
    const files: Record<string, string> = {
      'models.ts': generateTypes(collisions).content,
      'client-config.ts': generateClientConfig({}).content,
      [hooks.filename]: hooks.content,
    }
    for (const f of generateClientFiles(collisions, {})) files[f.filename] = f.content
    expect(compile(files)).toEqual([])
  }, 30_000)

  it('emits standalone declarations for options, key factories and hooks', () => {
    const { diagnostics } = ts.transpileDeclaration(hooks.content, {
      fileName: hooks.filename,
      reportDiagnostics: true,
    })
    expect(diagnostics?.map((d) => d.messageText)).toEqual([])
  })
})

describe('opt-in hooks against matrix clients', () => {
  it.each([
    ['pinecone', 'export function useQuery_2'],
    [
      'devto',
      'getSegments(pageParam === undefined ? params : { ...params, "perPage": pageParam as never })',
    ],
    [
      'twitter',
      'getDmEvents(pageParam === undefined ? params : { ...params, "maxResults": pageParam as never })',
    ],
  ])(
    'compiles %s under strict TypeScript',
    async (name, expected) => {
      const document = await parseSpec(
        posix.join(import.meta.dirname, `../../../../examples/specs/${name}.json`)
      )
      const hooks = generateHooks(document, {
        staleTime: 0,
        gcTime: 0,
        suspense: true,
        queries: true,
        infiniteQuery: true,
        autoInvalidate: true,
        optimisticUpdates: true,
        mutationKeys: true,
        typedErrors: true,
      })
      const files: Record<string, string> = {
        'models.ts': generateTypes(document).content,
        'client-config.ts': generateClientConfig({ authSchemes: detectAuthSchemes(document) })
          .content,
        [hooks.filename]: hooks.content,
      }
      for (const f of generateClientFiles(document, {})) files[f.filename] = f.content
      expect(compile(files)).toEqual([])
      expect(hooks.content.includes(expected)).toBe(true)
    },
    30_000
  )
})

describe('auto-invalidate against a detail read that needs more than the id', () => {
  type Parameter = OpenAPIV3_1.ParameterObject
  const pathParam = (name: string): Parameter => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  })
  const param = (name: string, location: string, required: boolean): Parameter => ({
    name,
    in: location,
    required,
    schema: { type: 'string' },
  })
  const operation = (operationId: string, parameters: Parameter[]) => ({
    operationId,
    parameters,
    responses: { '200': { description: 'OK' } },
  })
  const taskDetail = (extra: Parameter[]): OpenAPIV3_1.PathsObject => ({
    '/tasks/{id}': {
      get: operation('getTask', [pathParam('id'), ...extra]),
      put: operation('updateTask', [pathParam('id')]),
    },
  })

  function generate(paths: OpenAPIV3_1.PathsObject) {
    const document: OpenAPIV3_1.Document = {
      openapi: '3.1.0',
      info: { title: 'Fictional Tasks API', version: '1' },
      paths,
    }
    const hooks = generateHooks(document, { staleTime: 0, gcTime: 0, autoInvalidate: true })
    const files: Record<string, string> = {
      'models.ts': generateTypes(document).content,
      'client-config.ts': generateClientConfig({}).content,
      [hooks.filename]: hooks.content,
    }
    for (const f of generateClientFiles(document, {})) files[f.filename] = f.content
    const invalidated = [
      ...hooks.content.matchAll(/invalidateQueries\(\{ queryKey: (.*) \}\)/g),
    ].map(([, key]) => key)
    return { files, invalidated }
  }

  it.each([
    [
      'a required query parameter',
      taskDetail([param('view', 'query', true)]),
      '[...taskKeys.all(), variables]',
    ],
    [
      'a required header parameter',
      taskDetail([param('x-reason', 'header', true)]),
      '[...taskKeys.all(), variables]',
    ],
    [
      'a second path parameter',
      {
        '/projects/{projectId}/tasks/{taskId}': {
          get: operation('getProjectTask', [pathParam('projectId'), pathParam('taskId')]),
          put: operation('updateProjectTask', [pathParam('projectId'), pathParam('taskId')]),
        },
      },
      '[...projectKeys.all(), variables.projectId]',
    ],
  ])(
    '%s: invalidates the key prefix of that id and compiles',
    (_name, paths, prefix) => {
      const { files, invalidated } = generate(paths)
      expect(compile(files)).toEqual([])
      expect(invalidated).toEqual([expect.stringMatching(/^\w+Keys\.all\(\)$/), prefix])
    },
    30_000
  )

  it.each([
    ['the id alone', []],
    ['an optional query parameter', [param('view', 'query', false)]],
  ])(
    '%s: keeps the detail() call',
    (_name, extra) => {
      const { files, invalidated } = generate(taskDetail(extra))
      expect(compile(files)).toEqual([])
      expect(invalidated).toEqual(['taskKeys.all()', 'taskKeys.detail(variables)'])
    },
    30_000
  )
})

describe('useMutationImport: hooks against an own useMutation', () => {
  const plainWrapper = `import { useMutation as useLibraryMutation } from '@tanstack/react-query'
    import type { UseMutationOptions, UseMutationResult } from '@tanstack/react-query'
    export function useMutation<TData, TError, TVariables>(
      options: UseMutationOptions<TData, TError, TVariables>
    ): UseMutationResult<TData, TError, TVariables> {
      return useLibraryMutation(options)
    }`
  const contextWrapper = `import { useMutation as useLibraryMutation } from '@tanstack/react-query'
    import type { UseMutationOptions, UseMutationResult } from '@tanstack/react-query'
    export function useMutation<TData, TError, TVariables, TContext = unknown>(
      options: UseMutationOptions<TData, TError, TVariables, TContext>
    ): UseMutationResult<TData, TError, TVariables, TContext> {
      return useLibraryMutation(options)
    }`
  const everyOption = {
    suspense: true,
    queries: true,
    autoInvalidate: true,
    optimisticUpdates: true,
    mutationKeys: true,
    typedErrors: true,
  }

  function filesWith(wrapper: string, extra: Partial<HookGenOptions>): Record<string, string> {
    const hooks = generateHooks(spec, {
      staleTime: 0,
      gcTime: 0,
      useMutationImport: '../useMutation.js',
      ...extra,
    })
    const files: Record<string, string> = {
      'models.ts': generateTypes(spec).content,
      'client-config.ts': generateClientConfig({}).content,
      [hooks.filename]: hooks.content,
      '../useMutation.ts': wrapper,
    }
    for (const f of generateClientFiles(spec, {})) files[f.filename] = f.content
    return files
  }

  it.each([
    ['plain hooks and a wrapper without a context type', plainWrapper, {}],
    ['every option and a wrapper with a context type', contextWrapper, everyOption],
  ])(
    '%s compile under tsc --strict',
    (_name, wrapper, extra) => {
      const files = filesWith(wrapper, extra)
      expect(files['hooks.ts']).toContain('import { useMutation } from "../useMutation.js"')
      expect(compile(files)).toEqual([])

      // Sanity: the hooks really take the hook from that module.
      delete files['../useMutation.ts']
      expect(compile(files).join()).toContain("Cannot find module '../useMutation.js'")
    },
    30_000
  )
})
