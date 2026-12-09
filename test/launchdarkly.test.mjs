import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLdClient, LdApiError, LdRateLimitError } from '../src/launchdarkly.mjs';

/**
 * A client wired to a fake clock and a scripted list of responses. `sleep`
 * advances the clock instead of waiting. Each response is
 * { status, headers, body }.
 */
function setup(responses, options = {}) {
  const state = { time: 1_000_000, sleeps: [], requests: [] };
  const client = createLdClient({
    apiToken: 'token',
    now: () => state.time,
    sleep: async (ms) => { state.sleeps.push(ms); state.time += ms; },
    fetchImpl: async (url) => {
      state.requests.push(new URL(url).pathname);
      const next = responses.shift();
      if (!next) throw new Error(`unexpected request to ${url}`);
      return new Response(JSON.stringify(next.body ?? {}), { status: next.status ?? 200, headers: next.headers ?? {} });
    },
    ...options,
  });
  return { client, state };
}

const limits = ({ global, route, resetIn }, state) => ({
  ...(global === undefined ? {} : { 'X-Ratelimit-Global-Remaining': String(global) }),
  ...(route === undefined ? {} : { 'X-Ratelimit-Route-Remaining': String(route) }),
  'X-Ratelimit-Reset': String(state.time + resetIn),
});

test('sends requests normally while budget remains', async () => {
  const responses = [];
  const { client, state } = setup(responses);
  responses.push(
    { headers: limits({ global: 50, route: 5, resetIn: 10_000 }, state), body: { _id: 'a' } },
    { headers: limits({ global: 49, route: 4, resetIn: 10_000 }, state), body: { _id: 'b' } },
  );
  assert.deepEqual(await client.getApprovalRequest('a'), { _id: 'a' });
  assert.deepEqual(await client.getApprovalRequest('b'), { _id: 'b' });
  assert.deepEqual(state.sleeps, []);
  assert.equal(state.requests.length, 2);
});

test('the per-token budget header LaunchDarkly actually sends is honoured', async () => {
  const responses = [];
  const { client, state } = setup(responses);
  responses.push({
    headers: {
      'X-Ratelimit-Auth-Token-Remaining': '0',
      'X-Ratelimit-Route-Remaining': '999',
      'X-Ratelimit-Reset': String(state.time + 60_000),
    },
    body: {},
  });
  await client.getApprovalRequest('a');
  await assert.rejects(client.getMember('m'), LdRateLimitError);
  assert.equal(state.requests.length, 1);
});

test('waits for the reset when the route budget is spent and the wait is short', async () => {
  const responses = [];
  const { client, state } = setup(responses);
  responses.push(
    { headers: limits({ global: 50, route: 0, resetIn: 2_000 }, state), body: { _id: 'a' } },
    { headers: limits({ global: 49, route: 9, resetIn: 10_000 }, state), body: { _id: 'b' } },
  );
  await client.getApprovalRequest('a');
  assert.deepEqual(await client.getApprovalRequest('b'), { _id: 'b' });
  assert.deepEqual(state.sleeps, [2_000]);
});

test('does not send while the budget is spent and the reset is too far away', async () => {
  const responses = [];
  const { client, state } = setup(responses);
  responses.push({ headers: limits({ global: 0, route: 5, resetIn: 60_000 }, state), body: { _id: 'a' } });
  await client.getApprovalRequest('a');

  await assert.rejects(client.getMember('m'), (error) => {
    assert.ok(error instanceof LdRateLimitError);
    assert.equal(error.retryAt, 1_060_000);
    return true;
  });
  assert.equal(state.requests.length, 1, 'no request was sent while the global budget was spent');
  assert.deepEqual(state.sleeps, []);
});

test('sends again once the reset time has passed', async () => {
  const responses = [];
  const { client, state } = setup(responses);
  responses.push(
    { headers: limits({ global: 0, route: 5, resetIn: 60_000 }, state), body: {} },
    { body: { _id: 'm' } },
  );
  await client.getApprovalRequest('a');
  state.time += 60_001;
  assert.deepEqual(await client.getMember('m'), { _id: 'm' });
});

test('route budgets are tracked separately', async () => {
  const responses = [];
  const { client, state } = setup(responses);
  responses.push(
    { headers: limits({ global: 50, route: 0, resetIn: 60_000 }, state), body: {} },
    { headers: limits({ global: 49, route: 9, resetIn: 60_000 }, state), body: { _id: 'm' } },
  );
  await client.getApprovalRequest('a');
  assert.deepEqual(await client.getMember('m'), { _id: 'm' });
  await assert.rejects(client.getApprovalRequest('b'), LdRateLimitError);
  assert.equal(state.requests.length, 2);
});

test('requests in flight count against the known budget', async () => {
  const responses = [];
  const { client, state } = setup(responses);
  responses.push({ headers: limits({ global: 50, route: 1, resetIn: 60_000 }, state), body: {} });
  await client.getApprovalRequest('a');

  // One request left: the first of two concurrent calls takes it.
  responses.push({ body: { _id: 'b' } });
  const results = await Promise.allSettled([client.getApprovalRequest('b'), client.getApprovalRequest('c')]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  assert.ok(results[1].reason instanceof LdRateLimitError);
  assert.equal(state.requests.length, 2);
});

test('a 429 with a short Retry-After is retried after waiting', async () => {
  const { client, state } = setup([
    { status: 429, headers: { 'Retry-After': '2' } },
    { body: { _id: 'a' } },
  ]);
  assert.deepEqual(await client.getApprovalRequest('a'), { _id: 'a' });
  assert.deepEqual(state.sleeps, [2_000]);
  assert.equal(state.requests.length, 2);
});

test('a 429 with a long Retry-After fails and blocks the route until then', async () => {
  const { client, state } = setup([{ status: 429, headers: { 'Retry-After': '30' } }]);
  await assert.rejects(client.getApprovalRequest('a'), (error) => {
    assert.ok(error instanceof LdRateLimitError);
    assert.equal(error.retryAt, 1_030_000);
    return true;
  });
  await assert.rejects(client.getApprovalRequest('a'), LdRateLimitError);
  assert.equal(state.requests.length, 1, 'the second call was not sent');
  assert.deepEqual(state.sleeps, []);
});

test('a 429 without Retry-After uses X-Ratelimit-Reset', async () => {
  const responses = [];
  const { client, state } = setup(responses);
  responses.push(
    { status: 429, headers: { 'X-Ratelimit-Reset': String(state.time + 1_500) } },
    { body: { _id: 'a' } },
  );
  assert.deepEqual(await client.getApprovalRequest('a'), { _id: 'a' });
  assert.deepEqual(state.sleeps, [1_500]);
});

test('repeated 429s stop once the wait budget for the call is used up', async () => {
  const { client, state } = setup([
    { status: 429, headers: { 'Retry-After': '3' } },
    { status: 429, headers: { 'Retry-After': '3' } },
  ]);
  await assert.rejects(client.getApprovalRequest('a'), LdRateLimitError);
  assert.deepEqual(state.sleeps, [3_000]);
  assert.equal(state.requests.length, 2);
});

test('404 returns null and other errors throw', async () => {
  const { client } = setup([{ status: 404 }, { status: 500 }]);
  assert.equal(await client.getApprovalRequest('missing'), null);
  await assert.rejects(client.getApprovalRequest('broken'), LdApiError);
});
