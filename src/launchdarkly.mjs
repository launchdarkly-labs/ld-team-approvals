// Minimal LaunchDarkly REST API client. Needs a token with read access to
// approval requests, flags and account members.
//
// Rate limiting: LaunchDarkly reports the remaining budget on every response
// (X-Ratelimit-Auth-Token-Remaining or X-Ratelimit-Global-Remaining for the
// whole token, X-Ratelimit-Route-Remaining for the endpoint, X-Ratelimit-Reset)
// and answers 429 with Retry-After when a budget is spent. The client never
// sends a request while a budget it knows about is exhausted. It waits for the
// reset when that is short, and otherwise fails with LdRateLimitError so the
// caller can answer "pending" and let the next poll retry.

export class LdApiError extends Error {
  constructor(status, path) {
    super(`LaunchDarkly API returned ${status} for ${path}`);
    this.status = status;
  }
}

export class LdRateLimitError extends Error {
  constructor(path, retryAt) {
    super(`LaunchDarkly API rate limit reached for ${path}; retry after ${new Date(retryAt).toISOString()}`);
    this.retryAt = retryAt;
  }
}

const GLOBAL = 'global';

export function createLdClient({
  apiToken,
  baseUrl = 'https://app.launchdarkly.com',
  timeoutMs = 8000,
  maxRateLimitWaitMs = 5000, // longest a single call will wait for a budget to reset
  fetchImpl = fetch,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const root = baseUrl.replace(/\/+$/, '');

  // scope -> { remaining, resetAt }. Scopes are GLOBAL and one per route.
  // Kept in memory, so each running instance tracks its own view.
  const budgets = new Map();

  /**
   * Takes one request out of every budget in `scopes` and returns 0, or, if a
   * budget is spent, takes nothing and returns the time it resets. Synchronous,
   * so concurrent calls cannot both take the last request.
   */
  function reserve(scopes) {
    let blockedUntil = 0;
    for (const scope of scopes) {
      const budget = budgets.get(scope);
      if (!budget) continue;
      if (budget.resetAt <= now()) budgets.delete(scope);
      else if (budget.remaining <= 0) blockedUntil = Math.max(blockedUntil, budget.resetAt);
    }
    if (blockedUntil) return blockedUntil;
    for (const scope of scopes) {
      const budget = budgets.get(scope);
      if (budget) budget.remaining -= 1;
    }
    return 0;
  }

  /** Updates the budgets from a response's rate limit headers. */
  function record(headers, route) {
    const resetHeader = Number(headers.get('x-ratelimit-reset'));
    const resetAt = Number.isFinite(resetHeader) && resetHeader > 0 ? resetHeader : now() + 1000;
    const sources = [
      [GLOBAL, headers.get('x-ratelimit-global-remaining') ?? headers.get('x-ratelimit-auth-token-remaining')],
      [route, headers.get('x-ratelimit-route-remaining')],
    ];
    for (const [scope, value] of sources) {
      if (value === null || value === '') continue;
      const remaining = Number(value);
      if (Number.isFinite(remaining)) budgets.set(scope, { remaining, resetAt });
    }
  }

  /** When a 429 says the request may be sent again. */
  function retryTime(headers) {
    const retryAfter = Number(headers.get('retry-after')); // seconds
    if (Number.isFinite(retryAfter) && retryAfter > 0) return now() + retryAfter * 1000;
    const reset = Number(headers.get('x-ratelimit-reset')); // epoch milliseconds
    if (Number.isFinite(reset) && reset > now()) return reset;
    return now() + 1000;
  }

  /** GET a path; returns null on 404. `route` names the endpoint for per-route limits. */
  async function get(route, path) {
    const scopes = [GLOBAL, route];
    const giveUpAt = now() + maxRateLimitWaitMs;

    for (;;) {
      const blockedUntil = reserve(scopes);
      if (blockedUntil) {
        if (blockedUntil > giveUpAt) throw new LdRateLimitError(path, blockedUntil);
        await sleep(Math.max(0, blockedUntil - now()));
        continue;
      }
      const response = await fetchImpl(`${root}${path}`, {
        headers: { Authorization: apiToken, 'LD-API-Version': '20240415' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      record(response.headers, route);

      if (response.status === 429) {
        // The response does not say which budget was spent, so hold the route.
        budgets.set(route, { remaining: 0, resetAt: retryTime(response.headers) });
        continue; // next pass waits for the reset, or throws LdRateLimitError
      }
      if (response.status === 404) return null;
      if (!response.ok) throw new LdApiError(response.status, path);
      return response.json();
    }
  }

  const enc = encodeURIComponent;

  return {
    /** Includes requestorId, instructions and resourceId. */
    getApprovalRequest: (id) => get('approval-request', `/api/v2/approval-requests/${enc(id)}`),

    /** The flag's current targeting rules in one environment: [{ _id, description, ... }]. */
    async getFlagRules(projectKey, flagKey, environmentKey) {
      const flag = await get('flag', `/api/v2/flags/${enc(projectKey)}/${enc(flagKey)}?env=${enc(environmentKey)}`);
      if (!flag) return null;
      return flag.environments?.[environmentKey]?.rules ?? [];
    },

    /** Includes email and teams: [{ key, name }]. */
    getMember: (id) => get('member', `/api/v2/members/${enc(id)}`),
  };
}
