# ld-team-approvals

A stateless approval service for LaunchDarkly's [Custom approvals](https://launchdarkly.com/docs/integrations/custom-approvals?utm_source=github&utm_medium=sample_repo&utm_campaign=devrel&utm_term=growth&utm_content=ld_team_approvals) integration.

> [!WARNING]
> **Proof of concept. Not officially supported by LaunchDarkly.**
>
> This project demonstrates what the Custom approvals integration can do. It is not a LaunchDarkly product, and it is not covered by LaunchDarkly Support, any service level agreement, or your LaunchDarkly contract.
>
> - It is provided as-is under the [Apache 2.0 license](LICENSE), with no warranty.
> - It has not been through LaunchDarkly's security review, load testing or production hardening.
> - It may change or be removed without notice, and issues and pull requests may not get a response.
> - If you run it in production, you do so at your own risk. You are responsible for reviewing the code, testing it against your own requirements, securing and operating it, and for any change it approves or declines.
>
> See [Limitations](#limitations) for the known gaps.

It approves a flag change when the person who requested it belongs to the team that owns each targeting rule the change touches. The owning team is the rule's name plus a suffix: a change to the rule named `victoria` needs the requester to be in the team `victoria-owners`.

## How it decides

For each approval request, the service reads three things from the LaunchDarkly API:

1. The approval request, for the requester and the list of changes (semantic patch instructions).
2. The flag's current rules in that environment, to turn rule IDs into rule names.
3. The requester's account member record, for their teams.

Then:

| Change | Requirement |
| --- | --- |
| Edit or remove an existing rule | Requester is in `<rule name><suffix>` |
| Add a rule | Requester is in the team for the new rule's name |
| Rename a rule | Requester is in the team for the old name and the team for the new name |
| Reorder rules, replace all rules | Requester is in the team of every rule involved |
| Change touches several rules | Requester is in all of the teams |
| Rule has no name | Declined, because no owning team can be worked out |
| Anything that is not a rule change (toggle, default rule, individual targets, segments, experiments) | Declined by default. Set `NON_RULE_CHANGE_POLICY=approve` to allow |
| Requester is in a team listed in `ALWAYS_APPROVE_TEAMS` | Approved, whatever the change |

Names are compared in lower case with spaces and punctuation turned into hyphens, so the rule `New South Wales` needs `new-south-wales-owners`. A team matches on either its key or its name.

Nothing is stored. Every status poll from LaunchDarkly repeats the check, so the answer follows the requester's current team membership until the change is applied. Each decision is written to the log as one JSON line (`"message":"decision"`), which is the audit trail.

If the LaunchDarkly API cannot be reached, the request stays `pending` and is retried on the next poll (every five minutes, or when the approval page is refreshed).

The service follows LaunchDarkly's rate limit response headers. It never sends a request while a budget it knows about is spent: it waits up to five seconds for the reset, and otherwise answers `pending` until the next poll. The same applies to a `429` response and its `Retry-After` header.

## Configuration

| Variable | Required | Description |
| --- | --- | --- |
| `APPROVAL_API_KEY` | yes | Shared secret. LaunchDarkly sends it as `Authorization: Bearer <key>`. Use a long random value. |
| `LD_API_TOKEN` | yes | LaunchDarkly API access token with read access (Reader role is enough). |
| `TEAM_SUFFIX` | no | Appended to the rule name to get the team. Default `-owners`. See [Choosing the team suffix](#choosing-the-team-suffix). |
| `NON_RULE_CHANGE_POLICY` | no | `decline` (default) or `approve`. |
| `ALWAYS_APPROVE_TEAMS` | no | Comma-separated LaunchDarkly team keys whose members are approved for any change. Empty by default. See [Teams that can always approve](#teams-that-can-always-approve). |
| `LD_BASE_URL` | no | Default `https://app.launchdarkly.com`. Set for EU or federal instances. |
| `PORT` | no | Port for the standalone server. Default `8080`. |

### Choosing the team suffix

`TEAM_SUFFIX` sets how a rule name maps to its owning team. Pick whatever matches how your teams are named:

| `TEAM_SUFFIX` | Rule `victoria` needs team | Rule `New South Wales` needs team |
| --- | --- | --- |
| `-owners` (default) | `victoria-owners` | `new-south-wales-owners` |
| `-managers` | `victoria-managers` | `new-south-wales-managers` |
| `-lead` | `victoria-lead` | `new-south-wales-lead` |
| `-approvers` | `victoria-approvers` | `new-south-wales-approvers` |
| empty (`TEAM_SUFFIX=`) | `victoria` | `new-south-wales` |

The suffix is normalised the same way as rule and team names, so `-Owners`, ` owners` and `-owners` behave the same. Include the leading hyphen: `owners` without it gives `victoriaowners`.

One suffix applies to the whole service. To use different suffixes for different environments or projects, run one instance per suffix and point each LaunchDarkly integration configuration at its own instance.

### Teams that can always approve

`ALWAYS_APPROVE_TEAMS` lists teams whose members are approved for any change, whichever rule it touches. Use it for groups that need to act across every area, for example:

```sh
ALWAYS_APPROVE_TEAMS=incident-management,release-management,group-management
```

- Give the LaunchDarkly **team key**, not the team name. The key is shown on the team's page and in its URL. Keys are compared ignoring case. A team whose name matches but whose key does not is not accepted, because a name can be edited after the team is created and a key cannot.
- A member of any one of the listed teams is enough.
- It covers everything: rules owned by other teams, rules with no name, and changes that are not rule changes (toggles, the default rule, individual targets, segments and experiments), even when `NON_RULE_CHANGE_POLICY` is `decline`.
- Requests made with a service token are not covered, because a service token has no team membership.
- The decision log records which team allowed the change, as `alwaysApproveTeam`.

Membership of these teams is a broad permission. Keep the list short and control who can add members to those teams in LaunchDarkly.

## Run it

The service has no dependencies and needs Node.js 20 or later.

```sh
npm test
cp .env.example .env   # then fill in the two required values
node --env-file=.env src/server.mjs
```

Or with Docker:

```sh
docker build -t ld-team-approvals .
docker run --env-file .env -p 8080:8080 ld-team-approvals
```

The core (`src/app.mjs`) takes a standard `Request` and returns a `Response`. Each host has a small adapter:

| Host | Entry point | Notes |
| --- | --- | --- |
| Any container host (Cloud Run, Azure Container Apps, ECS, Kubernetes) | `Dockerfile` | Runs `src/server.mjs`. |
| AWS Lambda | `src/adapters/aws-lambda.handler` | Zip `package.json` and `src/`. Expose with a Function URL (auth type `NONE`) or an API Gateway HTTP API. |
| Google Cloud Functions | `src/adapters/gcp-functions.mjs`, entry point `approvals` | HTTP trigger, allow unauthenticated invocations. |
| Azure Functions | `src/adapters/azure-functions.mjs` | Run `npm install @azure/functions`, set `main` in `package.json` to this file, and set `extensions.http.routePrefix` to `""` in `host.json`. |

On every host the endpoint must be reachable from LaunchDarkly over HTTPS; the service checks the bearer token itself. Set the function timeout to 30 seconds or more. The Lambda and Node.js adapters are covered by the tests. The Azure Functions and Google Cloud Functions adapters are provided as a starting point and have not been run on those platforms.

## Connect LaunchDarkly

1. In **Organization settings > Integrations**, add a **Custom approvals** configuration. Set **API Token** to the `APPROVAL_API_KEY` value and **Custom approval service base URL** to the service URL with no trailing slash.
2. In **Approval settings**, edit the environment and change **Approval system** to that configuration.

See [Adding a custom approvals integration configuration](https://launchdarkly.com/docs/integrations/custom-approvals/add-integration-config?utm_source=github&utm_medium=sample_repo&utm_campaign=devrel&utm_term=growth&utm_content=ld_team_approvals) and [Configuring environments](https://launchdarkly.com/docs/integrations/custom-approvals/configure-environments?utm_source=github&utm_medium=sample_repo&utm_campaign=devrel&utm_term=growth&utm_content=ld_team_approvals).

## Endpoints

| Request | Purpose |
| --- | --- |
| `POST /api/approvals` | LaunchDarkly created an approval request. Returns the decision, or `pending` if LaunchDarkly has not saved the request yet. |
| `GET /api/approvals/{id}/status` | Status poll. Runs the check. |
| `POST /api/approvals/{id}/apply` | The change was applied. Acknowledged only. |
| `POST /api/approvals/{id}/cancel` | The request was deleted. Acknowledged only. |
| `GET /api/members` | Returns an empty list; member mapping is not used. |
| `GET /approvals?approvalID={id}` | Page behind the **Review in ...** button. Shows the decision and reason. No token required. |
| `GET /healthz` | Liveness check. No token required. |

The Node.js server rejects request bodies over 1 MiB.

## Setting up rules and teams

1. Give each targeting rule a name (its description in LaunchDarkly) for the area that owns it, for example `victoria`.
2. Create a LaunchDarkly team for each one, with the suffix: `victoria-owners`. The team's key or its name can carry the match.
3. Add the people allowed to change that rule to the team.

No list of rules or teams is configured in the service. A new rule and its team work as soon as they exist in LaunchDarkly.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Request stays "Pending team check" | `LD_API_TOKEN` is invalid or lacks read access, the service cannot reach LaunchDarkly, or the API rate limit was reached. Check the log for `evaluation failed`. |
| Declined with "has no name" | The rule being changed has no description in LaunchDarkly. Name the rule. |
| Declined with "not a member of" | The requester is not in the named team, or the team's key and name do not match the rule name plus suffix. |
| Declined with "not an account member" | The request was made with a service token, which has no team membership. |
| Declined with "do not target a named rule" | The change includes a toggle, default rule or individual target edit and the policy is `decline`. |
| LaunchDarkly reports the integration as failing | `APPROVAL_API_KEY` does not match the API Token in the integration configuration, or the base URL is wrong or has a trailing slash. |

## Limitations

This is a proof of concept. Known gaps:

- The service checks the person who requested the change. It does not involve a second reviewer.
- Requests made with a service token are always declined when they touch a rule.
- Custom approvals cannot be used in an environment that uses workflows or the ServiceNow integration.
- The review page is public. Anyone with the service URL and an approval request ID can see the decision, the reason and the team names. Each view makes up to three LaunchDarkly API calls, so put the service behind your own rate limiting if the URL is widely known.
- Rate limit tracking is held in memory per running instance.

## Security

Keep `APPROVAL_API_KEY` and `LD_API_TOKEN` in your platform's secret store, and give the LaunchDarkly token read access only. To report a security issue, email security@launchdarkly.com rather than opening a public issue.

## Support

There is none. This project is not maintained or supported by LaunchDarkly Support, so please do not raise support tickets about it. You can open an issue in this repository, with no guarantee of a response.

## License

[Apache 2.0](LICENSE). The software is provided "as is", without warranties or conditions of any kind.
