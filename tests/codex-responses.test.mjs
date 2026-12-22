import assert from 'node:assert/strict';
import test from 'node:test';
import { isCodexCompatibleStream as compatible, readResponsesStream } from '../dist/lib/tools/codex-responses.js';

const completed = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';

test('Responses parses SSE frames across split CRLF, multi-line data and UTF-8', async () => {
  const wire = '\uFEFF: 中文\n\nid: 1\nevent: response.completed\ndata: {"type":\ndata: "response.completed"}\n\ndata: [DONE]\n\n';
  for (const separator of ['\r\n', '\r', '\n']) {
    const text = wire.replaceAll('\n', separator);
    assert.equal(compatible(text), true);
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of Buffer.from(text)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    assert.equal(await readResponsesStream(stream), undefined);
  }
});

test('Responses rejects partial, contradictory and failed events', () => {
  for (const text of [
    completed.trimEnd(), completed.trimEnd() + '\n', 'event: error\n' + completed,
    completed.replace('"completed"', '"failed"'), completed.replace('"completed"', '"incomplete"'),
    'data: [DONE]\n\n' + completed, 'data: {"type":"response.failed"}\n\n' + completed,
    completed + 'data: {"type":"error"}\n\n',
  ]) assert.equal(compatible(text), false, text);
});
