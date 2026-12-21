import type { ResponseStream } from '../utils/response-streams.js'
import { uniquifyName } from '../utils/naming.js'

type Binding = { type: string; schema?: string }

export interface ClientStream extends ResponseStream {
  readers: [string, string?]
  /** Preserve an existing 3.0/3.1 JSONL endpoint's Blob return type. */
  blobRequest?: string
}

export function nameReaders(
  name: string,
  stream: ResponseStream,
  used: Set<string>,
  version: string
): ClientStream {
  if (stream.kind === 'jsonl') {
    const blob = !stream.itemType && !version.startsWith('3.2.')
    return {
      ...stream,
      readers: [uniquifyName(name + 'Items', used)],
      blobRequest: blob ? uniquifyName('_' + name + 'Response', used) : undefined,
    }
  }
  const events = uniquifyName(name + 'Events', used)
  return {
    ...stream,
    readers: stream.dataType ? [events, uniquifyName(name + 'Items', used)] : [events],
  }
}

export interface StreamOperation extends ClientStream {
  sigParts: string[]
  forwardedArgs: string[]
  deprecated: boolean
  item?: Binding
  data?: Binding
}

export function bindStreamType(
  name: string | undefined,
  aliases: ReadonlyMap<string, string>,
  typeNames: Set<string>,
  schemaNames: Set<string>,
  available?: ReadonlySet<string>
): Binding | undefined {
  if (name === undefined) return
  typeNames.add(name)
  const schema = available?.has(name + 'Schema') ? name + 'Schema' : undefined
  if (schema) schemaNames.add(schema)
  return { type: aliases.get(name) ?? name, schema }
}

function checkedValue(expression: string, model?: Binding): string {
  if (!model) return expression
  return model.schema ? `${model.schema}.parse(${expression})` : `${expression} as ${model.type}`
}

function reader(name: string, info: StreamOperation, type: string, body: string[]): string {
  return [
    '/** Read incrementally. Breaking out of the loop closes the connection.',
    ...(info.deprecated ? [' * @deprecated'] : []),
    ' */',
    `export async function* ${name}(${info.sigParts.join(', ')}): AsyncGenerator<${type}, void, undefined> {`,
    ...body.map((line) => '  ' + line),
    '}',
  ].join('\n')
}

function eventReaders(info: StreamOperation, prelude: string[]): string {
  const {
    item,
    data,
    readers: [eventsName, itemsName],
  } = info
  const body = [...prelude]
  let eventType = 'EventStreamMessage'
  if (item) {
    eventType += ' & ' + item.type
    body.push('for await (const _event of parseEventStream(_stream)) {')
    if (item.schema) body.push(`  ${item.schema}.parse(_event)`)
    if (data) {
      eventType += ' & { parsedData: ' + data.type + ' }'
      body.push(
        '  let _value: unknown',
        '  try {',
        '    _value = JSON.parse(_event.data)',
        '  } catch {',
        "    throw new SyntaxError('Invalid JSON in event data')",
        '  }',
        `  const parsedData = ${checkedValue('_value', data)}`
      )
      body.push(`  yield { ..._event, parsedData } as ${eventType}`)
    } else {
      body.push(`  yield _event as ${eventType}`)
    }
    body.push('}')
  } else {
    body.push('yield* parseEventStream(_stream)')
  }
  const events = reader(eventsName, info, eventType, body)
  if (!data || !itemsName) return events

  const args = [...info.forwardedArgs, 'config'].join(', ')
  const items = reader(itemsName, info, data.type, [
    `for await (const _event of ${eventsName}(${args})) {`,
    '  yield _event.parsedData',
    '}',
  ])
  return events + '\n\n' + items
}

export function streamReaders(name: string, info: StreamOperation): string {
  const { item, blobRequest } = info
  const args = [
    ...info.forwardedArgs,
    `{ ...config, headers: { Accept: '${info.mediaType}', ...(config?.headers ?? getConfig().headers) } }`,
  ]
  const base = blobRequest ?? name
  const prelude = [
    `const _stream = ${blobRequest ? '(await ' : 'await '}${base}(${args.join(', ')})${blobRequest ? ')?.body' : ''}`,
    'if (_stream == null) return',
  ]
  if (info.kind === 'event-stream') return eventReaders(info, prelude)
  return reader(info.readers[0], info, item?.type ?? 'unknown', [
    ...prelude,
    'for await (const _item of parseJsonLines(_stream)) {',
    `  yield ${checkedValue('_item', item)}`,
    '}',
  ])
}
