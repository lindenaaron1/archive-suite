/** The made-up Meta for tests: errors as the Graph API gives them, and signed webhooks. */
import type { HookRequest } from '../../core/contract.js';
import { answerJson, type FakeAnswer } from '../../core/testkit.js';
import { hmac } from '../../core/webhook.js';

export const graphError = (code: number, status = 400, subcode?: number): FakeAnswer => answerJson({ error: { message: 'made up', type: 'OAuthException', code, ...(subcode ? { error_subcode: subcode } : {}), fbtrace_id: 'A1' } }, status);

export function metaPost(secret: string, body: object): HookRequest {
  const text = Buffer.from(JSON.stringify(body));
  return { method: 'POST', path: '', query: {}, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${hmac('sha256', secret, text)}` }, body: text };
}

export const metaProof = (key: string): HookRequest => ({ method: 'GET', path: '', query: { 'hub.mode': 'subscribe', 'hub.challenge': '1158201444', 'hub.verify_token': key }, headers: {}, body: new Uint8Array() });
