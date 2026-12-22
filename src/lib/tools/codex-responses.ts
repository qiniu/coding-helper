import { isRecord } from './openai-compat-tool.js';

// 短探测也可能带有较大的推理元数据，限制整条流的字节数和读取时间。
const MAX_STREAM_BYTES = 1024 * 1024;

type StreamFailure = 'codex_stream_failed' | 'codex_stream_incomplete' | 'codex_stream_invalid';

// SSE 以空行派发事件。跨块保留未结束的行，CRLF 即使被拆开也只算一次换行。
class ResponsesStream {
  private line = '';
  private afterCR = false;
  private name = '';
  private data: string[] = [];
  completed = false;
  done = false;

  push(text: string): StreamFailure | undefined {
    for (const char of text) {
      if (this.afterCR && char === '\n') { this.afterCR = false; continue; }
      this.afterCR = char === '\r';
      if (char !== '\r' && char !== '\n') { this.line += char; continue; }
      const line = this.line;
      this.line = '';
      if (!line) {
        const failure = this.dispatch();
        this.name = '';
        this.data = [];
        if (failure) return failure;
      } else {
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') this.name = value;
        if (field === 'data') this.data.push(value);
      }
    }
  }

  private dispatch(): StreamFailure | undefined {
    const data = this.data.join('\n').trim();
    if (['error', 'response.failed', 'response.cancelled'].includes(this.name)) return 'codex_stream_failed';
    if (!data) return;
    if (data === '[DONE]') {
      if (!this.completed) return 'codex_stream_incomplete';
      this.done = true;
      return;
    }
    let event: unknown;
    try { event = JSON.parse(data); } catch { return 'codex_stream_invalid'; }
    if (!isRecord(event)) return 'codex_stream_invalid';
    const response = event.response;
    if (response !== undefined && !isRecord(response)) return 'codex_stream_invalid';
    const type = event.type === undefined ? this.name : event.type;
    if (event.error != null || response?.error != null || type === 'error' ||
        type === 'response.failed' || type === 'response.cancelled' ||
        response?.status === 'failed' || response?.status === 'cancelled') return 'codex_stream_failed';
    if (this.completed || typeof type !== 'string' || !type.startsWith('response.') ||
        (this.name && this.name !== 'message' && this.name !== type)) return 'codex_stream_invalid';

    if (type === 'response.completed' || type === 'response.incomplete') {
      // 部分网关只在 event 行标注类型，此时还需核对载荷里的终态，不能仅凭事件名放行。
      const expected = type === 'response.completed' ? 'completed' : 'incomplete';
      if ((event.type === undefined && (response?.status ?? event.status) !== expected) ||
          (event.status !== undefined && event.status !== expected) ||
          (response?.status !== undefined && response.status !== expected)) return 'codex_stream_invalid';
    }
    if (type === 'response.completed') {
      if (response?.incomplete_details != null || event.incomplete_details != null) return 'codex_stream_invalid';
      this.completed = true;
    } else if (type === 'response.incomplete') {
      // 仅允许本次探测主动设置的小输出预算造成的截断。
      const details = response?.incomplete_details;
      if (!isRecord(details) || details.reason !== 'max_output_tokens') return 'codex_stream_incomplete';
      this.completed = true;
    }
  }
}

export function isCodexCompatibleStream(text: string): boolean {
  const stream = new ResponsesStream();
  return !stream.push(text.replace(/^\uFEFF/, '')) && stream.completed;
}

export async function readResponsesStream(body: ReadableStream<Uint8Array>): Promise<string | undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const stream = new ResponsesStream();
  let size = 0;
  try {
    while (!stream.done) {
      const { value, done } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > MAX_STREAM_BYTES) return 'codex_stream_too_large';
      let text: string;
      try { text = decoder.decode(value, { stream: !done }); }
      catch { return 'codex_stream_invalid'; }
      const failure = stream.push(text);
      if (failure) return failure;
      if (done) break;
    }
    return stream.completed ? undefined : 'codex_stream_incomplete';
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
