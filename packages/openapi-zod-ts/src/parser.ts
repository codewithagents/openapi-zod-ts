import { $RefParser } from '@apidevtools/json-schema-ref-parser'
import SwaggerParser from '@apidevtools/swagger-parser'
import type { OpenAPIV3_1 } from 'openapi-types'
import { assertBoundedDepth } from './utils/schema-depth.js'
import { normalizeNullable } from './utils/normalize-nullable.js'

// Swagger Parser's version allowlist ends at 3.1. Use its underlying bundler
// for 3.2 and preserve the original base URI for relative references in both paths.
async function bundleSpec(inputPath: string): Promise<OpenAPIV3_1.Document> {
  const doc = await $RefParser.parse<OpenAPIV3_1.Document>(inputPath)
  if (typeof doc.openapi !== 'string' || !/^3\.2\.\d+$/.test(doc.openapi)) {
    return (await SwaggerParser.bundle(inputPath, doc, {})) as OpenAPIV3_1.Document
  }
  if (typeof doc.info?.title !== 'string' || typeof doc.info.version !== 'string') {
    throw new SyntaxError('OpenAPI 3.2 requires an info object with string title and version')
  }
  const roots = [doc.paths, doc.webhooks, doc.components].filter((root) => root !== undefined)
  if (
    !roots.length ||
    roots.some((root) => !root || typeof root !== 'object' || Array.isArray(root))
  ) {
    throw new SyntaxError('OpenAPI 3.2 requires a paths, webhooks or components object')
  }
  return $RefParser.bundle<OpenAPIV3_1.Document>(inputPath, doc, {})
}

export async function parseSpec(inputPath: string): Promise<OpenAPIV3_1.Document> {
  const api = await bundleSpec(inputPath)

  // Security: reject pathologically deep inline schemas before any recursive
  // generation pass runs, so a hostile spec cannot crash the build with a
  // stack-overflow DoS. This is the shared parse entry for all generators
  // (types, client, zod, server, react-query). Cyclic $refs are handled by the
  // bundler + visited sets; this bounds raw inline nesting depth.
  for (const schema of Object.values(api.components?.schemas ?? {})) {
    assertBoundedDepth(schema)
  }

  // Normalize OpenAPI 3.0 nullable: true (and x-nullable: true) into the 3.1
  // null-union form so ALL downstream plugins pick up nullability consistently
  // through the existing type-union / Zod union logic. This runs once, in one
  // place, before any plugin sees the spec.
  normalizeNullable(api)

  return api
}
