import { access, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { check } from 'prettier'
import { describe, it, expect, afterEach } from 'vitest'
import { generate } from '../generator.js'

const taskHooksFixture = join(import.meta.dirname, '../../__fixtures__/specs/task-hooks.json')

let tmpDir: string | undefined

afterEach(async () => {
  if (tmpDir) {
    const { rm } = await import('node:fs/promises')
    await rm(tmpDir, { recursive: true, force: true })
    tmpDir = undefined
  }
})

async function runGenerator(extraConfig: Record<string, unknown> = {}): Promise<string> {
  tmpDir = await mkdtemp(join(tmpdir(), 'openapi-react-query-prettier-test-'))
  const configPath = join(tmpDir, 'openapi-react-query.config.json')
  const outDir = join(tmpDir, 'generated')
  await writeFile(
    configPath,
    JSON.stringify({ input_openapi: taskHooksFixture, output: outDir, ...extraConfig }),
    'utf-8'
  )
  await generate(tmpDir, configPath)
  return outDir
}

describe('generated output is Prettier-clean (task-hooks)', () => {
  it('hooks.ts is Prettier-clean', async () => {
    const outDir = await runGenerator()
    const content = await readFile(join(outDir, 'hooks.ts'), 'utf-8')
    expect(await check(content, { parser: 'typescript' })).toBe(true)
  })

  it('test-utils.ts is Prettier-clean', async () => {
    const outDir = await runGenerator()
    const content = await readFile(join(outDir, 'test-utils.ts'), 'utf-8')
    expect(await check(content, { parser: 'typescript' })).toBe(true)
  })
})

describe('mutation_keys config reaches the generated hooks (task-hooks)', () => {
  const keyBeforeFn = /mutationKey: \[["']createTask["']\],\n\s+mutationFn: /

  it('mutation_keys: true writes a mutationKey per mutation hook and stays Prettier-clean', async () => {
    const outDir = await runGenerator({ mutation_keys: true })
    const content = await readFile(join(outDir, 'hooks.ts'), 'utf-8')
    expect(content).toMatch(keyBeforeFn)
    expect(content.match(/mutationKey:/g)).toHaveLength(3)
    expect(await check(content, { parser: 'typescript' })).toBe(true)
  })

  it('omitting mutation_keys writes no mutationKey', async () => {
    const outDir = await runGenerator()
    const content = await readFile(join(outDir, 'hooks.ts'), 'utf-8')
    expect(content).not.toContain('mutationKey')
  })
})

describe('skip_invalidate config reaches the generated hooks (task-hooks)', () => {
  it('drops the invalidation of the listed mutation only and stays Prettier-clean', async () => {
    const outDir = await runGenerator({ auto_invalidate: true, skip_invalidate: ['createTask'] })
    const content = await readFile(join(outDir, 'hooks.ts'), 'utf-8')
    expect(content.match(/onSuccess: \(/g)).toHaveLength(2)
    expect(await check(content, { parser: 'typescript' })).toBe(true)
  })

  it('an id that names no mutation stops the generation before a file is written', async () => {
    await expect(
      runGenerator({ auto_invalidate: true, skip_invalidate: ['createTsk'] })
    ).rejects.toThrow('"skip_invalidate" names no mutation in the spec: "createTsk"')
    await expect(access(join(tmpDir!, 'generated'))).rejects.toThrow('ENOENT')
  })
})

describe('use_mutation_import config reaches the generated hooks (task-hooks)', () => {
  it('imports useMutation from the given module and stays Prettier-clean', async () => {
    const outDir = await runGenerator({ use_mutation_import: '../useMutation.js' })
    const content = await readFile(join(outDir, 'hooks.ts'), 'utf-8')
    expect(content).toMatch(/import \{ useMutation \} from ['"]\.\.\/useMutation\.js['"]/)
    expect(await check(content, { parser: 'typescript' })).toBe(true)
  })
})

describe('query_key_roots config writes query-key-roots.ts (task-hooks)', () => {
  it('writes the file next to hooks.ts, Prettier-clean', async () => {
    const outDir = await runGenerator({ query_key_roots: true })
    const content = await readFile(join(outDir, 'query-key-roots.ts'), 'utf-8')
    expect(content).toMatch(/export const queryKeyRoots = \[["']tasks["']\] as const/)
    expect(await check(content, { parser: 'typescript' })).toBe(true)
  })

  it('writes no such file without the option', async () => {
    expect((await readdir(await runGenerator())).sort()).toEqual(['hooks.ts', 'test-utils.ts'])
  })
})
