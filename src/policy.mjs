// Pure decision logic: which rules does a proposed change touch, which teams
// does that require, and is the requester in them. No I/O in this file.

/** "New South Wales" -> "new-south-wales". Used for rule names, team keys and team names. */
export function slug(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The team a member must be in to change a rule with this name. */
export function teamForRule(ruleName, teamSuffix) {
  return slug(`${slug(ruleName)}${teamSuffix}`);
}

/**
 * Reads the semantic patch instructions of an approval request and reports
 * what they touch.
 *
 * - ruleIds: existing rules that are modified, removed or reordered
 * - newRuleNames: descriptions of rules being added, or new names from a rename
 * - unnamedNewRules: count of added rules that have no description
 * - allExistingRules: true when every rule on the flag is affected (replaceRules)
 * - otherKinds: instruction kinds that do not target a rule (turnFlagOn, addTargets, ...)
 */
export function analyseInstructions(instructions) {
  const ruleIds = new Set();
  const newRuleNames = [];
  const otherKinds = new Set();
  let unnamedNewRules = 0;
  let allExistingRules = false;

  const addNewRule = (description) => {
    if (slug(description)) newRuleNames.push(String(description).trim());
    else unnamedNewRules += 1;
  };

  const list = Array.isArray(instructions) ? instructions : [];
  if (list.length === 0) otherKinds.add('noInstructions');

  for (const instruction of list) {
    const kind = instruction?.kind ?? 'unknown';
    if (kind === 'addRule') {
      addNewRule(instruction.description);
    } else if (kind === 'replaceRules') {
      allExistingRules = true;
      for (const rule of instruction.rules ?? []) addNewRule(rule?.description);
    } else if (kind === 'reorderRules') {
      for (const id of instruction.ruleIds ?? []) ruleIds.add(id);
    } else if (typeof instruction?.ruleId === 'string' && instruction.ruleId) {
      ruleIds.add(instruction.ruleId);
      // A rename must be allowed by the team of the old name and of the new name.
      if (kind === 'updateRuleDescription') addNewRule(instruction.description);
    } else {
      otherKinds.add(kind);
    }
  }

  return {
    ruleIds: [...ruleIds],
    newRuleNames,
    unnamedNewRules,
    allExistingRules,
    otherKinds: [...otherKinds],
  };
}

/** True when the flag's current rules are needed to work out the required teams. */
export function needsFlagRules(analysis) {
  return analysis.allExistingRules || analysis.ruleIds.length > 0;
}

/**
 * Turns an analysis plus the flag's current rules into the list of teams the
 * requester must belong to. `problems` lists reasons no team can be worked out.
 */
export function resolveRequirements(analysis, flagRules, { teamSuffix }) {
  const rules = Array.isArray(flagRules) ? flagRules : [];
  const byId = new Map(rules.map((rule) => [rule._id, rule]));
  const required = new Map(); // team -> rule name
  const problems = [];

  const requireRuleName = (name) => {
    const team = teamForRule(name, teamSuffix);
    if (!required.has(team)) required.set(team, name);
  };

  const existing = analysis.allExistingRules
    ? rules
    : analysis.ruleIds.map((id) => byId.get(id) ?? { _id: id, missing: true });

  for (const rule of existing) {
    if (rule.missing) {
      problems.push(`rule ${rule._id} was not found on the flag`);
    } else if (!slug(rule.description)) {
      problems.push(`rule ${rule._id} has no name, so no owning team can be determined`);
    } else {
      requireRuleName(String(rule.description).trim());
    }
  }

  for (const name of analysis.newRuleNames) requireRuleName(name);
  if (analysis.unnamedNewRules > 0) {
    problems.push('a new rule has no name, so no owning team can be determined');
  }

  return {
    requiredTeams: [...required].map(([team, rule]) => ({ team, rule })),
    problems,
    otherKinds: analysis.otherKinds,
  };
}

/** Does the member belong to the team, matching on team key or team name. */
export function memberHasTeam(memberTeams, team) {
  return (memberTeams ?? []).some((t) => slug(t.key) === team || slug(t.name) === team);
}

/**
 * The first of the member's teams that is on the always-approve list, or
 * undefined. Matches on team key only, ignoring case: a key cannot be changed
 * after the team is created, whereas a name can be edited.
 */
export function alwaysApproveTeamOf(memberTeams, alwaysApproveTeams) {
  const allowed = new Set((alwaysApproveTeams ?? []).map((key) => String(key).trim().toLowerCase()).filter(Boolean));
  if (allowed.size === 0) return undefined;
  return (memberTeams ?? []).map((t) => t.key).find((key) => allowed.has(String(key ?? '').trim().toLowerCase()));
}

/**
 * Final decision. `nonRuleChangePolicy` is 'decline' or 'approve' and covers
 * instructions that do not target a rule.
 */
export function decide(requirements, memberTeams, { nonRuleChangePolicy }) {
  const { requiredTeams, problems, otherKinds } = requirements;
  const teams = requiredTeams.map((r) => r.team);

  if (problems.length > 0) {
    return declined(`Cannot determine the owning team: ${problems.join('; ')}.`, teams, []);
  }

  const missing = requiredTeams.filter((r) => !memberHasTeam(memberTeams, r.team));
  if (missing.length > 0) {
    const detail = missing.map((r) => `${r.team} (rule "${r.rule}")`).join(', ');
    return declined(`Requester is not a member of ${detail}.`, teams, missing.map((r) => r.team));
  }

  if (otherKinds.length > 0 && nonRuleChangePolicy !== 'approve') {
    return declined(
      `The change includes parts that do not target a named rule (${otherKinds.join(', ')}), which this approval policy does not allow.`,
      teams,
      [],
    );
  }

  const reason = teams.length > 0
    ? `Requester is a member of ${teams.join(', ')}.`
    : 'The change does not target a rule and policy allows such changes.';
  return { status: 'approved', display: 'Approved by team check', reason, requiredTeams: teams, missingTeams: [] };
}

function declined(reason, requiredTeams, missingTeams) {
  return { status: 'declined', display: 'Declined by team check', reason, requiredTeams, missingTeams };
}
