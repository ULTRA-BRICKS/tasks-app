# UB-119 browser verification report

Worktree: `/home/ultra/work/tasks-app-UB119-ci-20261016`.
Branch: `fix/UB-119-release-browser`; unchanged HEAD `48276f9`.
Sole writer: fix agent. No commits, push, tracker/Telegram writes, credentials changes, production access, server authentication-limit changes, new skips, retries changes, hook bypasses, or baseline refreshes.

## Reproduced and corrected

- `searchable-combobox.spec.ts:377`: original CDP `Input.synthesizeScrollGesture` left `scrollTop=0`. Red: `test-results/ub119/red.log`, exit 1, one failure and one pass. The screenshot was opened and showed the list at its top. Native `touchStart`/six `touchMove`/`touchEnd` events now exercise the same third-option coordinates, with a DOM hit-test proving the origin is an option. Assertions still require positive scroll, one selected option, zero PATCH requests during the swipe, and exactly one save after a subsequent tap. No direct scrollTop assignment or app change.
- `session-fixture.ts`: controlled real-page login responses HTTP 401/INVALID_CREDENTIALS and HTTP 429/RATE_LIMITED previously surfaced only an absent issue-row timeout. Red: `test-results/ub119/diagnostic-red.log`, exit 1, both regression cases failed for that exact mismatch. Login now awaits the POST response and reports its HTTP status and bounded error body before the unchanged issue-row assertion. Cookie reuse and real server policy are unchanged. The permanent regression spec uses a distinct worker fixture so another spec's cached login cannot bypass the form.
- Additional neighboring WebKit failure: `task-preview.spec.ts:172` found zero animations after polling the closing attribute in requestAnimationFrame. It reproduced in `neighbors.log` and isolated `focused.log`. The test now observes the closing attribute mutation before dispatching Escape, avoiding a later frame that can miss the short CSS exit. All animation count, opacity, focus, same-node and reopening assertions remain. Exact case passed both browsers in `animation.log`, then three iterations per browser in `repeat.log`. Product CSS/component code is unchanged.

## Hosted evidence and unresolved attribution

Base/main hosted evidence was also inspected: `/home/ultra/work/tasks-read-bugs-evidence-20261016/finish-20261016/base-hosted-failure.log` (run143), lines 2933–2934 and 2969–2974 show the same swipe failure and retry, expected scrollTop > 0 but received 0. Thus the swipe blocker predates this branch.

Read-only hosted log: `/home/ultra/work/tasks-read-bugs-evidence-20261016/finish-20261016/hosted-ci-current.log` (PR65 run146 job12703). The first long-description failure was END-OF-DESCRIPTION absent after the preview was visible; its retry and subsequent tests failed at the login helper's issue-row assertion. The provided directory contains logs, not that hosted run's PNG/trace/error-context files. Therefore neither the first preview failure nor the later 12 login failures has a proven HTTP/root-cause attribution. The real limiter is a plausible cascade mechanism, not a diagnosed cause of those hosted failures.

The long-description test passed unchanged alone, in the first four-spec Chromium and WebKit runs, and is included in the final neighboring gate. Its mock was not changed without a reproduced cause. The new login diagnostic distinguishes future 401/429 failures instead of disguising them as missing rows.

## Commands and results

All browser runs use `env -u CI WEB_PORT=5396 API_PORT=8996`, normal PATH Bun, one active suite, isolated browser servers, and distinct output/report directories inside this worktree. No `rig.yaml` exists, so package `test:e2e` invokes the existing project runner. Existing WebKit emulation exclusions remain unchanged.

- `bun install --frozen-lockfile`: exit 0. `bun run prepare:generated`: exit 0.
- Initial setup attempt lacked generated/server-markdown.mjs and exited before testing. An initial `.artifacts` output attempt produced blank login screenshots, 43 Vite reconnect pairs and 32 ERR_INSUFFICIENT_RESOURCES entries; it is invalid acceptance evidence. Moving active artifacts to existing gitignored test-results/playwright-report paths eliminated that behavior. Preserved under `test-results/ub119/setup-failure/`.
- `red.log`: original swipe failed; unchanged long preview passed.
- `swipe.log`: native event experiment passed (1 Chromium).
- `neighbors.log`: intermediate Chromium 37 passed; WebKit 33 passed, 3 existing skips, 1 animation failure. Exit 1; not a green gate.
- `diagnostic-red.log`: 2 expected regression failures with old row-timeout diagnostics.
- `focused.log`: Chromium 4 passed; WebKit 2 passed, 1 existing skip, animation failed again. Exit 1.
- `animation.log`: 1 Chromium and 1 WebKit passed after test synchronization correction; exit 0.
- `repeat.log`: Chromium 12 passed; WebKit 9 passed and 3 existing skips; exit 0. Three repetitions of swipe/animation/login diagnostics; no retry configuration changed.
- `bun run typecheck:tsc`: exit 0; `test-results/ub119/typecheck.log`.
- Targeted `oxlint --deny-warnings` on four changed test files: exit 0; `test-results/ub119/lint.log`.
- Final five-spec neighboring gate: exit 0. Chromium 39 passed (2.1m); WebKit 36 passed, 3 existing skips (3.2m). `test-results/ub119/final-neighbors.log`; source unchanged during the gate.
- Final TypeScript and targeted lint reruns after the Promise.all response/click change: exit 0; `typecheck-final.log` and `lint-final.log`.
- Vite emitted `ResizeObserver loop completed with undelivered notifications` during label tests in intermediate and final runs; those assertions passed. The warning is preserved in the logs, not repaired in this scoped change.

Copyable final neighboring command (from the worktree root):

```sh
timeout 600 env -u CI WEB_PORT=5396 API_PORT=8996 \
  PLAYWRIGHT_HTML_OUTPUT_DIR=playwright-report/ub119/final-neighbors \
  bun run test:e2e searchable-combobox.spec.ts task-preview.spec.ts \
  task-url-aliases.spec.ts team-management.spec.ts session-fixture.spec.ts \
  --output=test-results/ub119/final-neighbors \
  > test-results/ub119/final-neighbors.log 2>&1
```

The runner appends `/chromium` and `/webkit` to both artifact and HTML-report roots. Reusing an output path cleans that run's artifacts; use a fresh suffix when retaining this evidence.

## Screenshots inspected

- Red swipe: `test-results/ub119/red/chromium/searchable-combobox-touch--ec568-he-list-and-chooses-nothing-chromium/test-failed-1.png`.
- Green swipe: `test-results/ub119/focused/chromium/searchable-combobox-touch--ec568-he-list-and-chooses-nothing-chromium/swiped-estimate-list.png` (lower values 13 and 21 visible; selected 2 unchanged).
- Long preview: `test-results/ub119/red/chromium/task-preview-phone-long-de-b824e-eeps-at-least-half-the-card-chromium/phone-long-preview.png` (real phone overlay and long paragraph content).
- Controlled 429: `test-results/ub119/focused/webkit/session-fixture-login-reports-HTTP-429-and-its-server-error-webkit/rejected-login.png` (visible rejection).
- WebKit animation failure: `test-results/ub119/neighbors/webkit/task-preview-desktop-closi-2b8cc-nues-from-the-current-frame-webkit/test-failed-1.png` (preview already closed).

- Final WebKit long preview: `test-results/ub119/final-neighbors/webkit/task-preview-phone-long-de-b824e-eeps-at-least-half-the-card-webkit/phone-long-preview.png` (inspected after the final test passed).

## Handoff

Files: `tests/e2e/searchable-combobox.spec.ts`, `tests/e2e/session-fixture.ts`, new `tests/e2e/session-fixture.spec.ts`, `tests/e2e/task-preview.spec.ts`, this report. Coordinator performed a narrow read-only diff review and reported no blocker. No automated whole-branch review ran. Coordinator owns the CI/full-release gate. No browser suite remains active from this agent. No whole-branch review was started. Hosted original preview attribution remains pending exact hosted trace/response or a full-suite reproduction; a locally passing narrow suite does not resolve it. Canonical `/Users/...` continuity pointer in the tracked docs is stale for this Linux worktree; this report and the exact local evidence paths describe this execution.
