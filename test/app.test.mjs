import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configFromEnv, createApp } from '../src/app.mjs';
import { createLdClient, LdRateLimitError } from '../src/launchdarkly.mjs';

const API_KEY = 'test-key';
const silent = { info() {}, error() {} };

const creationBody = {
  _site: { href: 'https://app.launchdarkly.com/projects/default/approvals/abc123' },
  _id: 'abc123',
  project: { name: 'Default', key: 'default', tags: [] },
  environment: { name: 'Production', key: 'production', tags: [] },
  flag: { name: 'Pricing', key: 'pricing', tags: [] },
  shortDescription: 'Jane requested approval for changes to the flag Pricing',
  timestamp: '1746196607127',
  approvalFormVariables: {},
  comment: '',
};

/** Fake LaunchDarkly account; fields can be changed between requests. */
function setup(overrides = {}, config = {}) {
  const account = {
    approval: {
      _id: 'abc123',
      requestorId: 'member-1',
      resourceId: 'proj/default:env/production:flag/pricing',
      instructions: [{ kind: 'updateRuleVariationOrRollout', ruleId: 'r-vic', variationId: 'v1' }],
    },
    rules: [{ _id: 'r-vic', description: 'victoria' }],
    member: { _id: 'member-1', email: 'jane@example.com', teams: [{ key: 'victoria-owners', name: 'Victoria Owners' }] },
    calls: [],
    ...overrides,
  };
  const ld = {
    async getApprovalRequest(id) { account.calls.push(`approval:${id}`); return account.approval; },
    async getFlagRules(...args) { account.calls.push(`flag:${args.join('/')}`); return account.rules; },
    async getMember(id) { account.calls.push(`member:${id}`); return account.member; },
  };
  const logged = [];
  const log = { info: (line) => logged.push(JSON.parse(line)), error() {} };
  const app = createApp({ ld, log, config: { apiKey: API_KEY, teamSuffix: '-owners', nonRuleChangePolicy: 'decline', ...config } });
  const call = async (method, path, { body, auth = `Bearer ${API_KEY}`, query } = {}) => {
    const url = new URL(`https://approvals.example${path}`);
    for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
    const response = await app(new Request(url, {
      method,
      headers: auth ? { authorization: auth } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const isJson = response.headers.get('content-type').startsWith('application/json');
    return { status: response.status, body: isJson ? await response.json() : await response.text() };
  };
  return { account, call, logged };
}

test('creation approves a rule change by a member of the rule team', async () => {
  const { account, call } = setup();
  const response = await call('POST', '/api/approvals', { body: creationBody });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { _id: 'abc123', status: { value: 'approved', display: 'Approved by team check' } });
  assert.deepEqual(account.calls, ['approval:abc123', 'flag:default/pricing/production', 'member:member-1']);
});

test('creation declines when the requester is not in the rule team', async () => {
  const { call } = setup({ member: { _id: 'member-1', email: 'sam@example.com', teams: [{ key: 'queensland-owners', name: 'QLD' }] } });
  const response = await call('POST', '/api/approvals', { body: creationBody });
  assert.equal(response.body.status.value, 'declined');
});

test('stays pending until LaunchDarkly has saved the approval request, then decides on a status poll', async () => {
  const { account, call } = setup();
  const saved = account.approval;
  account.approval = null;

  const created = await call('POST', '/api/approvals', { body: creationBody });
  assert.deepEqual(created.body.status, { value: 'pending', display: 'Pending team check' });

  account.approval = saved;
  const polled = await call('GET', '/api/approvals/abc123/status');
  assert.equal(polled.body.status.value, 'approved');
});

test('status is decided live, with no creation request needed first', async () => {
  const { account, call } = setup();
  assert.equal((await call('GET', '/api/approvals/abc123/status')).body.status.value, 'approved');

  account.member.teams = [];
  assert.equal((await call('GET', '/api/approvals/abc123/status')).body.status.value, 'declined');
});

test('an applied request stays approved even though the flag has since changed', async () => {
  const { account, call } = setup();
  account.approval.appliedDate = 1746196607127;
  account.rules = [];
  account.calls.length = 0;

  const polled = await call('GET', '/api/approvals/abc123/status');
  assert.deepEqual(polled.body.status, { value: 'approved', display: 'Applied' });
  assert.deepEqual(account.calls, ['approval:abc123']);
});

test('a LaunchDarkly API failure leaves the request pending for retry', async () => {
  const app = createApp({
    log: silent,
    config: { apiKey: API_KEY, teamSuffix: '-owners', nonRuleChangePolicy: 'decline' },
    ld: createLdClient({ apiToken: 't', fetchImpl: async () => new Response('nope', { status: 500 }) }),
  });
  const response = await app(new Request('https://approvals.example/api/approvals', {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify(creationBody),
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status.value, 'pending');
});

test('a requester who is not an account member is declined', async () => {
  const { call } = setup({ member: null });
  const response = await call('POST', '/api/approvals', { body: creationBody });
  assert.equal(response.body.status.value, 'declined');
});

test('segment and experiment approval requests follow the non-rule policy', async () => {
  const { account, call } = setup();
  account.approval.resourceId = 'proj/default:env/production:segment/beta-users';
  const { flag, ...rest } = creationBody;
  const response = await call('POST', '/api/approvals', { body: { ...rest, segment: { name: 'Beta', key: 'beta-users', tags: [] } } });
  assert.equal(response.body.status.value, 'declined');
  assert.deepEqual(account.calls, ['approval:abc123']);
});

test('the creation body locates the flag when the approval has no resourceId', async () => {
  const { account, call } = setup();
  delete account.approval.resourceId;
  const response = await call('POST', '/api/approvals', { body: creationBody });
  assert.equal(response.body.status.value, 'approved');
  assert.ok(account.calls.includes('flag:default/pricing/production'));
});

test('cancel and apply acknowledge without calling LaunchDarkly', async () => {
  const { account, call } = setup();
  assert.deepEqual((await call('POST', '/api/approvals/abc123/apply')).body.status, { value: 'approved', display: 'Applied' });
  assert.deepEqual((await call('POST', '/api/approvals/abc123/cancel')).body.status, { value: 'cancelled', display: 'Cancelled' });
  assert.deepEqual(account.calls, []);
});

test('API routes require the bearer token', async () => {
  const { call } = setup();
  assert.equal((await call('POST', '/api/approvals', { body: creationBody, auth: null })).status, 401);
  assert.equal((await call('GET', '/api/approvals/abc123/status', { auth: 'Bearer wrong' })).status, 401);
  assert.equal((await call('GET', '/api/members')).status, 200);
});

test('bad requests', async () => {
  const { call } = setup();
  assert.equal((await call('POST', '/api/approvals', { body: {} })).status, 400);
  assert.equal((await call('GET', '/api/approvals/%E0%A4%A/status')).status, 400);
  assert.equal((await call('GET', '/api/unknown')).status, 404);
  assert.equal((await call('POST', '//api/approvals/', { body: creationBody })).status, 200);
});

test('healthz returns 200 without auth', async () => {
  const { call } = setup();
  const res = await call('GET', '/healthz', { auth: null });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { status: 'ok' });
});

test('missing project or environment key does not call getFlagRules with undefined', async () => {
  const { account, call } = setup();
  account.approval.resourceId = 'flag/pricing';
  const res = await call('GET', '/api/approvals/abc123/status');
  assert.equal(res.status, 200);
  assert.equal(res.body.status.value, 'pending');
  assert.deepEqual(account.calls, ['approval:abc123']);
});

test('review page shows the decision, escapes content, and does not write decision audit logs', async () => {
  const infos = [];
  const ld = {
    async getApprovalRequest() {
      return {
        _id: 'abc123',
        description: '<script>alert(1)</script>',
        requestorId: 'member-1',
        resourceId: 'proj/default:env/production:flag/pricing',
        instructions: [{ kind: 'updateRuleVariationOrRollout', ruleId: 'r-vic', variationId: 'v1' }],
      };
    },
    async getFlagRules() { return [{ _id: 'r-vic', description: 'victoria' }]; },
    async getMember() { return { _id: 'member-1', email: 'jane@example.com', teams: [{ key: 'victoria-owners', name: 'Victoria Owners' }] }; },
  };
  const app = createApp({
    ld,
    log: { info: (msg) => infos.push(msg), error() {} },
    config: { apiKey: API_KEY, teamSuffix: '-owners', nonRuleChangePolicy: 'decline' },
  });
  const res = await app(new Request('https://approvals.example/approvals?approvalID=abc123'));
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.match(body, /Approved by team check/);
  assert.match(body, /victoria-owners/);
  assert.ok(!body.includes('<script>'));
  assert.equal(infos.length, 0);

  const missing = await app(new Request('https://approvals.example/approvals'));
  assert.equal(missing.status, 404);
});

test('a rate-limited LaunchDarkly call leaves the request pending and says why on the review page', async () => {
  const app = createApp({
    log: silent,
    config: { apiKey: API_KEY, teamSuffix: '-owners', nonRuleChangePolicy: 'decline' },
    ld: { async getApprovalRequest() { throw new LdRateLimitError('/api/v2/approval-requests/abc123', Date.now() + 60_000); } },
  });
  const status = await app(new Request('https://approvals.example/api/approvals/abc123/status', { headers: { authorization: `Bearer ${API_KEY}` } }));
  assert.equal((await status.json()).status.value, 'pending');
  const page = await app(new Request('https://approvals.example/approvals?approvalID=abc123'));
  assert.match(await page.text(), /rate limit was reached/);
});

test('TEAM_SUFFIX comes from the environment, defaults to -owners, and may be empty', () => {
  const base = { APPROVAL_API_KEY: 'k', LD_API_TOKEN: 't' };
  assert.equal(configFromEnv(base).teamSuffix, '-owners');
  assert.equal(configFromEnv({ ...base, TEAM_SUFFIX: '-managers' }).teamSuffix, '-managers');
  assert.equal(configFromEnv({ ...base, TEAM_SUFFIX: '' }).teamSuffix, '');
});

const ALWAYS = { alwaysApproveTeams: ['incident-management', 'release-management'] };

test('a member of an always-approve team may change a rule owned by another team', async () => {
  const member = { _id: 'member-1', email: 'sam@example.com', teams: [{ key: 'release-management', name: 'Release Management' }] };
  const { account, call, logged } = setup({ member }, ALWAYS);
  const response = await call('POST', '/api/approvals', { body: creationBody });
  assert.equal(response.body.status.value, 'approved');
  assert.deepEqual(account.calls, ['approval:abc123', 'member:member-1'], 'the flag is not looked up');
  assert.equal(logged[0].alwaysApproveTeam, 'release-management');
  assert.match(logged[0].reason, /release-management, which may approve any change/);
});

test('an always-approve team also covers changes that are not rule changes', async () => {
  const member = { _id: 'member-1', email: 'sam@example.com', teams: [{ key: 'incident-management', name: 'IM' }] };
  const { account, call } = setup({ member }, ALWAYS);
  account.approval.instructions = [{ kind: 'turnFlagOff' }];
  assert.equal((await call('GET', '/api/approvals/abc123/status')).body.status.value, 'approved');

  account.approval.resourceId = 'proj/default:env/production:segment/beta-users';
  assert.equal((await call('GET', '/api/approvals/abc123/status')).body.status.value, 'approved');
});

test('with always-approve teams set, other members still get the normal rule team check', async () => {
  const { account, call } = setup({}, ALWAYS);
  assert.equal((await call('GET', '/api/approvals/abc123/status')).body.status.value, 'approved');
  assert.deepEqual(account.calls, ['approval:abc123', 'member:member-1', 'flag:default/pricing/production'], 'the member is fetched once');

  account.member.teams = [{ key: 'queensland-owners', name: 'incident-management' }];
  assert.equal((await call('GET', '/api/approvals/abc123/status')).body.status.value, 'declined');

  account.approval.instructions = [{ kind: 'turnFlagOff' }];
  assert.equal((await call('GET', '/api/approvals/abc123/status')).body.status.value, 'declined');
});

test('a service token request is not covered by always-approve teams', async () => {
  const { account, call } = setup({}, ALWAYS);
  delete account.approval.requestorId;
  assert.equal((await call('GET', '/api/approvals/abc123/status')).body.status.value, 'declined');
});

test('ALWAYS_APPROVE_TEAMS is a comma-separated list of team keys and is empty by default', () => {
  const base = { APPROVAL_API_KEY: 'k', LD_API_TOKEN: 't' };
  assert.deepEqual(configFromEnv(base).alwaysApproveTeams, []);
  assert.deepEqual(
    configFromEnv({ ...base, ALWAYS_APPROVE_TEAMS: 'incident-management, release-management ,,group-management' }).alwaysApproveTeams,
    ['incident-management', 'release-management', 'group-management'],
  );
});
