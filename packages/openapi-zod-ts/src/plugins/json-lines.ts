/** Emitted only for JSON Lines / NDJSON responses. */
export const JSON_LINES_HELPER_SOURCE = String.raw`/**
 * Decode one JSON value at a time. Empty lines are ignored, including CRLF
 * keepalives. A final record need not end in a newline. The default limit is
 * 8 Mi UTF-16 code units per line, independent of the total response size.
 */
export async function* parseJsonLines(
  body: ReadableStream<Uint8Array>,
  maxLineLength = 8 * 1024 * 1024,
): AsyncGenerator<unknown, void, undefined> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let number = 0
  let finished = false
  try {
    for (;;) {
      const chunk = await reader.read()
      finished = chunk.done
      const text = decoder.decode(chunk.value, { stream: !finished })
      let start = 0
      for (;;) {
        const end = text.indexOf('\n', start)
        const part = text.slice(start, end === -1 ? undefined : end)
        if (pending.length + part.length > maxLineLength) {
          throw new RangeError('JSON line ' + (number + 1) + ' exceeds the length limit')
        }
        pending += part
        if (end === -1 && !finished) break
        number++
        if (pending.trim() !== '') {
          let item: unknown
          try {
            item = JSON.parse(pending)
          } catch {
            throw new SyntaxError('Invalid JSON on line ' + number)
          }
          yield item
        }
        pending = ''
        if (end === -1) return
        start = end + 1
      }
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}`
