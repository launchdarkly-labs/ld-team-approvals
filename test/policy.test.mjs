import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alwaysApproveTeamOf, analyseInstructions, decide, resolveRequirements, slug, teamForRule } from '../src/policy.mjs';

const config = { teamSuffix: '-owners', nonRuleChangePolicy: 'decline' };
const rules = [
  { _id: 'r-vic', description: 'victoria' },
  { _id: 'r-nsw', description: 'New South Wales' },
  { _id: 'r-none' },
];
const run = (instructions, teams, overrides = {}) => {
  const cfg = { ...config, ...overrides };
  return decide(resolveRequirements(analyseInstructions(instructions), rules, cfg), teams, cfg);
};

test('slug and team naming', () => {
  assert.equal(slug('  New South Wales '), 'new-south-wales');
  assert.equal(teamForRule('Victoria', '-owners'), 'victoria-owners');
});

test('approves when the requester is in the rule team', () => {
  const result = run([{ kind: 'updateRuleVariationOrRollout', ruleId: 'r-vic', variationId: 'v1' }], [{ key: 'victoria-owners', name: 'Victoria Owners' }]);
  assert.equal(result.status, 'approved');
  assert.deepEqual(result.requiredTeams, ['victoria-owners']);
});

test('matches on team name as well as team key', () => {
  const result = run([{ kind: 'addClauses', ruleId: 'r-nsw', clauses: [] }], [{ key: 'team-17', name: 'New South Wales Owners' }]);
  assert.equal(result.status, 'approved');
});

test('declines when the requester is in a different team', () => {
  const result = run([{ kind: 'removeRule', ruleId: 'r-vic' }], [{ key: 'new-south-wales-owners', name: 'NSW' }]);
  assert.equal(result.status, 'declined');
  assert.deepEqual(result.missingTeams, ['victoria-owners']);
  assert.match(result.reason, /victoria-owners \(rule "victoria"\)/);
});

test('a change to two rules needs both teams', () => {
  const instructions = [
    { kind: 'addClauses', ruleId: 'r-vic', clauses: [] },
    { kind: 'addClauses', ruleId: 'r-nsw', clauses: [] },
  ];
  assert.equal(run(instructions, [{ key: 'victoria-owners' }]).status, 'declined');
  assert.equal(run(instructions, [{ key: 'victoria-owners' }, { key: 'new-south-wales-owners' }]).status, 'approved');
});

test('a new rule is checked against its own name', () => {
  const instructions = [{ kind: 'addRule', description: 'Victoria', clauses: [], variationId: 'v1' }];
  assert.equal(run(instructions, [{ key: 'victoria-owners' }]).status, 'approved');
  assert.equal(run(instructions, [{ key: 'new-south-wales-owners' }]).status, 'declined');
});

test('a new rule without a name is declined', () => {
  const result = run([{ kind: 'addRule', clauses: [], variationId: 'v1' }], [{ key: 'victoria-owners' }]);
  assert.equal(result.status, 'declined');
  assert.match(result.reason, /no name/);
});

test('an existing rule without a name, or an unknown rule, is declined', () => {
  assert.match(run([{ kind: 'removeRule', ruleId: 'r-none' }], [{ key: 'victoria-owners' }]).reason, /has no name/);
  assert.match(run([{ kind: 'removeRule', ruleId: 'gone' }], [{ key: 'victoria-owners' }]).reason, /not found/);
});

test('renaming a rule needs the team of the old and the new name', () => {
  const instructions = [{ kind: 'updateRuleDescription', ruleId: 'r-vic', description: 'New South Wales' }];
  assert.equal(run(instructions, [{ key: 'victoria-owners' }]).status, 'declined');
  assert.equal(run(instructions, [{ key: 'victoria-owners' }, { key: 'new-south-wales-owners' }]).status, 'approved');
});

test('reorderRules and replaceRules need the team of every rule involved', () => {
  const reorder = resolveRequirements(analyseInstructions([{ kind: 'reorderRules', ruleIds: ['r-nsw', 'r-vic'] }]), rules, config);
  assert.deepEqual(reorder.requiredTeams.map((r) => r.team).sort(), ['new-south-wales-owners', 'victoria-owners']);

  const replace = resolveRequirements(analyseInstructions([{ kind: 'replaceRules', rules: [{ description: 'Tasmania' }] }]), rules.slice(0, 2), config);
  assert.deepEqual(replace.requiredTeams.map((r) => r.team).sort(), ['new-south-wales-owners', 'tasmania-owners', 'victoria-owners']);
});

test('non-rule changes follow the configured policy', () => {
  const toggle = [{ kind: 'turnFlagOn' }];
  assert.equal(run(toggle, []).status, 'declined');
  assert.equal(run(toggle, [], { nonRuleChangePolicy: 'approve' }).status, 'approved');

  const mixed = [{ kind: 'turnFlagOn' }, { kind: 'addClauses', ruleId: 'r-vic', clauses: [] }];
  assert.equal(run(mixed, [{ key: 'victoria-owners' }]).status, 'declined');
  assert.equal(run(mixed, [{ key: 'victoria-owners' }], { nonRuleChangePolicy: 'approve' }).status, 'approved');
  assert.equal(run(mixed, [], { nonRuleChangePolicy: 'approve' }).status, 'declined');
});

test('an approval request with no instructions counts as a non-rule change', () => {
  assert.equal(run([], [{ key: 'victoria-owners' }]).status, 'declined');
  assert.equal(run(undefined, [], { nonRuleChangePolicy: 'approve' }).status, 'approved');
});

test('the team suffix is configurable and normalized', () => {
  const result = run([{ kind: 'removeRule', ruleId: 'r-vic' }], [{ key: 'victoria-managers' }], { teamSuffix: '-managers' });
  assert.equal(result.status, 'approved');

  const upper = run([{ kind: 'removeRule', ruleId: 'r-vic' }], [{ key: 'victoria-owners' }], { teamSuffix: ' Owners' });
  assert.equal(upper.status, 'approved');
});

test('team suffix examples from the README', () => {
  const cases = [
    ['-owners', 'victoria-owners', 'new-south-wales-owners'],
    ['-managers', 'victoria-managers', 'new-south-wales-managers'],
    ['-lead', 'victoria-lead', 'new-south-wales-lead'],
    ['-approvers', 'victoria-approvers', 'new-south-wales-approvers'],
    ['', 'victoria', 'new-south-wales'],
    ['-Owners', 'victoria-owners', 'new-south-wales-owners'],
    [' owners', 'victoria-owners', 'new-south-wales-owners'],
    ['owners', 'victoriaowners', 'new-south-walesowners'],
  ];
  for (const [suffix, victoria, nsw] of cases) {
    assert.equal(teamForRule('victoria', suffix), victoria);
    assert.equal(teamForRule('New South Wales', suffix), nsw);
  }
});

test('always-approve teams match on team key only, ignoring case', () => {
  const allowed = ['incident-management', 'Release-Management'];
  assert.equal(alwaysApproveTeamOf([{ key: 'victoria-owners' }, { key: 'release-management', name: 'RM' }], allowed), 'release-management');
  assert.equal(alwaysApproveTeamOf([{ key: 'Incident-Management' }], allowed), 'Incident-Management');
  assert.equal(alwaysApproveTeamOf([{ key: 'team-9', name: 'incident-management' }], allowed), undefined, 'a matching name is not enough');
  assert.equal(alwaysApproveTeamOf([{ key: 'incident' }], allowed), undefined);
  assert.equal(alwaysApproveTeamOf([{ key: 'incident-management' }], []), undefined);
  assert.equal(alwaysApproveTeamOf(undefined, allowed), undefined);
});
