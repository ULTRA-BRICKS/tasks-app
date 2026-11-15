# Agent session failures and safe continuation

Updated: 2026-09-29. Read this file and WORK-CHECKPOINT.md before every request, including «продолжай».

## Observed failures: do not collapse these into one diagnosis

1. Remote-tool safety denials: multiple calls were rejected before execution, including account provisioning and some ordinary compound commands. A rejected write is NOT evidence of a changed file or created account. Stop the rejected operation; do not disguise it, move secrets to dotenv, change transport, or ask another agent to bypass it. Independent permitted reads/work may continue.
2. Remote connector HTTP 429: the connector explicitly returned `Rate exceeded`. This is throttling, not a source-code failure. Respect Retry-After; otherwise back off 30/60/120 seconds, do useful independent work, and retry at most three times. Do not repeatedly poll or rediscover tools.
3. Connector transport errors: `Connection failed` / `mcp_network_error` occurred. Execution state can be unknown. Inspect the affected file, process or remote record before any retry; never repeat a non-idempotent write blindly.
4. Parallel verification collisions: Playwright reported occupied ports and ENOENT for active trace/network files. Two independently launched suites shared an output directory. The runner cleans that directory at start. Use one active suite per worktree and distinct output/report directories; workers=1 alone does not isolate separate invocations.
5. Shared-worktree races: edits and tests overlapped; duplicate helpers and duplicate regression tests appeared. Only one agent writes a given worktree. Review agents are read-only and must not start browser suites. Reuse the designated current worktree rather than creating overlapping release branches.
6. Excessive output: reading/minified-grep calls dumped hundreds of lines and bundled JavaScript. Keep tool replies under about 120 lines/8 KB, log verbose output to disk, and read summaries. Bound searches to relevant paths; never print private env/config values.
7. Missing checkpoints and overlong cycles: work continued for tens of minutes with repeated whole-release reviews, without a stable resumption point. Complete one bounded change, test it, record exact result/SHA/PID, then proceed. Re-review findings and changed code, not already settled unrelated scope.
8. Host overload changes browser results: on 29 September a load average above 100 on a 14-core host made popup focus and document creation slower than test timeouts. With `CI=true`, Playwright retries start fresh workers that sign in again, so a few slow failures exhausted the real login limit and cascaded into unrelated sign-in failures. Agent shells can export `CI=true` themselves (verified on 29 September); run local browser suites as `env -u CI bun run test:e2e …`. Stop that run, record it as unfinished, fix only genuine test races, rerun the affected specs, then rerun the whole suite. Never raise the login limit or disable retries to hide it. Since CI170 (15 November) the demo session survives worker restarts: `login` in tests/e2e/session-fixture.ts saves the cookies of its one real sign-in in a private directory that the run's global setup creates and removes (tests/e2e/session-state.ts), and a fresh worker validates them with `GET /api/v1/me` before falling back to one real sign-in. The `test:e2e` specs that need the signed-in demo user call that `login`; only specs that test signing in or out submit the form themselves (`signIn`). The separate `test:visual` run (tests/e2e/visual.spec.ts) still submits the form in each of its six tests, so with one retry each it can reach the 12-login limit; move it to `login` before adding visual tests.

## What is NOT proven

`Thinking failed` itself has no diagnostic trace exposed here. The observations above explain concrete tool/test failures and lost continuity, but do not prove one root cause inside ChatGPT. Long context/output and prolonged tool chains are plausible risk factors, not a verified diagnosis. Do not blame the user's browser, VPN, model or network without matching evidence.

## Per-request preflight

Read AGENTS.md, this file and WORK-CHECKPOINT.md; inspect the designated worktree and running task state. Preserve uncommitted work. Do not launch another suite while the checkpoint's process is running. Use the actual current tool result over a stale assistant summary. A previous failure may have left useful files or still-running commands.

## Execution and handoff rules

- One bounded command or related read group at a time. Use absolute cwd, a 1-second start for long work, a logfile, and record its PID. Poll only when the work can reasonably have completed; never create a second run merely because output is quiet.
- Separate command preparation, execution, pass/fail and publication. `echo` or a successful final command cannot establish that an earlier test passed. Chain required gates with `&&` or record each exit code explicitly.
- Do not refresh visual baselines merely to make a test green. Inspect matched screenshots and preserve provenance. A low pixel error on a dark canvas is not a 90% similarity score.
- Update WORK-CHECKPOINT.md after each meaningful completed gate and before a lengthy review/build. Include base/head, dirty paths, last test results, active PIDs/ports/output paths, blockers and the next concrete command.
- Commit small reviewed units with normal hooks. Then push, review/merge, deploy clean merged source, verify the canonical alias/asset version and real routes. Readiness alone does not establish authenticated CRUD or uploads.
- Give the user a progress update after a completed milestone or a newly found blocker. Do not leave a single opaque multi-hour chain.
- On interruption: reread actual state, resume at the next incomplete gate, preserve prior evidence, and never claim unexecuted checks.

## Evidence and primary references

Conversation evidence: connector 429/network/safety errors; `/tmp/tickets-completion-browser.log` and earlier Playwright ENOENT/occupied-port reports; `/tmp/tickets-retention-suite2.log` (14 retention scenarios passed before the next incomplete changes). Logs in /tmp are disposable; essential findings are recorded here.

Playwright outputDir is cleaned at run start: https://playwright.dev/docs/api/class-testproject#test-project-output-dir

HTTP 429 and Retry-After: https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/429

OpenAI general troubleshooting describes several possible causes, not a diagnosis of this incident: https://help.openai.com/en/articles/7996703-troubleshooting-chatgpt-error-messages

Browser storage limits: https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria . Never clear browser site data as routine troubleshooting while unsent drafts remain only there; export first.

## 26 September: verified handoff regression and correction

`WORK-CHECKPOINT.md` had reverted to a tracked 13 September draft record while live Git was on the 26 September calendar branch. The canonical resumption record now lives outside every Git worktree at `/Users/ultra/xp/.tasks-work-evidence/tasks-app-continuity/CURRENT.json` (human view: `CURRENT.md`). Always read and verify it before trusting this tracked checkpoint; branch/HEAD/hash mismatch invalidates old assumptions. Preserve archived evidence before replacing a checkpoint.

Keep incident diagnosis bounded too: one source/process/log readback, then a durable finding and an explicit user-visible result. Do not turn a complaint about repeated long interruptions into another unbounded cross-feature implementation/review session. Report long conversation size as a risk hypothesis, never as a proven internal ChatGPT failure. Details and original evidence paths: `docs/INTERRUPTION-RECOVERY.md`.
