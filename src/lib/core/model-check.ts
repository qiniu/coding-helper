import type { ITool } from '../tools/base-tool.js';
import { t } from '../i18n.js';

const MODEL_FAILURES = new Set([
  'codex_network', 'codex_timeout', 'codex_not_sse', 'codex_empty_body',
  'codex_stream_invalid', 'codex_stream_failed', 'codex_stream_incomplete', 'codex_stream_too_large',
]);
const HTTP_FAILURE = /^codex_http_([1-5][0-9]{2})$/;

// 只传递本地定义的错误码。适配器异常、响应正文和网关返回的错误码都可能含有凭据。
export function isModelFailure(reason: string): boolean {
  return MODEL_FAILURES.has(reason) || HTTP_FAILURE.test(reason);
}

export async function checkToolModel(tool: ITool, model: string, connection: { apiKey: string; baseUrl: string }): Promise<string | undefined> {
  try {
    const reason = await tool.checkModel?.(model, connection);
    if (reason === undefined) return;
    if (typeof reason === 'string' && isModelFailure(reason)) return reason;
  } catch { /* 不输出原始异常。 */ }
  return 'plan_validation_failed';
}

export function modelFailureMessage(reason: string): string {
  const status = HTTP_FAILURE.exec(reason)?.[1];
  if (!status) return t(MODEL_FAILURES.has(reason) ? reason : 'plan_validation_failed');
  const key = ['401', '403'].includes(status) ? 'codex_http_auth'
    : status === '402' ? 'codex_http_billing'
    : status === '429' ? 'codex_http_limit'
    : status.startsWith('5') || status === '408' ? 'codex_http_retry'
    : 'codex_http_rejected';
  return t(key, { status });
}
