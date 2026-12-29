import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { ApiReply, ApiRequest } from '../core/api/router.js';

export function requestOf(e: APIGatewayProxyEventV2): ApiRequest {
  return {
    method: e.requestContext.http.method,
    path: e.rawPath,
    query: new URLSearchParams(e.rawQueryString),
    headers: Object.fromEntries(Object.entries(e.headers).map(([k, v]) => [k.toLowerCase(), v ?? ''])),
    body: Buffer.from(e.body ?? '', e.isBase64Encoded ? 'base64' : 'utf8'),
  };
}

/** Lambda can hand back about 6 MB. */
const MOST = 5_500_000;

export function answerOf(r: ApiReply): APIGatewayProxyStructuredResultV2 {
  const body = r.body === undefined ? undefined : Buffer.from(r.body);
  if (body && body.length > MOST) return { statusCode: 413, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body: JSON.stringify({ error: 'This is too large to show. Download it instead.' }) };
  return { statusCode: r.status, headers: r.headers, body: body?.toString('utf8') };
}
