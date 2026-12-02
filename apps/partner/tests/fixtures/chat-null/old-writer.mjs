import { openChatSyncWriter } from '../../../runtime/chat-sync-writer.ts';
import { chatSource, replySegmentPublished } from './old-chat-events.ts';
import { createS2Records } from '../../../runtime/s2-records.ts';
const [base, directory] = process.argv.slice(2);
const config = { basin: 'fixture', token: 'fixture', basinBase: base, accountBase: base, lite: true };
const writer = await openChatSyncWriter(config, 'null-fixture', directory);
try {
  const common = { sessionId: 's', createdAt: 1, turnId: 'turn', operationId: null, render: {} };
  writer.store.commit(chatSource({ ...common, orderKey: 'a0', messageId: 'old-input', role: 'user', text: '前\u0000后 🌿' }));
  writer.store.commit(replySegmentPublished({ ...common, orderKey: 'a1', messageId: 'old-reply', segmentIndex: 0, text: 'First\u0000 suffix.\n' }));
  const rows = writer.store.query({ query: 'SELECT text FROM chat_rows ORDER BY orderKey', bindValues: [] });
  if (rows[0]?.text !== '前' || rows[1]?.text !== 'First') throw new Error('old schema did not reproduce truncation');
  const records = createS2Records(config, 'null-fixture');
  const deadline = Date.now() + 15000;
  for (;;) {
    const tail = await records.tailBoundary();
    if (tail?.event.seqNum === 2) break;
    if (Date.now() > deadline) throw new Error('old writer did not confirm events');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
} finally { await writer.close(); }
