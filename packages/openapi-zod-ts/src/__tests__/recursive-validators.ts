import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { generateTypes } from '../plugins/types.js'
import { generateZodSchemas } from '../plugins/zod.js'
import { assertNoTsDiagnostics } from './helpers.js'

export async function compileValidators(spec: Parameters<typeof generateZodSchemas>[0]) {
  // Compile against the package's real Zod types and run exactly the emitted JS.
  const dir = mkdtempSync(join(process.cwd(), '.recursive-literals-'))
  try {
    const models = join(dir, 'models.ts')
    const validators = join(dir, 'zod.ts')
    writeFileSync(models, generateTypes(spec).content)
    writeFileSync(validators, generateZodSchemas(spec).content)
    const program = ts.createProgram([models, validators], {
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      skipLibCheck: true,
      types: [],
    })
    assertNoTsDiagnostics(ts.getPreEmitDiagnostics(program), 'recursive validators')
    if (program.emit().emitSkipped) throw new Error('Validator emit skipped')
    return await import(pathToFileURL(join(dir, 'zod.js')).href)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
