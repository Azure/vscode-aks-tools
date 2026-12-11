# Proposal: Native GitHub auto-merge for low-risk Dependabot updates

**Status:** Phase 1 observation experiment

**Scope:** Repository maintenance

**Last updated:** December 10, 2026

## Decision requested

Should this repository use GitHub's native auto-merge capability to merge a narrowly defined set of Dependabot pull requests after all repository protections are satisfied?

This pull request includes the policy plus a compact, read-only classifier for the first observation phase. Merging it does not approve, label, modify, or merge pull requests and does not change repository auto-merge settings. The write-capable design remains documented for a separate implementation pull request after maintainers review the experiment's classification data and configure the prerequisites.

## Summary

Dependabot already creates and groups npm and GitHub Actions updates. Minor and patch updates are grouped separately from major updates, and normal version updates have a seven-day cooldown. Dependabot security updates are not delayed by that cooldown. The remaining work is repetitive: identify low-risk updates, wait for CI, approve them, and return later to merge them.

The proposed first version would:

- use GitHub-hosted control-plane features and runners, with no external merge service or long-lived credential; the auto-merge policy workflow itself would use no third-party action;
- enable auto-merge only for positively identified npm patch or minor updates that pass a restrictive policy;
- preserve the existing human approval requirement;
- let GitHub record an auto-merge request, or complete the squash merge if all required gates are already satisfied, without bypassing repository protections;
- never enable auto-merge for major, unknown, prerelease, sensitive, or workflow dependency updates; and
- run in report-only mode unless administrators deliberately opt in after enforcing every prerequisite.

"Auto-merge" does not mean bypassing review or CI. It means that, after a maintainer approves an eligible pull request, GitHub completes the merge when every required gate is green. This removes merge babysitting without removing human oversight.

## The core idea: policy decides, AI assists

The goal is not to let AI merge dependency updates. The goal is to turn repetitive maintenance into structured evidence so maintainers spend attention where judgment is actually required.

```text
Dependabot patch update
        |
        v
deterministic policy gates ---- fail or uncertain ----> owner review
        |
        | candidate
        v
optional AI maintenance brief
  - summarize release notes
  - explain dependency role
  - highlight unusual signals
  - suggest focused validation
        |
        v
required CI + human approval + native GitHub auto-merge

minor update ---- observation first, then the same gated path

major / prerelease / 0.x minor / sensitive / unknown update
        |
        +---------------------------------------------> owner review
```

This gives routine patch updates a path toward becoming one less thing to revisit, while major updates remain owner-led engineering work. A major can change APIs, runtime requirements, packaging, generated code, permissions, or product behavior even when its release notes look simple. AI can prepare a migration brief for a major update, but it cannot make that product decision.

### Deterministic candidate contract

The classifier, not an AI model, produces the candidate classification. Classification alone never authorizes a write. A separately reviewed apply job would still need to re-fetch and validate the live pull request state before requesting native auto-merge.

Merge candidacy and advisory routing must remain separate so that generating a migration brief for a major can never make that major merge-eligible. A future advisory step should receive a small fact object such as:

```json
{
  "mergeCandidate": true,
  "advisoryMode": "routine-update-brief",
  "updateLevel": "patch",
  "dependencies": [
    { "name": "example-package", "from": "3.4.1", "to": "3.4.2" }
  ],
  "changedFiles": ["package.json", "package-lock.json"],
  "dependencyReview": "passed",
  "requiredChecks": "pending",
  "aiMay": ["summarize", "highlight-risk-signals", "suggest-tests"],
  "aiMustNot": ["change-policy-decision", "approve", "enable-auto-merge", "merge"]
}
```

The model must not receive repository write permission, a merge token, or executable pull request content. Its output must never be parsed as an eligibility decision.

For a major update, the same shape would explicitly contain `"mergeCandidate": false` and `"advisoryMode": "owner-migration-brief"`. No later step may translate advisory mode into merge candidacy.

### Example advisory prompt

The exact model and GitHub-native integration are intentionally deferred to a separate review. The useful core is the prompt contract:

```text
You are an advisory dependency-maintenance assistant.

The deterministic policy decision is authoritative and cannot be changed.
Use only the supplied package versions, release-note text, dependency role,
and CI facts. Do not execute code, recommend bypassing a gate, approve, or merge.

Return:
1. A two-sentence maintenance summary.
2. Any signal that deserves human attention.
3. Focused tests worth checking beyond required CI.
4. For a major update, a migration checklist and explicit OWNER REVIEW label.
5. Unknown when evidence is missing; do not guess.
```

An observation-only report could look like:

```text
Deterministic policy: PATCH CANDIDATE
Why: verified Dependabot identity; manifest/lockfile only; no resolved major;
     dependency review passed; package is not on the sensitive list.

AI maintenance brief (advisory only):
- Release appears limited to parser error handling.
- No runtime or engine change found in supplied notes.
- Confirm the existing parser tests and cross-platform build checks.

Merge authority: repository protections + maintainer approval, never AI.
```

### Possible future observation-only AI step

This is pseudocode, not an enabled workflow. Any concrete action, model endpoint, permissions, data retention, and prompt-injection boundary require a separate security review.

```yaml
jobs:
  ai-maintenance-brief:
    needs: classify
    if: needs.classify.outputs.advisory_mode != 'none'
    # Separate, non-required job with no repository API permissions or secrets.
    permissions: {}
    steps:
      - name: Generate optional maintenance brief
        # Invocation mechanism intentionally omitted. A future design must use
        # a provider-scoped model credential with no repository API authority.
        # Input: bounded policy JSON + allowlisted, byte-limited release notes.
        # Output: bounded, escaped, attributed workflow-summary text only.
```

Release-note text and model output are untrusted data. A future implementation must not follow model-selected URLs, expose CI logs or environment data, or rely on prompt instructions as the security boundary. Claims should be attributed, for example “supplied release notes state,” rather than presented as independently verified facts.

If the AI service is unavailable, manipulated, or returns malformed output, the deterministic classifier remains usable and unchanged. The AI job must be non-required, and its failure cannot enable a candidate, fail a required gate, suppress the deterministic result, or affect pull request state. AI adds explanation, not authority.

## Goals

- Reduce the time maintainers spend repeatedly revisiting routine dependency pull requests.
- Keep dependencies current in smaller increments.
- Make the automatic path deterministic, auditable, and fail-closed.
- Preserve existing review, signed-commit, and branch-protection requirements.
- Keep major updates visible for deliberate migration and testing.
- Avoid personal access tokens, custom bots, third-party merge services, and new third-party actions in the auto-merge policy workflow. Existing pinned third-party actions in required CI checks remain separate dependencies.

## Non-goals

- Automatically approving pull requests.
- Bypassing branch protection, rulesets, required checks, or reviews.
- Automatically merging major version updates.
- Automatically merging arbitrary pull requests based on a label or title.
- Parsing pull request titles to infer update risk.
- Automatically merging GitHub Actions updates in the initial rollout.
- Replacing Dependabot with another dependency update service.
- Letting AI determine eligibility, approve, enable auto-merge, or merge.
- Treating an AI-generated summary as security evidence or a required check.

## Current repository state

The following was observed when this proposal was written and must be rechecked before implementation:

- `.github/dependabot.yml` monitors npm in `/`, npm in `/webview-ui`, and GitHub Actions.
- Each ecosystem groups patch and minor updates; major updates remain separate.
- `@types/vscode` is excluded from the root npm group because it can require a matching `engines.vscode` change.
- Normal version updates have a seven-day cooldown; security updates do not.
- Native repository auto-merge is disabled.
- `main` requires an approving review, including applicable code-owner and latest-push requirements.
- `main` requires branches to be current before merge.
- Signed commits and administrator enforcement are enabled.
- No CI status checks are currently configured as required branch checks.
- The repository's `GITHUB_TOKEN` defaults to read-only and GitHub Actions is not allowed to approve pull requests.
- Dependency Review does not explicitly fail on development and unknown dependency scopes, although development dependencies execute during installation, linting, tests, and packaging.

The lack of required status checks is a hard blocker. Auto-merge must not be enabled until the checks that protect `main` are explicitly required. A green check displayed on a pull request is not a merge gate unless branch protection or a ruleset requires it.

## Policy principle

Eligibility must be a positive allowlist:

```text
eligible = verified Dependabot PR
        AND supported npm ecosystem
        AND every declared and resolved update is explicitly allowed
        AND every repository-specific safeguard passes
```

The implementation must not use `update type != major`. Missing, malformed, new, or unsupported metadata must produce a manual-review result. This guarantees that an unknown update category cannot become eligible merely because it was not recognized as major.

## Proposed eligibility policy

A pull request is eligible only when every condition below is true:

1. The pull request author is exactly `dependabot[bot]`.
2. The base branch is `main`.
3. The head repository is this repository, not a fork.
4. The pull request is open, ready for review, and does not have the `do-not-merge` opt-out label.
5. A live API lookup confirms the immutable Dependabot account ID, target repository ID, and other expected pull request identities. Logins, branch names, titles, and event-payload values are not sufficient by themselves.
6. The pull request has exactly one commit and it is the current head commit. Its author account ID and canonical email match Dependabot, its committer matches the expected GitHub web-flow identity, and its GitHub-generated signature is valid, `wasSignedByGitHub`, and has the expected immutable signer ID. The implementation must establish these values from current Dependabot fixtures and keep tests for them. Supporting multi-commit Dependabot pull requests would require paginating and verifying every commit instead.
7. Only one supported npm project changes: `/` or `/webview-ui`.
8. The base and head `package.json` files parse strictly as data. At most five direct dependency requirements change. Each old and new requirement must match an explicitly supported grammar, initially exact `X.Y.Z` or caret `^X.Y.Z`; the operator must remain unchanged, the embedded versions must be strict non-prerelease SemVer, the new version must be greater than the old version, and the transition must be exactly patch or minor. Any other range syntax, alias, protocol, widening, npm script, engine, override, package-manager setting, or unrelated field change makes the pull request manual.
9. The base and head npm lockfiles parse strictly as data and have a specifically supported lockfile version. Their `packages` maps are compared by exact package path. Each changed non-root path exists in both versions and has an unambiguous old-to-new patch or minor transition. Any new path, removed path, deduplication move, ambiguous pairing, unsupported field change, or unknown format makes the pull request manual.
10. Every changed resolved package uses the npm registry and has expected integrity metadata. No resolved version is a major transition, prerelease, unsupported version format, local path, Git source, or non-registry URL.
11. A minor update does not cross between `0.x` minor lines, where SemVer does not promise API stability.
12. No declared or resolved dependency has a repository-specific exclusion.
13. The pull request updates at most five direct dependencies and changes at most 25 resolved package paths. Larger changes receive normal manual review. One resolved change means one non-root lockfile `packages` path whose version differs between base and head; the path counts once, while additions and removals are always manual.
14. Only the expected manifest and lock files changed:
    - root npm: `package.json` and/or `package-lock.json`;
    - webview npm: `webview-ui/package.json` and/or `webview-ui/package-lock.json`.
15. The exact pull request head commit and live pull request state evaluated by the policy are still current immediately before the write operation.

The initial repository-specific exclusion list contains `@types/vscode`. Updates to that package can raise the extension's minimum supported VS Code version and must remain a deliberate product decision.

The seven-day cooldown is not an eligibility control because it does not apply to security updates. Otherwise-eligible security updates follow the same policy and still require human approval; the workflow does not request Dependabot-alert access or introduce a PAT or GitHub App credential merely to distinguish them.

### Decision matrix

| Change | Native auto-merge eligibility |
| --- | --- |
| npm patch, all safeguards pass | Eligible |
| npm minor, all safeguards pass | Eligible after patch-only rollout succeeds |
| npm `0.x` patch | Eligible after normal checks and approval |
| npm `0.x` minor | Manual |
| Direct production dependency patch/minor | Eligible after normal checks and approval |
| Development or indirect dependency patch/minor | Eligible after normal checks and approval |
| Group of one to five eligible npm updates | Eligible |
| Group of more than five updates | Manual |
| More than 25 resolved dependency changes | Manual |
| `@types/vscode` | Manual |
| GitHub Actions update | Manual in the initial design |
| Major update | Manual |
| Patch/minor update that resolves a transitive major or prerelease | Manual |
| Prerelease or non-SemVer update | Manual |
| Unknown or missing metadata | Manual |
| Unexpected file or maintainer-authored commit | Manual |
| Pull request with `do-not-merge` | Ineligible while the label remains |

For grouped pull requests, every direct and resolved dependency change must qualify from the actual manifest and lockfile diff. Commit titles, pull request text, and a top-level "highest update type" are not authorization inputs. A single excluded, added, removed, ambiguous, or uncertain dependency makes the entire group manual.

## Why GitHub Actions updates start as manual

An Actions dependency update changes code that executes inside CI and may receive a repository token. Even a patch update therefore has a different trust profile from an npm lockfile update. Existing Actions are pinned to full commit SHAs, which is good supply-chain hygiene and should remain unchanged.

After the npm policy has operated safely, maintainers can separately consider an allowlist of GitHub-owned Actions. That expansion is not implied by this proposal and should receive its own security review.

## Required repository protections

Before enabling native auto-merge, maintainers should configure branch protection or a repository ruleset so that the always-running checks below are required for `main`. Required checks must use their exact observed context names and expected GitHub App source, not only their workflow display names. As of December 9, 2026, the relevant contexts include:

- `build (ubuntu-latest)`;
- `build (macos-latest)`;
- `build (windows-latest)`;
- `fuzz (22.x)`;
- `dependency-review`;
- `Analyze (typescript)` and the separate GitHub Advanced Security `CodeQL` result, if both are intended gates; and
- the PR Size Checker after its generic `build` job context is renamed to a unique name.

The current `license/cla` check should also receive an explicit include-or-exclude decision rather than being assumed to be a required gate.

Before `dependency-review` becomes a gate for this policy, configure it to fail on `runtime`, `development`, and `unknown` scopes, use an explicit accepted severity threshold, keep `warn-only` disabled, and fail closed on incomplete dependency snapshots or API errors. Development dependencies are in scope because npm executes them during build and test workflows.

The stock Dependency Review Action retries dependency-snapshot warnings but does not fail after the retry timeout. The check therefore needs an independent native API step that fails on API errors or a nonempty `x-github-dependency-graph-snapshot-warnings` response header. The complete manifest and lockfile comparison remains authoritative; the fully paginated Dependency Review diff is an independent vulnerability and completeness signal, not the source of old-to-new package pairing.

Checks with path filters must not be marked required unless they are changed to report a successful result for every pull request. Otherwise, a skipped workflow can leave a required check pending forever. The existing Docs Check and Prettier Check currently use path filters and need this consideration.

The following protections should remain enabled:

- at least one approving review;
- dismissal or invalidation of stale approval after relevant pushes;
- approval of the latest reviewable push where enforced by the organization ruleset;
- required code-owner review where applicable;
- strict status checks against the latest `main`;
- conversation resolution;
- signed commits;
- administrator enforcement; and
- no force pushes or branch deletion on `main`.

Only after these prerequisites are verified should repository administrators enable native auto-merge. The automation must never use `--admin` or any bypass capability.

Strict status checks do not refresh Dependabot branches. After one dependency pull request merges, another may remain behind `main`; native auto-merge will wait, and Dependabot may not rebase it until a later update run. The initial rollout should accept that delay and possible reapproval rather than adding a branch-writing credential. Any future branch-refresh design must account for the one-commit provenance rule, approval invalidation, and CI behavior.

## Native GitHub design

### Included implementation

The experiment includes:

- `.github/workflows/dependabot-automerge-observe.yml`, which classifies same-repository npm Dependabot pull requests and writes only to the workflow summary;
- `.github/CODEOWNERS`, which requires the repository maintainer team to review workflow and dependency-manifest changes;
- a hardened Dependency Review configuration covering runtime, development, and unknown scopes; and
- explicit rejection of incomplete Dependency Review snapshots.

The observation workflow grants only `contents: read` and `pull-requests: read`. It does not check out or execute pull request content, and it has no permission to approve, label, modify, or merge the pull request.

The compact classifier verifies immutable pull request and commit provenance, restricts changes to one npm project, queries GitHub's Dependency Review API, rejects vulnerable or ambiguous updates, and routes major, prerelease, `0.x` minor, `@types/vscode`, oversized, and unsupported updates to manual review. Its intentionally conservative output is evidence for designing Phase 2, not merge authorization.

The Phase 1 workflow contains no checkout step and executes only the reviewed, SHA-pinned `actions/github-script` action. A future write-capable phase must bind its workflow and policy code to current `main`, because old workflow runs can otherwise be rerun after policy changes.

Native auto-merge requests created with `GITHUB_TOKEN` may not emit the normal `push`-triggered workflow runs after merging. Phase 2 must decide whether required pull-request checks are sufficient or whether it needs a separately reviewed GitHub App or explicit main-branch reconciliation mechanism.

The implementation should use three jobs with separate permissions in one default-branch workflow triggered by `pull_request_target` activity for `main`: disarm, classify, then apply. Organization administrators must first confirm that the active GitHub Actions event policy permits this event for the repository. Dependabot itself bypassing some Actions policies does not prove that a repository workflow triggered by a Dependabot pull request is allowed.

If the organization policy does not permit `pull_request_target`, the implementation should remain report-only or receive a separately reviewed privilege-separation design. The repository must not broadly relax organization policy simply to enable this feature.

Runs should use a per-pull-request concurrency group with `cancel-in-progress: true` to reduce stale-run races. Cancellation is not transactional or an ordering guarantee, so every write job must re-fetch live state immediately before mutation. `--match-head-commit` protects enable operations from head changes; disable operations and same-head state changes remain best-effort.

### 1. Disarm stale policy state

For state-invalidating events, a small write-capable job would first:

- reject anything that a live API lookup does not identify as a same-repository Dependabot pull request;
- inspect the current native auto-merge request through GitHub's GraphQL API; and
- disable an existing policy-managed request before the more expensive classification starts.

The initial implementation would be the only workflow allowed to enable auto-merge on Dependabot pull requests. A request is policy-managed only when GitHub reports `github-actions[bot]` as the enabling actor, squash as the merge method, and a fixed policy marker in the requested commit body. GitHub does not expose a workflow or run ID on an auto-merge request, so this exclusivity is a repository governance requirement. Human-enabled requests are reported but not disabled by this policy.

### 2. Read-only classification

The classification job would:

- run on a GitHub-hosted runner;
- have only `contents: read` and `pull-requests: read`;
- reject non-Dependabot authors before doing any other work;
- use no external metadata or policy action;
- use a protected in-repository classifier with no runtime package installation;
- use only GitHub-provided APIs, GitHub CLI, the runner's standard runtime, and any required first-party GitHub action pinned to a reviewed full commit SHA;
- independently retrieve and paginate the complete commit and file lists through the GitHub API and compare the API totals with the retrieved counts;
- require one current commit with canonical Dependabot author, GitHub committer, and GitHub-generated signer identities;
- fetch the base and head manifest and lockfile blobs through the GitHub API and parse them only as untrusted data;
- compare every path in the parsed base and head lockfile `packages` maps;
- retrieve the fully paginated Dependency Review diff, including transitive changes and all scopes, and reject a nonempty snapshot-warning header;
- cross-check API dependency records against the authoritative lockfile comparison, treating any mismatch or ambiguous old-to-new pairing as manual;
- reject parse failures, renamed or deleted files, incomplete API results, and unsupported values; and
- evaluate every dependency rather than trusting commit or pull request prose; and
- emit a boolean eligibility result plus human-readable reasons in the workflow summary.

It must not check out, source, import, or execute code from the pull request. In particular, it must never run `npm install`, package scripts, or a script supplied by the pull request under `pull_request_target`. If the protected classifier is checked out, the workflow must explicitly select the trusted base/default-branch commit and disable persisted checkout credentials. Parsed pull request files must be treated only as data.

### 3. Apply current policy state

The final job would run after classification, including on classifier failure, and would have the minimum permissions required to manage native auto-merge: `contents: write` and `pull-requests: write`. It would not receive repository or organization secrets.

Immediately before any mutation, this job must independently re-fetch the live author and repository IDs, base, head, commit count, state, draft status, labels, changed-file count, and existing auto-merge request. Classification is advisory until this final state check succeeds. A missing, stale, failed, or indeterminate result takes the cleanup path, which disables an auto-merge request previously created by this automation rather than leaving stale state armed.

For an eligible pull request, the implementation uses GitHub's `enablePullRequestAutoMerge` GraphQL mutation with variables, squash merge, a fixed policy marker, and `expectedHeadOid` bound to the classified head commit. GitHub stores the request while checks or review remain pending and completes it only after native branch protections are satisfied. If every gate is already satisfied, GitHub may reject storing an auto-merge request; the workflow fails closed rather than directly merging.

`GH_TOKEN` is the job's ephemeral `github.token`. Event-derived values are passed as API variables rather than interpolated into generated query or shell source. `expectedHeadOid` is a final compare-and-swap, not the only race control.

For an ineligible Dependabot pull request, the workflow should not enable auto-merge. If a policy-managed request still exists, the cleanup path should disable it. An unknown or human-enabled request should be reported without claiming ownership.

The workflow should run again for relevant state changes, including `opened`, `reopened`, `synchronize`, `ready_for_review`, `converted_to_draft`, `edited`, `labeled`, `unlabeled`, and `auto_merge_enabled`. State-invalidating events follow disarm, classify, and apply. An `auto_merge_enabled` event whose request is not policy-managed is audit-only: report it and perform no disable or enable mutation. On synchronization, the disarm job should remove any policy-managed request before the new head is classified. A new head commit must invalidate the previous decision and be evaluated from the beginning.

The `do-not-merge` label is a classifier opt-out, not a native branch-protection gate. Label handling is asynchronous, and events created with `GITHUB_TOKEN` do not reliably trigger another workflow. A maintainer who needs an immediate stop should first disable auto-merge or convert the pull request to draft, then apply `do-not-merge` to prevent a later policy event from re-enabling it. Manual auto-merge disablement alone is not a permanent opt-out if a later event makes the pull request eligible again.

## Approval model

The recommended first implementation does not auto-approve.

The current organization rules require human approval, and the repository currently prevents GitHub Actions from approving pull requests. Those controls should remain in place. Enabling Actions to approve would expand the authority of every eligible workflow token and collapse the independent-review boundary that makes this proposal low risk.

If maintainers later want a fully unattended path, that is a separate governance and security decision. It should not be introduced as an incidental extension of this workflow.

## Threat model and mitigations

| Risk | Mitigation |
| --- | --- |
| A pull request impersonates Dependabot | Check immutable account and repository IDs plus canonical author, committer, and GitHub-generated signature identities. Do not trust branch names or titles. |
| A major or prerelease update is hidden transitively | Compare the complete resolved dependency graph and both lockfiles, not only declared Dependabot metadata. Unknown values fail closed. |
| A maintainer modifies an otherwise eligible PR | Require exactly one current commit with expected immutable Dependabot author, GitHub committer, and GitHub signature signer identities. |
| A package uses unusual or unstable version semantics | Reject prereleases, unknown formats, and `0.x` minor transitions. Maintain a sensitive-package denylist. |
| A large grouped or transitive update increases blast radius | Limit eligible groups to five declared and 25 resolved dependency changes, then roll out patches before minors. |
| A dependency update changes source or automation | Permit only the expected npm manifest and lock files. Workflow changes remain manual. |
| Privileged workflow executes attacker-controlled code | Never check out or execute PR content under `pull_request_target`; run only protected classifier code and treat fetched files as data. |
| Workflow expression or shell injection | Pass event data through quoted environment variables and avoid generating shell source from event fields. |
| An action tag is moved or compromised | Use no third-party action in the authorization path; pin any required first-party GitHub action to a reviewed full commit SHA. |
| A write token is over-privileged or leaked | Give classification only a read-only ephemeral `GITHUB_TOKEN`; give the mutation job its own short-lived, job-scoped token; use no repository secrets, PAT, or custom App credential. |
| CI is visible but not enforced | Make the selected checks required before enabling repository auto-merge. |
| Dependency Review misses vulnerable development code | Configure all scopes, independently reject snapshot warnings, and make lockfile comparison authoritative. |
| An older workflow run re-enables stale policy | Disarm first, serialize by PR, cancel superseded runs, re-fetch live state before mutation, bind enabling to the head SHA, and default failures to cleanup. |
| A stale approval survives a changed dependency PR | Retain stale-review dismissal/latest-push approval, disable the old request on synchronization, and re-evaluate the new head from the beginning. |
| Automation bypasses policy | Never use administrator merge, bypass lists, direct pushes, or a token exempt from branch protection. |
| A bad update still passes tests | Keep human approval, small groups, full-graph Dependency Review, the version-update cooldown where it applies, and a documented revert path. |
| A writer manually enables auto-merge for an ineligible PR | Audit and report it, but do not claim policy ownership or disable a human-enabled request. An authorized writer already retains direct merge authority. |

## Rollout plan

### Phase 0: Agree on policy

- Review this proposal.
- Decide the sensitive dependency denylist and declared/resolved dependency limits.
- Confirm which exact check names should be required.
- Merge only the observation workflow; do not enable repository auto-merge.

### Phase 1: Enforce prerequisites and observe

- Confirm the organization Actions event policy permits the proposed trigger.
- Configure exact required status checks and expected source Apps on `main`.
- Harden Dependency Review for runtime, development, unknown, and incomplete snapshot results.
- Rename ambiguous check contexts before requiring them.
- Observe the included classifier in read-only/report-only mode.
- Run it for at least two Dependabot schedules without enabling auto-merge.
- Compare its decisions with maintainer decisions and record false positives or unclear cases.
- Optionally compare an advisory AI maintenance brief with maintainer notes, without changing classification or pull request state.

### Phase 2: Patch-only native auto-merge

- Enable repository auto-merge.
- Implement patch-mode native auto-merge in a separate PR only after every precondition is enforced.
- Allow the workflow to schedule eligible npm patch updates.
- Continue requiring human approval.
- Stop the rollout if the workflow enables auto-merge for any PR a maintainer considers outside policy.

### Phase 3: Minor npm updates

- Expand eligibility to npm minor updates only after the patch-only period is uneventful.
- Consider minor mode only through a later explicit policy decision.
- Keep `0.x` minor, sensitive dependencies, large groups, workflow updates, and majors manual.

Any future expansion, especially GitHub Actions updates or automatic approval, requires a new explicit decision.

## Operations and rollback

For an individual pull request, maintainers can immediately stop a pending merge by disabling auto-merge, converting the pull request to draft, or closing it. Apply `do-not-merge` as the persistent classifier opt-out before returning it to a mergeable state.

Phase 1 creates no auto-merge requests, so rollback is disabling or reverting the observation workflow. Any later write-capable implementation must include the disarm, ownership marker, reconciliation, and global sweep behavior described above before activation.

Workflow summaries should state why a PR was eligible or manual without printing tokens or unnecessary package metadata. The Actions audit trail and pull request timeline provide the record of who enabled auto-merge, who approved, which checks passed, and which commit merged.

## Success criteria

The proposal is successful if it reduces manual revisits without weakening review or increasing dependency-related regressions. Suggested measures are:

- number of PRs classified eligible versus manual;
- time from all gates passing to merge;
- number of classifier disagreements during report-only mode;
- number of auto-merge requests later disabled;
- dependency update reverts or post-merge failures; and
- maintainer time spent on routine dependency PR handling.

Zero direct or resolved major updates scheduled by this workflow is a hard invariant, not a target metric. Native auto-merge is repository-wide, so an authorized writer can still enable it manually; the workflow can audit and react to that event but cannot remove the writer's existing merge authority.

## Open questions

1. Are five direct and 25 resolved package-path changes the right eligibility limits?
2. Should direct production dependency minor updates wait for a longer observation period than development and indirect updates?
3. Which additional packages, if any, belong beside `@types/vscode` on the manual-review list?
4. Should otherwise-eligible security updates follow this policy despite not receiving the version-update cooldown?
5. Should Docs Check be converted to an always-reporting workflow so it can become a required check?
6. How long should each report-only and patch-only rollout phase run?
7. Would a short AI maintenance brief reduce review time, or add noise?
8. Which evidence is safe and useful to provide to an advisory model?
9. Should AI summaries be limited to candidates, or also prepare migration checklists for owner-reviewed majors?

## References

- [GitHub: Automating Dependabot with GitHub Actions](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/automating-dependabot-with-github-actions)
- [GitHub: Automatically merging a pull request](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request)
- [GitHub: Secure use reference for GitHub Actions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions)
- [GitHub: Dependency Review Action](https://github.com/actions/dependency-review-action)
