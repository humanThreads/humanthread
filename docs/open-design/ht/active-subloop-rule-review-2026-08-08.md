# Active SubLoop Rule Review: create_worktree

## Scope

This review covers the first active SubLoop in `Gelsang Project Loop`:
`loop_definition_gelsang_project_v1/create_worktree`.

## Confirmed Responsibility

- Project-level `prepare_task_branch` owns normal task branch and worktree creation.
- Task-level `create_worktree` validates and reuses that worktree.
- Direct task-level execution may create the worktree only when it does not exist.

## Local Contract

- `taskBranch` comes from the platform and must match `{year}-{shortId}`, such as `2026-HT100013`.
- The worktree path is `.worktrees/<taskBranch>`.
- The task branch is based on the latest remote production branch, not the staging branch.
- Existing worktrees are inspected with `git worktree list --porcelain`.
- Dirty, active, locked, or ambiguous worktrees are never deleted or force-reset.
- A successful stage must produce `artifacts/create-worktree/context.json` containing the repository root,
  worktree path, task branch, base branch and commit, target HEAD, create/reuse result, clean state, and
  the inspected worktree list.
- The stage may continue only after the branch, HEAD, path, clean state, and evidence are verified.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/worktree--create_worktree/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/worktree--create_worktree/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/worktree--create_worktree/rules/project-rules.md`

---

# Active SubLoop Rule Review: get_requirement

## Confirmed Responsibility

- Read the current task, project context, and explicitly related project documents through HumanThread MCP.
- Freeze the run input so `analyze_requirement` can work without input drift.
- Do not analyze requirements, ask for business confirmation, create a PRD, or change task status in this stage.

## Local Contract

- The snapshot identity must match `taskId`, `projectId`, and the platform-provided `taskBranch`.
- Each source records a stable ID, title or project-relative path, version when available, read time, and content digest.
- Source content is stored under `artifacts/get-requirement/sources/`.
- The required manifests are `artifacts/get-requirement/input-snapshot.json` and
  `artifacts/get-requirement/source-manifest.json`.
- Online runs must read MCP again. Offline reuse is allowed only for a complete, verifiable snapshot of the same
  task, project, and branch, and must be marked `cached` with the offline reason.
- Missing tasks, mismatched projects, permission failures, missing versions, empty responses, digest mismatches, or
  invalid JSON return `NEEDS_CLARIFICATION`; they must not be reported as success.
- A successful run may route only to `analyze_requirement`.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/mcp--get_requirement/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/mcp--get_requirement/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/mcp--get_requirement/rules/project-rules.md`

---

# Active SubLoop Rule Review: analyze_requirement

## Confirmed Responsibility

- Consume only the frozen `get_requirement` input snapshot.
- Analyze completeness, risks, assumptions, conflicts, and verifiable acceptance criteria.
- Open or resume a HumanThread `requirement_conversation` for blocking decisions and wait for user answers.
- Do not create the final PRD or change task state in this stage.

## Local Contract

- Required outputs are `artifacts/analyze-requirement/analysis.json` and
  `artifacts/analyze-requirement/questions.json`.
- Every blocking question includes known facts, impact, a required decision, and fixed options when possible, plus
  free-text input for additional context.
- Interaction IDs and versions are recorded in `artifacts/analyze-requirement/interaction.json`.
- Unanswered, conflicting, or unverifiable answers return `NEEDS_CLARIFICATION` and preserve a resumable checkpoint.
- `SUCCESS` and routing to `confirm_requirement` are allowed only after all blocking questions are resolved and
  acceptance criteria are executable.

## Platform Interaction

The project graph now declares `requirement_conversation` on `analyze_requirement`, with collaborators, assignee,
creator, and project administrators able to reply. Confirmation is restricted to the assignee, creator, or project
administrator. The interaction exposes a single-select decision (`clarified` or `not_ready`) and an optional free-text
answer.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/loop.yaml`

---

# Cross-SubLoop UI Contract Update

For any Web or desktop feature, the PRD must define the complete UI contract: page/window inventory, hierarchy and
layout boundaries, responsive or window-size behavior, loading/empty/success/error/permission/offline states, every
button and control action, route parameters and return/deep-link behavior, drill-down screens, and animation trigger,
duration, end state, interruption, and reduced-motion behavior. Backend-only PRDs must explicitly mark this section
not applicable and explain why.

The plan must map every `UI-*`, `INT-*`, route, drill-down, state, and animation item to implementation files, a step,
acceptance criteria, automated assertions, and screenshot/actual-test evidence. Develop must implement and record
coverage for those items. Test must verify them individually and write `artifacts/test/ui-coverage.json`; a smoke test
or one screenshot cannot replace item-level evidence.

## Updated Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/prd--write_prd/templates/prd.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/prd--write_prd/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/prd--write_prd/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--write_plan/templates/plan.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--write_plan/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--write_plan/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--develop/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--develop/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/templates/ui-coverage.json`

The implementation matrix is also present in the `write_plan` template, and `develop` summaries now require a UI
coverage section so the UI contract remains traceable through implementation.

## Test Node Contract

- `test` now owns automated/static checks and scriptable Web/Desktop verification.
- `artifacts/test/test-report.json` records commands, runtime versions, exit codes, acceptance results and reproducible failures.
- `artifacts/test/ui-coverage.json` records each `UI-*`, `INT-*` and animation item, including viewport/window, state,
  route or drill-down, result and evidence.
- UI success requires item-level checks for all declared pages/windows, states, controls, routes, drill-downs, animation
  behavior and `prefers-reduced-motion`; a smoke test or one screenshot is insufficient.
- Human interaction and screenshots remain in the following `business_test` and `upload_screenshot` nodes.

## Test Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/templates/ui-coverage.json`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/schemas/test-report.schema.json`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--test/schemas/ui-coverage.schema.json`

---

# Active SubLoop Rule Review: business_test

## Confirmed Responsibility

- This is the task-level real-business verification node; it does not aggregate all milestone tasks.
- The project-level release Loop owns merging all task branches to staging and running the milestone-wide business test.
- This node validates the current task's PRD, acceptance criteria, test report, knowledge documents, and actual runtime.

## Local Contract

- Each current-task scenario and `AC-*` receives a reproducible result and evidence in
  `artifacts/business-test/business-test-report.json`.
- Web/Desktop interactions are manually observed for every page/window, state, control, route, return/deep-link,
  drill-down, animation, and reduced-motion item; observations are recorded in `ui-observations.json`.
- `actual-test-summary.md` records normal summary, error summary, reproduction steps, environment, and screenshot
  candidates for the next upload node.
- Implementation failures suggest `develop`; automation/test-script gaps suggest `test`; environment blocks are not
  success and require clarification.

## Routing

The project graph allows successful flow to `upload_screenshot` and bounded feedback to `test` or `develop`, so an
actual failure can return to the responsible stage instead of following the nominal sequence.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/loop.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--business_test/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--business_test/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--business_test/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--business_test/templates/business-test-report.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--business_test/schemas/business-test-report.schema.json`

---

# Active SubLoop Rule Review: upload_screenshot

## Confirmed Responsibility

- Consume screenshot candidates from the current task's `business_test` observations.
- Capture or normalize the required Web/Desktop evidence, remove sensitive data, upload to the current task/LoopRun,
  and verify attachment metadata.
- Do not commit screenshot binaries or change business-test conclusions.

## Local Contract

- Every required `UI-*`, `INT-*`, `ANIM-*`, or `AC-*` item is uploaded, reused by content hash, or explicitly marked
  `not_applicable` with a reason.
- `artifacts/upload-screenshot/screenshot-manifest.json` records attachment ID/link, SHA-256, UI/AC reference,
  viewport/window, capture time, and sanitization notes.
- `screenshot-summary.md` records upload results, failures, retries, and evidence links.
- Uploads are scoped to the current task or LoopRun; no cross-project or Space-root uploads are allowed.
- Missing upload capability, failed redaction, inaccessible attachment metadata, or unresolved candidates blocks success.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--upload_screenshot/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--upload_screenshot/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--upload_screenshot/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--upload_screenshot/templates/screenshot-summary.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--upload_screenshot/schemas/screenshot-manifest.schema.json`

---

# Active SubLoop Rule Review: cleanup

## Confirmed Responsibility

- Finish the task-level Loop only after the task branch and evidence are safely pushed.
- Remove the exact current task worktree and explicitly declared package/build caches.
- Preserve the task branch, commits, PRD/plan, test reports, platform attachments, and runtime evidence.

## Local Contract

- Verify push manifest remote HEAD, worktree cleanliness, lock/process ownership, and evidence sync before deletion.
- Never remove a current, dirty, locked, active, or ambiguous worktree; never use force removal, broad `rm -rf`, or
  `git clean -fdx`.
- Cache deletion is limited to plan-declared exact paths after dry-run confirmation.
- `artifacts/cleanup/cleanup-manifest.json` records before/after Git state, exact targets, status
  (`removed`/`already_absent`/`blocked`), dry-run evidence, and preserved paths.
- Cleanup is idempotent; success routes to `end`, while unsafe targets return `NEEDS_CLARIFICATION`.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/worktree--cleanup/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/worktree--cleanup/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/worktree--cleanup/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/worktree--cleanup/templates/cleanup-summary.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/worktree--cleanup/schemas/cleanup-manifest.schema.json`

---

# Project SubLoop Rule Review: integrate_staging

## Confirmed Responsibility

- Consume the platform `snapshot_release` candidate list and project production/staging branch configuration.
- Merge every milestone task branch from the remote repository into the latest remote staging branch in order.
- Resolve conflicts using each task's PRD, plan, knowledge documents, test reports, and screenshot evidence.
- Push the integrated staging branch for the project-level business test; do not modify task branches or production.

## Local Contract

- Work in an isolated release integration worktree, starting from recorded remote staging HEAD.
- `merge-log.json` records each task branch source HEAD, merge commit, conflict files, resolution rationale, and checks.
- `integration-manifest.json` records candidate snapshot, staging start/end/remote HEAD, worktree and evidence.
- Unknown remote changes, unresolved conflicts, missing task evidence, or push/read-back mismatch block success.
- A bounded retry route to `integrate_staging` is available for recoverable integration attempts.

## Local Files

- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/loop.yaml`

---

# Project SubLoop Rule Review: release_production

## Confirmed Responsibility

- Execute only after a current, approved production gate and passing milestone business test.
- Merge the verified staging HEAD into `main`, push and read back the main HEAD, then deploy that exact release.
- Publish through local SSH `~/.ssh/hkprod` and preserve backup, deployment, health, Desktop/OSS, and rollback evidence.

## Local Contract

- Main merge is mandatory; a production deployment without a verified main merge is not a release.
- Production `.env.production`, SSH, Registry, and OSS credentials remain in their respective local/production
  environments and never enter platform, Git, manifests, logs, or screenshots.
- Deployment follows the production environment runbook: backup, db-init, image pull, Compose up, health checks,
  public-domain verification, and rollback on failure. `latest` is forbidden.
- Desktop packages, when included, require local SHA-256, OSS upload, anonymous 403, authenticated 302, and downloaded
  hash verification.
- `release-manifest.json`, `deploy-log.json`, and `verification.json` are required; production failures use bounded retry
  only after rollback is verified.

## Local Files

- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/loop.yaml`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/release-production--release_production/stage.yaml`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/release-production--release_production/prompts/main.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/release-production--release_production/rules/project-rules.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/release-production--release_production/templates/release-summary.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/release-production--release_production/schemas/release-manifest.schema.json`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/integrate-staging--integrate_staging/stage.yaml`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/integrate-staging--integrate_staging/prompts/main.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/integrate-staging--integrate_staging/rules/project-rules.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/integrate-staging--integrate_staging/templates/integration-summary.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/integrate-staging--integrate_staging/schemas/integration-manifest.schema.json`

---

# Project SubLoop Rule Review: business_test

## Confirmed Responsibility

- Run the milestone-wide business test against the exact staging HEAD produced by `integrate_staging`.
- Require complete evidence for every task in the release candidate: PRD, knowledge documents, automated tests,
  real-business tests, and screenshot manifest.
- Validate all task acceptance criteria plus cross-task interface/data/permission/configuration/navigation scenarios.
- Only a complete pass may enter production approval; failures return to `integrate_staging`.

## Local Contract

- `task-evidence-index.json` maps every candidate task to its evidence and detects omissions.
- `release-test-report.json` records each task AC, cross-task scenario, result, environment, and reproduction path.
- `ui-coverage.json` covers all included Web/Desktop pages/windows, states, controls, routes, drill-downs, animations,
  and reduced-motion behavior.
- The node is read-only and cannot change staging, task branches, or production.
- The graph provides bounded feedback to `integrate_staging` or a retry of this node; it cannot route directly to
  production approval on a failed or inconclusive result.

## Local Files

- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/loop.yaml`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/run-business-tests--business_test/stage.yaml`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/run-business-tests--business_test/prompts/main.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/run-business-tests--business_test/rules/project-rules.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/run-business-tests--business_test/templates/release-test-report.md`
- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/subloops/run-business-tests--business_test/schemas/release-test-report.schema.json`

---

# Project Gate Review: production_approval

`production_approval` is a platform `human_gate`, not a local SubLoop.

## Confirmed Responsibility

- Review the exact staging HEAD, integration manifest, task evidence index, release business-test report, and UI coverage.
- Record an immutable production approval decision; approval is the only route to `release_production`.
- A rejection records the reason and ends this release run at `rejected`; it does not overwrite evidence or mutate branches.

## Interaction Contract

- Uses `business_approval` with required `approved` / `rejected` selection and optional explanation.
- Only `release_approver` and `project_admin` may reply or confirm.
- The agent does not execute code, merge branches, or publish production from this gate.

## Local File

- `.humanthread/loops/branch-development-milestone-release--loop_definition_branch_release_v2/loop.yaml`

---

# Active SubLoop Rule Review: push_branch

## Confirmed Responsibility

- Close the task-level development flow by committing and pushing only the current task branch.
- Verify all PRD, plan, automated test, real business test, and screenshot evidence before push.
- Leave staging and production merging to the project-level release Loop.

## Local Contract

- Current branch must match the platform-provided task branch and all changed paths must be planned.
- Allowed commits include code, tests, and `docs/requirements/<taskBranch>/` documents; runtime records, caches,
  secrets, and platform structure locks are excluded.
- Remote task branch is checked before push; unknown remote commits, permission errors, or read-back HEAD mismatch block
  success. Force push, rebase, and published-commit amend are forbidden.
- `artifacts/push-branch/push-manifest.json` records final commit, remote HEAD, evidence references, pushed paths, and
  push verification time; `push-summary.md` records the command results and excluded paths.
- Evidence or implementation gaps can use bounded feedback routes to `test`, `business_test`, or `develop`.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/loop.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--push_branch/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--push_branch/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--push_branch/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--push_branch/templates/push-summary.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--push_branch/schemas/push-manifest.schema.json`

---

# Active SubLoop Rule Review: write_prd

## Confirmed Responsibility

- Consume only the approved `analyze_requirement` result and the current `confirm_requirement` decision.
- Generate one complete PRD with a stable task-branch-specific local path.
- Synchronize the same Markdown to the HumanThread `HUMANTHREAD` project under `需求文档/`.

## Local Contract

- Local authority: `docs/requirements/<taskBranch>/prd.md`.
- Run snapshot: `artifacts/write-prd/prd.md`.
- Manifest: `artifacts/write-prd/prd-manifest.json`, including local and remote SHA-256 digests.
- Remote path: `需求文档/<taskShortId>-prd.md`; existing documents are updated by version, not duplicated.
- Required PRD sections cover background, goal, scope, non-goals, users/scenarios, functional requirements,
  constraints, risks/rollback, acceptance criteria, unresolved items, and evidence.
- Approval or source-version mismatch, remote conflict, permission failure, or digest mismatch blocks success.
- Offline local drafting may be retained as `pending`, but the stage cannot report success or route to `write_plan`
  until remote synchronization and read-back verification succeed.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/prd--write_prd/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/prd--write_prd/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/prd--write_prd/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/prd--write_prd/templates/prd.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/prd--write_prd/schemas/prd-manifest.schema.json`

---

# Active SubLoop Rule Review: write_plan

## Confirmed Responsibility

- Consume only the synchronized, approved PRD and its manifest.
- Produce an executable implementation plan without redefining requirements.
- Synchronize the plan to the same HumanThread project for traceability.

## Local Contract

- Local authority: `docs/requirements/<taskBranch>/plan.md`.
- Run snapshot: `artifacts/write-plan/plan.md`.
- Manifest: `artifacts/write-plan/plan-manifest.json`, including PRD digest and local/remote plan digests.
- Every step has a stable ID, PRD requirement/acceptance mapping, dependencies, affected paths, implementation
  actions, validation commands, expected evidence, failure handling, rollback, and completion criteria.
- The plan is limited to the task worktree and task branch; it does not commit, push, or merge staging/production.
- Remote path: `需求文档/<taskShortId>-plan.md`; existing documents are updated by version, not duplicated.
- Remote synchronization and read-back digest verification are required before success or routing to `develop`.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--write_plan/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--write_plan/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--write_plan/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--write_plan/templates/plan.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--write_plan/schemas/plan-manifest.schema.json`

---

# Active SubLoop Rule Review: develop

## Confirmed Responsibility

- Consume the synchronized PRD and development plan.
- Implement only planned changes in the assigned task worktree and task branch.
- Keep resumable Git checkpoints and hand implementation evidence to the test node.

## Local Contract

- Verify task/project/branch/worktree identity before editing.
- Track every plan step, changed path, command summary, evidence, and checkpoint in
  `artifacts/develop/change-manifest.json`.
- Record current HEAD and clean/dirty state in `artifacts/develop/checkpoint.json` and summarize implementation in
  `artifacts/develop/implementation-summary.md`.
- Local checkpoint commits are allowed on the task branch; pushing, merging, rebasing, force reset, and unrelated
  refactoring are forbidden.
- Worker/device changes are manual and resume from Git checkpoints; project Loop and Agent Profile configuration must
  not change during development.
- `SUCCESS` means implementation steps are complete and recoverable, not that business tests passed. Testing is the
  next SubLoop.

## Local Files

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--develop/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--develop/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--develop/rules/project-rules.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--develop/templates/implementation-summary.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--develop/schemas/change-manifest.schema.json`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--analyze_requirement/stage.yaml`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--analyze_requirement/prompts/main.md`
- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/subloops/loop--analyze_requirement/rules/project-rules.md`

---

# Platform Gate Review: confirm_requirement

`confirm_requirement` is a platform `human_gate`, not a local Agent SubLoop. Its contract therefore lives in the
project-level `loop.yaml`.

## Confirmed Responsibility

- Review the analysis, risks, assumptions, and acceptance criteria produced by `analyze_requirement`.
- Record an immutable approval decision tied to the current LoopRun and evidence.
- Route approval to `write_prd`; route a rejection through a bounded feedback edge to `analyze_requirement`.

## Interaction Contract

- Uses `business_approval` with a required single-select decision: `approved` or `rejected`.
- Provides optional free-text approval notes.
- Reply and confirmation roles are limited to the task assignee, task creator, and project administrator.
- Version conflicts or expired interactions require a refresh/new activation; they must not overwrite approval history.

## Local File

- `.humanthread/loops/gelsang-project-loop--loop_definition_gelsang_project_v1/loop.yaml`
