import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  globSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { compareOutput } from 'openapi-zod-ts/drift-check'
import { expect, expectTypeOf, it } from 'vitest'
import type { MxTuple, MxOneOfDiscriminator } from '../../generated-matrix/models.js'
import { MxOneOfDiscriminatorSchema } from '../../generated-matrix/schemas.js'

it('matches generate:matrix without writing to the committed fixture', async () => {
  // Keep repository Prettier config discovery identical to generate:matrix.
  const cwd = mkdtempSync(resolve('.matrix-drift-'))
  try {
    mkdirSync(join(cwd, 'spec'))
    mkdirSync(join(cwd, 'generated-matrix'))
    // schemas.ts is an editable input to both generators, not regenerated output.
    for (const file of ['spec/matrix.json', 'generated-matrix/schemas.ts']) {
      copyFileSync(file, join(cwd, file))
    }
    for (const config of [
      'openapi-zod-ts.matrix.config.json',
      'openapi-server.matrix.config.json',
    ]) {
      expect(JSON.parse(readFileSync(config, 'utf8'))).toMatchObject({
        input_schema: 'generated-matrix/schemas.ts',
      })
      copyFileSync(config, join(cwd, config))
    }
    // Run the same package script as a manual regeneration, with the same built CLIs.
    copyFileSync('package.json', join(cwd, 'package.json'))
    symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'junction')
    execFileSync('pnpm', ['run', 'generate:matrix'], { cwd })
    const output = join(cwd, 'generated-matrix')
    const expected = new Map<string, string>()
    for (const file of globSync('**/*.ts', { cwd: output })) {
      expected.set(file.replaceAll('\\', '/'), readFileSync(join(output, file), 'utf8'))
    }
    const report = await compareOutput(expected, resolve('generated-matrix'))
    expect(report, 'Run pnpm --filter @codewithagents/integration generate:matrix').toMatchObject({
      stale: [],
      missing: [],
      extra: [],
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 30_000)

it('preserves the inferred tuple shape', () => {
  expectTypeOf<MxTuple['pair']>().toEqualTypeOf<[string, number, boolean]>()
})

it('pairs each discriminator tag with the corresponding variant', () => {
  expectTypeOf(MxOneOfDiscriminatorSchema.parse).returns.toExtend<MxOneOfDiscriminator>()
  for (const value of [
    { kind: 'typeA', aValue: 'a' },
    { kind: 'typeB', bCount: 1 },
  ]) {
    expect(MxOneOfDiscriminatorSchema.parse(value)).toEqual(value)
    const kind = value.kind === 'typeA' ? 'typeB' : 'typeA'
    expect(MxOneOfDiscriminatorSchema.safeParse({ ...value, kind }).success).toBe(false)
  }
})
