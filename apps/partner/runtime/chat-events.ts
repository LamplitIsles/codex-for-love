import { Events, makeSchema, Schema, State } from '@livestore/livestore'
import { EventSequenceNumber } from '@livestore/common/schema'

const id = Schema.String.check(Schema.isNonEmpty())
const nullableId = Schema.NullOr(id)
const render = Schema.Struct({
  source: Schema.optionalKey(Schema.Json),
  images: Schema.optionalKey(Schema.Array(Schema.Json)),
  files: Schema.optionalKey(Schema.Array(Schema.Json)),
  voice: Schema.optionalKey(Schema.Json),
  ui: Schema.optionalKey(Schema.Json),
  imageState: Schema.optionalKey(Schema.Literals(['preparing', 'ready', 'failed', 'unknown'])),
})

const common = {
  sessionId: id,
  messageId: id,
  orderKey: id,
  createdAt: Schema.Number,
  turnId: nullableId,
  operationId: nullableId,
  text: Schema.String,
  render,
}

export const chatSource = Events.synced({
  name: 'v1.ChatSource',
  schema: Schema.Struct({ ...common, role: Schema.Literals(['user', 'agent', 'notice']) }),
})
export const replySegmentPublished = Events.synced({
  name: 'v1.ReplySegmentPublished',
  schema: Schema.Struct({ ...common, segmentIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
})

export const chatRows = State.SQLite.table({
  name: 'chat_rows',
  columns: {
    id: State.SQLite.text({ primaryKey: true }),
    sessionId: State.SQLite.text(),
    messageId: State.SQLite.text(),
    orderKey: State.SQLite.text(),
    segmentIndex: State.SQLite.integer(),
    createdAt: State.SQLite.real(),
    turnId: State.SQLite.text({ nullable: true }),
    operationId: State.SQLite.text({ nullable: true }),
    role: State.SQLite.text(),
    displayText: State.SQLite.text(),
    renderJson: State.SQLite.text(),
    // Local writer metadata for looking up this event in the confirmed log.
    eventSeq: State.SQLite.text(),
  },
  indexes: [{ name: 'chat_rows_order', columns: ['sessionId', 'orderKey', 'segmentIndex'], isUnique: true }],
})

export function normalizeChatDisplayText(text: string) {
  return text.replaceAll('\u0000', '')
}

function row(value: typeof chatSource.schema.Type | typeof replySegmentPublished.schema.Type,
  { event }: { event: { seqNum: EventSequenceNumber.Client.Composite } }) {
  const { render, text, ...data } = value
  const segmentIndex = 'segmentIndex' in data ? data.segmentIndex : -1
  return chatRows.insert({
    ...data, segmentIndex,
    displayText: normalizeChatDisplayText(text),
    id: JSON.stringify([data.sessionId, data.messageId, segmentIndex]),
    role: 'role' in data ? data.role : 'agent',
    renderJson: JSON.stringify(render),
    eventSeq: EventSequenceNumber.Client.toString(event.seqNum),
  })
}

const events = { chatSource, replySegmentPublished }
export const chatSchema = makeSchema({
  events,
  state: State.SQLite.makeState({
    tables: { chatRows },
    materializers: State.SQLite.materializers(events, {
      'v1.ChatSource': row,
      'v1.ReplySegmentPublished': row,
    }),
  }),
})
