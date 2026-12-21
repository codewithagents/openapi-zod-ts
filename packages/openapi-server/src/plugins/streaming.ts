import type { ResponseStream } from 'openapi-zod-ts'

type Route = { stream?: ResponseStream }
type Framework = 'hono' | 'express' | 'fastify'

export function streamReturnType(stream: ResponseStream, model?: string): string {
  const fallback =
    stream.kind === 'event-stream'
      ? '{ data: string; event?: string; id?: string; retry?: number }'
      : 'unknown'
  const item = !model || model === 'unknown' ? fallback : model
  const source = `AsyncIterable<${item}>`
  return `${source} | Promise<${source}>`
}

function schemaFor(type: string | undefined, names?: ReadonlySet<string>) {
  return type && names?.has(type + 'Schema') ? type + 'Schema' : undefined
}

export function streamSchemaNames(operations: Route[], names?: ReadonlySet<string>): Set<string> {
  const used = new Set<string>()
  for (const { stream } of operations) {
    if (!stream) continue
    for (const type of [stream.itemType, stream.dataType]) {
      const schema = schemaFor(type, names)
      if (schema) used.add(schema)
    }
  }
  return used
}

// Fastify streams bypass the serializer compiler. Check each item in the
// encoder, just as on Hono and Express, never the iterator as a whole.
function encoder(stream: ResponseStream, names?: ReadonlySet<string>) {
  const item = schemaFor(stream.itemType, names)
  const value = item ? `${item}.parse(_item)` : '_item'
  if (stream.kind === 'jsonl') return `_item => _streamJson(${value}) + '\\n'`
  const data = schemaFor(stream.dataType, names)
  return `_item => _streamEvent(${value}${data ? ', ' + data : ''})`
}

export function emitStreamReply(
  lines: string[],
  indent: string,
  framework: Framework,
  stream: ResponseStream,
  call: string,
  names?: ReadonlySet<string>
): void {
  const push = (line: string) => lines.push(indent + line)
  const peer = framework === 'express' ? 'res' : 'reply.raw'
  if (framework !== 'hono') {
    push('const _peer = new AbortController()')
    push(`${peer}.once('close', () => _peer.abort())`)
    push(`if (${peer}.destroyed) _peer.abort()`)
  }
  const signal = framework === 'hono' ? 'c.req.raw.signal' : '_peer.signal'
  push(
    `const _body = await _responseStream(${signal}, _signal => ${call}, ${encoder(stream, names)})`
  )
  const headers = `{ 'Content-Type': '${stream.mediaType}; charset=utf-8', 'Cache-Control': 'no-store, no-transform' }`
  if (framework === 'hono') {
    push(`return new Response(_body, { status: ${stream.status}, headers: ${headers} })`)
  } else if (framework === 'fastify') {
    push(`return reply.status(${stream.status}).headers(${headers}).send(_body)`)
  } else {
    push(`res.status(${stream.status}).set(${headers})`)
    push('await _sendStream(_body, res).catch((error: unknown) => {')
    push('  if (!res.destroyed) throw error')
    push('})')
  }
}

export function emitStreamHelpers(lines: string[], operations: Route[], express = false) {
  if (!operations.some((op) => op.stream)) return
  if (express) lines.push("import { pipeline as _sendStream } from 'node:stream/promises'", '')
  lines.push(STREAM_SOURCE, '')
  if (operations.some((op) => op.stream?.kind === 'event-stream')) lines.push(EVENT_SOURCE, '')
}

const STREAM_SOURCE = String.raw`function _streamJson(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) throw new TypeError('Expected a JSON value')
  return text
}

// Read only on demand. A disconnected peer must wake a producer even if its
// iterator is still waiting for the next event.
async function _responseStream(
  peer: AbortSignal,
  open: (signal: AbortSignal) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>,
  encode: (item: unknown) => string,
): Promise<ReadableStream<Uint8Array>> {
  const local = new AbortController()
  const signal = AbortSignal.any([peer, local.signal])
  signal.throwIfAborted()
  const source = await open(signal)
  const iterator = source[Symbol.asyncIterator]()
  const encoder = new TextEncoder()
  let done = false
  let disconnect: () => void

  async function stop() {
    if (done) return
    done = true
    signal.removeEventListener('abort', disconnect)
    local.abort()
    try {
      await iterator.return?.()
    } catch {
      // The response has already closed. Do not mask the original failure.
    }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      disconnect = () => {
        if (done) return
        controller.close()
        void stop()
      }
      if (signal.aborted) disconnect()
      else signal.addEventListener('abort', disconnect, { once: true })
    },
    async pull(controller) {
      try {
        const next = await iterator.next()
        if (done) return
        if (next.done) {
          done = true
          signal.removeEventListener('abort', disconnect)
          controller.close()
        } else {
          controller.enqueue(encoder.encode(encode(next.value)))
        }
      } catch {
        if (done) return
        controller.error(new Error('Response stream failed'))
        await stop()
      }
    },
    cancel: stop,
  }, { highWaterMark: 0 })
}`

const EVENT_SOURCE = String.raw`function _streamEvent(input: unknown, jsonData?: { parse(value: unknown): unknown }): string {
  if (!input || typeof input !== 'object' || !('data' in input) || typeof input.data !== 'string') {
    throw new TypeError('Expected an event with string data')
  }
  const fields: string[] = []
  for (const field of ['event', 'id'] as const) {
    const value: unknown = Reflect.get(input, field)
    if (value === undefined) continue
    if (typeof value !== 'string' || /[\r\n]/.test(value) || (field === 'id' && value.includes('\0'))) {
      throw new TypeError('Invalid event field')
    }
    fields.push(field + ': ' + value)
  }
  if ('retry' in input && input.retry !== undefined) {
    if (typeof input.retry !== 'number' || !Number.isSafeInteger(input.retry) || input.retry < 0) {
      throw new TypeError('Invalid retry interval')
    }
    fields.push('retry: ' + input.retry)
  }
  const data = jsonData ? _streamJson(jsonData.parse(JSON.parse(input.data))) : input.data
  for (const line of data.split(/\r\n|[\r\n]/)) fields.push('data: ' + line)
  return fields.join('\n') + '\n\n'
}`
