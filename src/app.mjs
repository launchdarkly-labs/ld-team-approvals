// The approval service, written against the standard Request/Response API so
// it runs unchanged on any host. See src/adapters for AWS Lambda, Azure
// Functions, Google Cloud Functions and plain Node.js (containers).
//
// Implements the endpoints LaunchDarkly's "Custom approvals" integration calls:
//
//   POST /api/approvals                 creationRequest
//   GET  /api/approvals/{id}/status     statusRequest
//   POST /api/approvals/{id}/apply      postApplyRequest
//   POST /api/approvals/{id}/cancel     deletionRequest
//   GET  /api/members                   memberListRequest (optional)
//   GET  /approvals?approvalID={id}     "Review in ..." page linked from LaunchDarkly

import { createHash, timingSafeEqual } from 'node:crypto';
import { alwaysApproveTeamOf, analyseInstructions, decide, needsFlagRules, resolveRequirements } from './policy.mjs';
import { createLdClient, LdRateLimitError } from './launchdarkly.mjs';

const PENDING_DISPLAY = 'Pending team check';

// Stateless: nothing is stored. Every request re-reads the approval request,
// the flag's rules and the requester's teams from LaunchDarkly and decides
// again. Decisions are written to the log, which is the audit trail.
export function createApp({ ld, config, log = console }) {
  /**
   * Looks the approval request up in LaunchDarkly and decides it. `hint` is
   * the creation request body, when there is one. Returns
   * { status, display, reason, requiredTeams, shortDescription, site }.
   */
  async function evaluate(approvalId, hint = {}, { audit = true } = {}) {
    try {
      const approval = await ld.getApprovalRequest(approvalId);
      if (!approval) {
        // LaunchDarkly calls the creation endpoint before it saves the request.
        return pending('Waiting for LaunchDarkly to save the approval request.');
      }
      const context = { shortDescription: approval.description, site: siteOf(approval, config) };

      // Once applied, the flag no longer looks like it did when the change was
      // approved (a removed rule is gone, a renamed rule has its new name), so
      // the check cannot be repeated. LaunchDarkly only applies approved requests.
      if (approval.appliedDate) {
        return { ...context, status: 'approved', display: 'Applied', reason: 'The change has been applied.', requiredTeams: [] };
      }

      const target = resolveTarget(approval, hint);

      let member = null;
      let memberLoaded = false;
      const loadMember = async () => {
        if (!memberLoaded) {
          member = approval.requestorId ? await ld.getMember(approval.requestorId) : null;
          memberLoaded = true;
        }
        return member;
      };

      // Members of an always-approve team may make any change, so nothing
      // else about the request needs to be looked up.
      let decision;
      if (config.alwaysApproveTeams?.length > 0) {
        const team = alwaysApproveTeamOf((await loadMember())?.teams, config.alwaysApproveTeams);
        if (team) {
          decision = {
            status: 'approved',
            display: 'Approved by team check',
            reason: `Requester is a member of ${team}, which may approve any change.`,
            requiredTeams: [],
            missingTeams: [],
            alwaysApproveTeam: team,
          };
        }
      }

      if (!decision) {
        const analysis = target.flagKey
          ? analyseInstructions(approval.instructions)
          : { ruleIds: [], newRuleNames: [], unnamedNewRules: 0, allExistingRules: false, otherKinds: [`${target.kind}Change`] };

        let flagRules = [];
        if (needsFlagRules(analysis)) {
          if (!target.projectKey || !target.environmentKey) {
            throw new Error('approval request is missing project or environment key');
          }
          flagRules = await ld.getFlagRules(target.projectKey, target.flagKey, target.environmentKey);
          if (!flagRules) throw new Error(`flag ${target.projectKey}/${target.flagKey} not found`);
        }
        const requirements = resolveRequirements(analysis, flagRules, config);

        if (requirements.requiredTeams.length > 0 && requirements.problems.length === 0 && !(await loadMember())) {
          decision = {
            status: 'declined',
            display: 'Declined by team check',
            reason: 'The requester is not an account member, so team membership cannot be checked.',
            requiredTeams: requirements.requiredTeams.map((r) => r.team),
            missingTeams: [],
          };
        }
        decision ??= decide(requirements, member?.teams, config);
      }

      if (audit) {
        log.info(JSON.stringify({
          message: 'decision',
          approvalId,
          status: decision.status,
          reason: decision.reason,
          requestorId: approval.requestorId,
          requestorEmail: member?.email,
          memberTeams: member?.teams?.map((t) => t.key),
          requiredTeams: decision.requiredTeams,
          missingTeams: decision.missingTeams,
          alwaysApproveTeam: decision.alwaysApproveTeam,
          target,
        }));
      }
      return { ...context, ...decision };
    } catch (error) {
      log.error(JSON.stringify({ message: 'evaluation failed', approvalId, error: String(error?.message ?? error) }));
      return pending(error instanceof LdRateLimitError
        ? 'The LaunchDarkly API rate limit was reached. The team check will be retried.'
        : 'The team check could not be completed and will be retried.');
    }
  }

  async function create(body) {
    const approvalId = body?._id;
    if (typeof approvalId !== 'string' || !approvalId) return json(400, { error: 'Request body must include _id.' });
    return json(200, { _id: approvalId, status: statusOf(await evaluate(approvalId, body)) });
  }

  async function reviewPage(approvalId) {
    if (!approvalId) return html(404, page('Approval request not found', '<p>No approval request ID was given.</p>'));
    const result = await evaluate(approvalId, {}, { audit: false });
    const rows = [
      ['Status', result.display],
      ['Reason', result.reason],
      ['Required teams', result.requiredTeams?.join(', ')],
      ['Change', result.shortDescription],
    ].filter(([, value]) => value);
    const table = rows.map(([label, value]) => `<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`).join('');
    const link = /^https:\/\//.test(result.site ?? '') ? `<p><a href="${escapeHtml(result.site)}">Back to LaunchDarkly</a></p>` : '';
    return html(200, page('Team approval check', `<table>${table}</table>${link}`));
  }

  /** @param {Request} request @returns {Promise<Response>} */
  return async function handle(request) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const path = url.pathname.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');

    try {
      if (method === 'GET' && path === '/healthz') {
        return json(200, { status: 'ok' });
      }
      if (method === 'GET' && path === '/approvals') {
        return await reviewPage(url.searchParams.get('approvalID'));
      }
      if (!path.startsWith('/api/')) return json(404, { error: 'Not found.' });
      if (!authorised(request.headers.get('authorization'), config.apiKey)) return json(401, { error: 'Unauthorized.' });

      if (method === 'POST' && path === '/api/approvals') return await create(parseBody(await request.text()));
      if (method === 'GET' && path === '/api/members') return json(200, { members: [] });

      const match = path.match(/^\/api\/approvals\/([^/]+)\/(status|apply|cancel)$/);
      if (match) {
        const approvalId = decodeParam(match[1]);
        if (match[2] === 'status' && method === 'GET') return json(200, { status: statusOf(await evaluate(approvalId)) });
        // Notifications only: LaunchDarkly has already applied or deleted the request.
        if (match[2] === 'apply' && method === 'POST') return json(200, { status: { value: 'approved', display: 'Applied' } });
        if (match[2] === 'cancel' && method === 'POST') return json(200, { status: { value: 'cancelled', display: 'Cancelled' } });
      }
      return json(404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof BadRequest) return json(400, { error: error.message });
      log.error(JSON.stringify({ message: 'request failed', method, path, error: String(error?.stack ?? error) }));
      return json(500, { error: 'Internal error.' });
    }
  };
}

function pending(reason) {
  return { status: 'pending', display: PENDING_DISPLAY, reason, requiredTeams: [] };
}

function siteOf(approval, config) {
  const href = approval._links?.site?.href;
  if (typeof href !== 'string') return undefined;
  return href.startsWith('/') ? `${config.ldBaseUrl ?? 'https://app.launchdarkly.com'}${href}` : href;
}

/**
 * Project, environment and flag the approval request applies to, read from the
 * approval's resourceId ("proj/default:env/production:flag/my-flag") with the
 * creation request body as a fallback.
 */
function resolveTarget(approval, hint) {
  const fromResource = {};
  for (const part of String(approval.resourceId ?? '').split(':')) {
    const [type, ...rest] = part.split('/');
    if (rest.length > 0) fromResource[type] = rest.join('/').split(';')[0];
  }
  const hintKind = ['flag', 'experiment', 'segment'].find((kind) => hint[kind]);
  const kind = ['flag', 'segment', 'experiment'].find((k) => fromResource[k]) ?? hintKind ?? 'unknown';
  return {
    kind,
    projectKey: fromResource.proj ?? hint.project?.key,
    environmentKey: fromResource.env ?? hint.environment?.key,
    flagKey: kind === 'flag' ? fromResource.flag ?? hint.flag?.key : undefined,
  };
}
function statusOf(record) {
  return { value: record.status, display: record.display ?? record.status };
}

function authorised(header, apiKey) {
  const digest = (value) => createHash('sha256').update(String(value)).digest();
  return Boolean(apiKey) && timingSafeEqual(digest(header ?? ''), digest(`Bearer ${apiKey}`));
}

class BadRequest extends Error {}

function decodeParam(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new BadRequest('Invalid URL encoding.');
  }
}

function parseBody(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new BadRequest('Request body must be valid JSON.');
  }
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function html(status, body) {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function page(title, content) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}th{text-align:left;vertical-align:top;padding:.4rem 1.5rem .4rem 0;white-space:nowrap}td{padding:.4rem 0}</style>
</head><body><h1>${escapeHtml(title)}</h1>${content}</body></html>`;
}

export function configFromEnv(env = process.env) {
  const required = (name) => {
    if (!env[name]) throw new Error(`Missing environment variable ${name}`);
    return env[name];
  };
  const nonRuleChangePolicy = env.NON_RULE_CHANGE_POLICY ?? 'decline';
  if (!['decline', 'approve'].includes(nonRuleChangePolicy)) {
    throw new Error('NON_RULE_CHANGE_POLICY must be "decline" or "approve"');
  }
  return {
    apiKey: required('APPROVAL_API_KEY'),
    ldApiToken: required('LD_API_TOKEN'),
    ldBaseUrl: env.LD_BASE_URL || 'https://app.launchdarkly.com',
    teamSuffix: env.TEAM_SUFFIX ?? '-owners',
    alwaysApproveTeams: (env.ALWAYS_APPROVE_TEAMS ?? '').split(',').map((key) => key.trim()).filter(Boolean),
    nonRuleChangePolicy,
  };
}

/** Builds the app from environment variables. Used by every adapter. */
export function createAppFromEnv(env = process.env) {
  const config = configFromEnv(env);
  return createApp({ config, ld: createLdClient({ apiToken: config.ldApiToken, baseUrl: config.ldBaseUrl }) });
}
