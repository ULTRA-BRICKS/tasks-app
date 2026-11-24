# UB119 visual gate handoff

## Outcome

Four stale Linux x64 baselines replaced and the missing touch baseline added. The unchanged six-test visual suite passed twice with snapshot updates disabled: **6/6 in 21.1 s**, then **6/6 in 16.7 s**, both exit 0. No code changes, staging, commits, pushes, tracker edits, reviewers, production access, or credential access.

Release HEAD remains `8f9c27ce5df7c4d3eae3d6b65b1b84920244a27f` (PR65). Control: `646f09718cb47b055cc14688e761fe9a957aa236`, extracted with `git archive` to `/tmp/ub119-main-control`; no checkout/reset or shared work was changed. Frozen installs and standard `prepare:generated` completed for both trees. Frontend, tokens, lockfile, package manifest, visual test, Playwright config and test server are identical between these commits (`git diff 646f097 HEAD --` those paths is empty).

## Exact diagnosis

This is accumulated Linux baseline staleness, not a release UI regression. In the CI image, local mismatch counts reproduce hosted CI147/job12742 exactly:

| Image | Mismatched pixels before | Cause |
| --- | ---: | --- |
| issues-dark | 22079 | Old issue wording, missing navigation counts/Initiatives/Documents, old selection grid spacing and hovered row state, updated toolbar actions. Current 42px fine-pointer rows retain separators. |
| board-dark | 4644 | Shared shell, counts, task wording and toolbar changes. Board contents, order and card geometry match main. |
| issue-detail | 6359 | Shared shell, task wording, entity menu, label picker, cycle help, inline date controls/ISO date display, and expanded activity wording. Document content/layout remains shared with main. |
| issues-mobile | 12344 | Old 60px width-driven rows replaced by 42px fine-pointer rows with visible dividers, compact header, task wording and compact glass dock. |
| issues-touch | missing | Existing coarse-pointer test has no Linux baseline. Inspected capture has 56px rows, readable 14px titles, separators and touch selection targets. |
| create-issue | passes | Existing tolerance accepts the current page. Baseline preserved byte-for-byte. |

History establishes these changes are already on main: `7a5e6d3` input-aware density (updated **darwin-arm64 only**, including new touch baseline); `63bf3ea` canonical task wording; `5c50e66` knowledge workflows; `944fff5` navigation counts/mobile shell; `3e22262` entity menus; `f7ada54` cycle guide; `ca9884f` searchable property/label controls; `e6cb26e` inline calendar (detail baseline updated **darwin-arm64 only**); `d89a3a9` and `ff4875c` activity wording; `a8c772f` compact glass dock. DESIGN.md, the reference-led UI skill/context, docs/INPUT-DENSITY.md and associated history support these existing behaviors. This is evidence of merged intended behavior, not a new assertion of production deployment or Linear fidelity.

The native host initially failed all six: it resolves system-ui to Noto Sans, whereas the CI image resolves it to WenQuanYi Zen Hei. That changes text weights, wrapping and rasterization. Those host screenshots were rejected as baseline sources. Using the exact CI image reproduced the hosted four pixel counts and passing create page, resolving this confounder without changing CSS/fonts or tolerances.

## Main control and inspection

All old expected images, actual images, and four Playwright diffs were opened and visually inspected; control list/detail/mobile/board and touch were also inspected. List/detail/mobile actual PNGs are byte-identical between release and main in the CI image. Touch baseline is pixel-identical to the main failure capture. Board differs in only **9 pixels**, each by at most **1 RGB level**, within bounding box `(1353,65,1411,93)` at the view-toggle border; there is no content or layout drift. This negligible raster variation is not the 4644-pixel stale-baseline failure. No nondeterministic mismatch requiring a fixture/UI change was established by the controlled runs.

Machine-readable comparison: [/tmp/ub119-visual-evidence/control-comparison.json](/tmp/ub119-visual-evidence/control-comparison.json). Board raw difference: [PNG](/tmp/ub119-visual-evidence/board-control-diff.png); 32× amplification: [PNG](/tmp/ub119-visual-evidence/board-control-diff-amplified.png).

## Image evidence

Absolute paths below are coordinator-accessible local files. Before images are preserved independently of the changed working-tree baselines. After images were copied from the inspected CI-image actuals, except touch, captured using only `--grep 'touch phone' --update-snapshots=missing`. That capture correctly exited 1 while reporting the previously missing baseline; it is not counted as a passing verification.

### issues-dark

- Before: [/tmp/ub119-visual-evidence/before/issues-dark-visual.png](/tmp/ub119-visual-evidence/before/issues-dark-visual.png)
- Actual: [/tmp/ub119-visual-evidence/container-release/visual-issue-list-—-dark-desktop-visual/issues-dark-actual.png](/tmp/ub119-visual-evidence/container-release/visual-issue-list-—-dark-desktop-visual/issues-dark-actual.png)
- Diff: [/tmp/ub119-visual-evidence/container-release/visual-issue-list-—-dark-desktop-visual/issues-dark-diff.png](/tmp/ub119-visual-evidence/container-release/visual-issue-list-—-dark-desktop-visual/issues-dark-diff.png)
- Main control: [/tmp/ub119-visual-evidence/container-control/visual-issue-list-—-dark-desktop-visual/issues-dark-actual.png](/tmp/ub119-visual-evidence/container-control/visual-issue-list-—-dark-desktop-visual/issues-dark-actual.png)
- After baseline: [/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issues-dark-visual.png](/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issues-dark-visual.png)

### board-dark

- Before: [/tmp/ub119-visual-evidence/before/board-dark-visual.png](/tmp/ub119-visual-evidence/before/board-dark-visual.png)
- Actual: [/tmp/ub119-visual-evidence/container-release/visual-issue-board-—-dark-desktop-visual/board-dark-actual.png](/tmp/ub119-visual-evidence/container-release/visual-issue-board-—-dark-desktop-visual/board-dark-actual.png)
- Diff: [/tmp/ub119-visual-evidence/container-release/visual-issue-board-—-dark-desktop-visual/board-dark-diff.png](/tmp/ub119-visual-evidence/container-release/visual-issue-board-—-dark-desktop-visual/board-dark-diff.png)
- Main control: [/tmp/ub119-visual-evidence/container-control/visual-issue-board-—-dark-desktop-visual/board-dark-actual.png](/tmp/ub119-visual-evidence/container-control/visual-issue-board-—-dark-desktop-visual/board-dark-actual.png)
- After baseline: [/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/board-dark-visual.png](/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/board-dark-visual.png)

### issue-detail

- Before: [/tmp/ub119-visual-evidence/before/issue-detail-visual.png](/tmp/ub119-visual-evidence/before/issue-detail-visual.png)
- Actual: [/tmp/ub119-visual-evidence/container-release/visual-issue-detail-—-long-description-and-property-rail-visual/issue-detail-actual.png](/tmp/ub119-visual-evidence/container-release/visual-issue-detail-—-long-description-and-property-rail-visual/issue-detail-actual.png)
- Diff: [/tmp/ub119-visual-evidence/container-release/visual-issue-detail-—-long-description-and-property-rail-visual/issue-detail-diff.png](/tmp/ub119-visual-evidence/container-release/visual-issue-detail-—-long-description-and-property-rail-visual/issue-detail-diff.png)
- Main control: [/tmp/ub119-visual-evidence/container-control/visual-issue-detail-—-long-description-and-property-rail-visual/issue-detail-actual.png](/tmp/ub119-visual-evidence/container-control/visual-issue-detail-—-long-description-and-property-rail-visual/issue-detail-actual.png)
- After baseline: [/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issue-detail-visual.png](/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issue-detail-visual.png)

### issues-mobile

- Before: [/tmp/ub119-visual-evidence/before/issues-mobile-visual.png](/tmp/ub119-visual-evidence/before/issues-mobile-visual.png)
- Actual: [/tmp/ub119-visual-evidence/container-release/visual-issue-list-—-narrow-viewport-visual/issues-mobile-actual.png](/tmp/ub119-visual-evidence/container-release/visual-issue-list-—-narrow-viewport-visual/issues-mobile-actual.png)
- Diff: [/tmp/ub119-visual-evidence/container-release/visual-issue-list-—-narrow-viewport-visual/issues-mobile-diff.png](/tmp/ub119-visual-evidence/container-release/visual-issue-list-—-narrow-viewport-visual/issues-mobile-diff.png)
- Main control: [/tmp/ub119-visual-evidence/container-control/visual-issue-list-—-narrow-viewport-visual/issues-mobile-actual.png](/tmp/ub119-visual-evidence/container-control/visual-issue-list-—-narrow-viewport-visual/issues-mobile-actual.png)
- After baseline: [/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issues-mobile-visual.png](/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issues-mobile-visual.png)

### issues-touch

No previous Linux baseline exists; no before/diff is possible.

- Actual: [/tmp/ub119-visual-evidence/touch-capture/visual-issue-list-—-touch--09c9f-eadable-text-and-separators-visual/issues-touch-actual.png](/tmp/ub119-visual-evidence/touch-capture/visual-issue-list-—-touch--09c9f-eadable-text-and-separators-visual/issues-touch-actual.png)
- Main control: [/tmp/ub119-visual-evidence/container-control/visual-issue-list-—-touch--09c9f-eadable-text-and-separators-visual/test-failed-1.png](/tmp/ub119-visual-evidence/container-control/visual-issue-list-—-touch--09c9f-eadable-text-and-separators-visual/test-failed-1.png)
- After baseline: [/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issues-touch-visual.png](/home/ultra/work/tasks-app-UB119-visual-20261016/tests/e2e/__screenshots__/linux-x64/visual.spec.ts/issues-touch-visual.png)

## Reproduction and verification

Every browser run held the host `/tmp/bun-test.lock` using `flock -o`; no lock bypass variable was set. Only one suite ran at a time. Native runs used normal PATH Bun, `env -u CI`, WEB_PORT=5398, API_PORT=8998, APP_URL=http://localhost:5398. No configured rig.yaml/dev target exists here. Initial server startup failed before tests because generated/server-markdown.mjs was absent; standard generation resolved that prerequisite.

Controlled runs use `mcr.microsoft.com/playwright:v1.63.0-noble`, digest `sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27`. Docker has `--network none`, the same isolated ports, no CI environment variable, and mounts the normal guarded Bun wrapper plus its Bun 1.4.2 binary read-only. The existing lockfile supplies all dependencies. No global font/browser installation or gate edits.

Representative verification command (second run substitutes verify-2):

```sh
timeout 180 flock -o /tmp/bun-test.lock docker run --rm --network none   -v /home/ultra/work/tasks-app-UB119-visual-20261016:/workspace   -v /tmp/ub119-visual-evidence:/evidence   -v /home/ultra/.local/bin/bun:/usr/local/bin/bun:ro   -v /home/ultra/.bun/bin/bun:/home/ultra/.bun/bin/bun:ro   -w /workspace -e WEB_PORT=5398 -e API_PORT=8998   -e APP_URL=http://localhost:5398   -e PLAYWRIGHT_HTML_OUTPUT_DIR=/evidence/verify-1-html   mcr.microsoft.com/playwright:v1.63.0-noble   bun run test:visual --update-snapshots=none --output=/evidence/verify-1
```

| Run | Exit/result | Log |
| --- | --- | --- |
| Native release | 1; six failures including font-confounded create | [release-before.log](/tmp/ub119-visual-evidence/release-before.log) |
| Native main | 1; same failures | [control.log](/tmp/ub119-visual-evidence/control.log) |
| CI-image release before | 1; four mismatch + missing touch, create passes | [container-release.log](/tmp/ub119-visual-evidence/container-release.log) |
| CI-image main control | 1; same failure set | [container-control.log](/tmp/ub119-visual-evidence/container-control.log) |
| Missing touch capture | 1; baseline written | [touch-capture.log](/tmp/ub119-visual-evidence/touch-capture.log) |
| Verification 1, updates disabled | 0; 6 passed, 21.1 s | [verify-1.log](/tmp/ub119-visual-evidence/verify-1.log) |
| Verification 2, updates disabled | 0; 6 passed, 16.7 s | [verify-2.log](/tmp/ub119-visual-evidence/verify-2.log) |

## Keyboard flake: unchanged

Hosted Chromium failed inline.spec.ts:67: expected /projects after G→P, still /tasks (log lines 3234–3255). WebKit failed inline.spec.ts:47: first row inactive after J (lines 3513–3537). Both passed retry. The test proceeds from URL/login readiness to keyboard events; WorkspaceKeyboard installs listeners in effects and resets its chord on navigation. Readiness timing is plausible, but the log does not prove a single trivial fix, and the two engines failed different actions. No extra keyboard run or speculative test/production edit was made. This remains an explicit coordinator follow-up outside this visual blocker.

## Files and limits

Changed files: the four Linux PNGs above, new issues-touch-visual.png, and this report only. create-issue and every non-Linux baseline are untouched. No assertions, timeouts, retries, test code, production source, CI gates or threshold changed; maxDiffPixelRatio remains 0.003. No code changes means typecheck/formatting for code changes is not applicable; hosted runtime/type gates were not rerun. No full E2E suite was launched.

The original baseline SHA256 values remain recoverable from HEAD and preserved before copies; final hashes are in [baseline-sha256.json](/tmp/ub119-visual-evidence/baseline-sha256.json). Extra evidence lives under /tmp and should be archived by the coordinator before machine cleanup. Both verification processes and disposable containers exited. No running browser suite remains from this task. Staging is empty, HEAD unchanged. No claim is made that hosted CI has rerun or that anything was merged/deployed.

Completion check: all requested visual reproduction, main control, image inspection, justified refresh, two no-update runs and report are complete. The only follow-up is the explicitly deferred keyboard readiness investigation; no tracker was edited per instruction. Stop at handoff.
