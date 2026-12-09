import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { toNodeListener } from '../src/adapters/node-http.mjs';

// The adapters only translate requests, so an echo app is enough to test them.
const echo = async (request) => {
  const url = new URL(request.url);
  return new Response(
    JSON.stringify({
      method: request.method,
      path: url.pathname,
      query: url.search,
      auth: request.headers.get('authorization'),
      body: await request.text(),
    }),
    { status: 201, headers: { 'content-type': 'application/json' } },
  );
};

test('node listener passes method, path, query, headers and body through', async (t) => {
  const server = createServer(toNodeListener(echo)).listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;

  const post = await fetch(`${base}/api/approvals`, { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{"_id":"1"}' });
  assert.equal(post.status, 201);
  assert.deepEqual(await post.json(), { method: 'POST', path: '/api/approvals', query: '', auth: 'Bearer k', body: '{"_id":"1"}' });

  const get = await fetch(`${base}/approvals?approvalID=1`);
  assert.deepEqual(await get.json(), { method: 'GET', path: '/approvals', query: '?approvalID=1', auth: null, body: '' });
});

test('node listener uses rawBody when the host has already read the stream', async () => {
  let status;
  let sent;
  const res = { writeHead: (code) => { status = code; }, end: (text) => { sent = JSON.parse(text); } };
  await toNodeListener(echo)({ method: 'POST', url: '/api/approvals', headers: {}, rawBody: Buffer.from('{"_id":"2"}') }, res);
  assert.equal(status, 201);
  assert.equal(sent.body, '{"_id":"2"}');
});

test('node listener rejects payloads exceeding maxBodyBytes', async () => {
  let status;
  let sent;
  const res = { writeHead: (code) => { status = code; }, end: (text) => { sent = JSON.parse(text); } };
  await toNodeListener(echo, { maxBodyBytes: 8 })({ method: 'POST', url: '/api/approvals', headers: {}, rawBody: Buffer.from('0123456789') }, res);
  assert.equal(status, 413);
  assert.deepEqual(sent, { error: 'Payload too large.' });
});

test('node listener preserves array-valued headers', async () => {
  let status;
  let sent;
  const res = { writeHead: (code) => { status = code; }, end: (text) => { sent = JSON.parse(text); } };
  await toNodeListener(echo)({ method: 'GET', url: '/api/approvals', headers: { authorization: ['Bearer a', 'Bearer b'] } }, res);
  assert.equal(status, 201);
  assert.equal(sent.auth, 'Bearer a, Bearer b');
});

test('lambda adapter translates a Function URL event', async (t) => {
  const prevKey = process.env.APPROVAL_API_KEY;
  const prevToken = process.env.LD_API_TOKEN;
  t.after(() => {
    if (prevKey === undefined) delete process.env.APPROVAL_API_KEY;
    else process.env.APPROVAL_API_KEY = prevKey;
    if (prevToken === undefined) delete process.env.LD_API_TOKEN;
    else process.env.LD_API_TOKEN = prevToken;
  });
  process.env.APPROVAL_API_KEY = 'k';
  process.env.LD_API_TOKEN = 't';
  const { handler } = await import('../src/adapters/aws-lambda.mjs');

  const unauthorised = await handler({
    requestContext: { http: { method: 'GET' } },
    rawPath: '/api/approvals/abc/status',
    rawQueryString: '',
    headers: { authorization: 'Bearer wrong' },
  });
  assert.equal(unauthorised.statusCode, 401);

  const cancelled = await handler({
    requestContext: { http: { method: 'POST' } },
    rawPath: '/api/approvals/abc/cancel',
    rawQueryString: '',
    headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
    body: Buffer.from('').toString('base64'),
    isBase64Encoded: true,
  });
  assert.equal(cancelled.statusCode, 200);
  assert.deepEqual(JSON.parse(cancelled.body), { status: { value: 'cancelled', display: 'Cancelled' } });
  assert.equal(cancelled.headers['content-type'], 'application/json');
});
