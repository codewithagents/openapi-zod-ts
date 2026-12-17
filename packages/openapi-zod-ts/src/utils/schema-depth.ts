import { childSchemas, type SchemaNode } from './schema-node.js'
/**
 * Maximum inline schema nesting depth. Guards against a stack-overflow DoS from a
 * hostile spec with deeply nested inline schemas. Cyclic `$ref`s are handled
 * separately by the bundler + visited sets; this bounds raw inline nesting only.
 * 100 is far beyond any realistic real-world schema.
 */
const MAX_SCHEMA_DEPTH = 100

/**
 * Reject a schema whose inline nesting exceeds {@link MAX_SCHEMA_DEPTH}, before any
 * recursive pass (type/zod emission, topo-sort ref collection, self-ref detection)
 * runs on it. The check is iterative (it keeps its own explicit stack and never
 * recurses), so the guard itself cannot overflow. `$ref` targets are not followed, but sibling constraints are inline.
 */
export function assertBoundedDepth(root: SchemaNode): void {
  const stack: Array<{ node: SchemaNode; depth: number }> = [{ node: root, depth: 0 }]
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!
    if (depth > MAX_SCHEMA_DEPTH) {
      throw new Error(
        `Schema nesting exceeds the maximum supported depth (${MAX_SCHEMA_DEPTH}). ` +
          `This usually indicates a malformed or hostile OpenAPI spec.`
      )
    }
    if (typeof node === 'boolean') continue
    for (const child of childSchemas(node)) {
      stack.push({ node: child, depth: depth + 1 })
    }
  }
}
