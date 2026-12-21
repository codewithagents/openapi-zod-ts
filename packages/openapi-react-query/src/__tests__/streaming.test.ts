import { join } from 'node:path'
import { parseSpec } from 'openapi-zod-ts'
import { expect, it } from 'vitest'
import { generateHooks } from '../plugins/hooks.js'

const options = { staleTime: 0, gcTime: 0, typedErrors: true, autoInvalidate: true }
const fixture = join(__dirname, '../../../integration/spec/streaming.yaml')

it('skips streaming queries and mutations but keeps a regular JSON alternative', async () => {
  const spec = await parseSpec(fixture)
  const { content } = generateHooks(spec, options)
  expect(content).toContain('useGetLatest')
  expect(content).not.toMatch(/station|readings|alerts/i)
})

it('preserves client name allocation after skipping a stream', async () => {
  const spec = await parseSpec(fixture)
  spec.paths!['/latest']!.get!.operationId = 'listReadings'
  expect(generateHooks(spec, options).content).toContain('listReadings_2')
})

it('emits an import-free module if all operations are streams', async () => {
  const spec = await parseSpec(fixture)
  delete spec.paths!['/latest']
  const { content } = generateHooks(spec, options)
  expect(content).toContain('export {}')
  expect(content).not.toContain('import ')
})
