// AWS Lambda adapter (Function URL or API Gateway HTTP API, payload format 2.0;
// also accepts API Gateway REST API events). Handler: src/adapters/aws-lambda.handler

import { createAppFromEnv } from '../app.mjs';

let app;

export async function handler(event) {
  app ??= createAppFromEnv();
  const method = event.requestContext?.http?.method ?? event.httpMethod ?? 'GET';
  const path = event.rawPath ?? event.path ?? '/';
  const query = event.rawQueryString ?? new URLSearchParams(event.queryStringParameters ?? {}).toString();
  const hasBody = !['GET', 'HEAD'].includes(method) && event.body != null;
  const body = hasBody ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body) : undefined;
  const headers = Object.entries(event.headers ?? {}).filter(([, value]) => value != null);

  const response = await app(new Request(`https://lambda.invalid${path}${query ? `?${query}` : ''}`, { method, headers, body }));
  return { statusCode: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
}
