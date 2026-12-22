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

test('Responses accepts only a completed response or the probe output budget limit', () => {
  const incomplete = reason => 'data: ' + JSON.stringify({
    type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason } },
  }) + '\n\n';
  assert.equal(compatible(incomplete('max_output_tokens')), true);
  assert.equal(compatible('event: response.completed\ndata: {"response":{"status":"completed"}}\n\n'), true);
  for (const text of [
    'event: response.completed\ndata: {}\n\n', 'event: response.completed\ndata: {"status":"failed"}\n\n',
    '', ': heartbeat\n\n', incomplete('content_filter'), incomplete(), 'data: [DONE]\n\n',
    'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
    'data: {"type":"response.created"}\n\n', 'data: {"choices":[]}\n\n' + completed,
    'data: {"type":"response.completed","response":{"error":{"code":"failed"}}}\n\n',
    'event: response.incomplete\n' + completed, 'data: broken\n\n' + completed,
    'data: {"type":"response.incomplete","reason":"max_output_tokens"}\n\n',
  ]) assert.equal(compatible(text), false, text);
});

test('Codex uses the configured Responses endpoint and classifies transport and protocol failures', async t => {
  const { CodexTool } = await import('../dist/lib/tools/codex-tool.js');
  const tool = new CodexTool();
  const connection = { baseUrl: 'https://mock.invalid/intl/', apiKey: 'sk-dummy' };
  const model = 'openai/gpt-6.3-astra';
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const sse = body => new Response(body, { headers: { 'content-type': 'Text/Event-Stream; charset=utf-8' } });
  const cases = [
    [() => sse(completed), undefined],
    [() => new Response('private', { status: 429 }), 'codex_http_429'],
    [() => new Response('private', { status: 503 }), 'codex_http_503'],
    [() => new Response(completed), 'codex_not_sse'],
    [() => sse(null), 'codex_empty_body'],
    [() => sse('data: {"type":"error","message":"private"}\n\n'), 'codex_stream_failed'],
    [() => sse('data: {"type":"response.failed"}\n\n'), 'codex_stream_failed'],
    [() => sse('data: [DONE]\n\n'), 'codex_stream_incomplete'],
    [() => sse('data: private\n\n'), 'codex_stream_invalid'],
    [() => sse(Uint8Array.of(255)), 'codex_stream_invalid'],
    [() => sse(new ReadableStream({ start(controller) { controller.error(Error('private')); } })), 'codex_network'],
    [() => { throw Error('sk-dummy private'); }, 'codex_network'],
    [() => { throw new DOMException('private', 'TimeoutError'); }, 'codex_timeout'],
  ];
  for (const [respond, expected] of cases) {
    let request;
    globalThis.fetch = async (url, options) => { request = { url, options }; return respond(); };
    assert.equal(await tool.checkModel(model, connection), expected);
    assert.equal(request.url, 'https://mock.invalid/intl/bypass/openai/v1/responses');
    assert.equal(request.options.method, 'POST');
    assert.equal(request.options.headers.Authorization, 'Bearer sk-dummy');
    assert.deepEqual(JSON.parse(request.options.body), { model, input: 'hi', stream: true, store: false, max_output_tokens: 16 });
  }
});

test('large metadata before the terminal is consumed incrementally and oversized streams are cancelled', async () => {
  const prefix = 'data: {"type":"response.created","padding":"' + 'x'.repeat(70000) + '"}\n\n';
  assert.equal(await readResponsesStream(new Response(prefix + completed).body), undefined);
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(Buffer.from(prefix)); },
    cancel() { cancelled = true; },
  });
  assert.equal(await readResponsesStream(body), 'codex_stream_too_large');
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test('a failure in a later chunk overrides completion and [DONE] releases a live reader', async () => {
  for (const [tail, expected] of [
    ['data: {"type":"response.failed"}\n\n', 'codex_stream_failed'],
    ['data: [DONE]\n\n', undefined],
  ]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(completed));
        controller.enqueue(Buffer.from(tail));
      },
      cancel() { cancelled = true; },
    });
    assert.equal(await readResponsesStream(body), expected);
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  }
});

test('arbitrary adapter errors never become public model check reasons', async () => {
  const { checkToolModel } = await import('../dist/lib/core/model-check.js');
  for (const checkModel of [
    async () => { throw Error('sk-private'); },
    async () => 'codex_network\nsk-private',
    async () => 'codex_http_401 sk-private',
    async () => 'codex_http_123456',
  ]) {
    assert.equal(await checkToolModel({ checkModel }, 'model', { apiKey: 'sk-private', baseUrl: 'https://mock.invalid' }), 'plan_validation_failed');
  }
});
