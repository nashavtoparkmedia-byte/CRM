# Autonomous delivery with Codex

YOKO CRM repository instructions and machine-readable architecture remain the
authority. This guide defines a delivery workflow only; it does not redefine
domain ownership, contracts, migrations, credentials, privileges, or release
policy.

## Operating model

- Use one write-capable primary Codex thread per worktree.
- Delegate bounded reconnaissance, impact mapping, CI investigation, and review
  only through the seven repository profiles in `.codex/agents/`. Their native
  read-only sandboxes, no-approval policy, and instructions are layered controls;
  do not use a built-in, default, or otherwise unconfigured role. The primary
  thread owns every edit, repair, commit, branch operation, and push.
- Keep reviewer results concise and evidence-based. Use
  `.codex/schemas/reviewer-result.schema.json` and reject nonconforming results
  before use. A `PASS` has no findings; `PASS_WITH_FINDINGS` and `FAIL` have at
  least one. Do not flood the main thread with raw logs.
- State uncertainty explicitly. Reviewer output is advice, not architecture
  authority.

## Delivery boundary

Develop through repository reconnaissance, implementation, proportional local
verification, independent read-only review, repair, retest, commit, and push.
Record the exact pushed remote HEAD.

`PUSHED_WAITING_CI` is a concrete handoff state, not completion of the goal.
At that boundary Codex must:

1. record the repository, branch, exact HEAD, base SHA, PR URL/number when
   known, CI run URL/id when known, and the last observed status;
2. continue independent work that does not depend on hosted CI (for example
   local verification, impact analysis, deployment preparation or rollback
   documentation), without changing the pushed candidate implicitly;
3. yield for an external resume when hosted CI is the only remaining action.

Hosted-CI observation is deliberately bounded: no more than three checks in a
resumed turn, at least 60 seconds apart, and no more than 15 minutes of wall
clock time. If the run remains queued or in progress, emit a new handoff with
the exact HEAD, status, timestamp and next check, then yield. Do not restart a
run solely because observation timed out and do not create a polling daemon,
webhook service or second orchestrator.

On every resume, verify that the repository, branch and exact HEAD still match
the handoff before using a CI result. Only a terminal result for that exact
HEAD is authoritative. A terminal failure returns to
`FIND → CLASSIFY → FIX → VERIFY`; a terminal success permits the next
repository gate. The handoff never grants merge, deployment, provider, billing,
secret or foreign-PR authority.

Do not claim a stage complete until every gate required by that stage is proven.
Human approval remains legitimate for business or architecture decisions,
unavailable credentials or MFA, protected repository actions, physical actions,
and explicitly authorized production or real-world operations.

## Safety boundary

This workflow grants no automatic authority for production changes, migrations,
deployments, provider or billing actions, secret changes, telephony, or real
calls. It adds no external operator, webhook service, CI workflow, or automatic
resume mechanism.
