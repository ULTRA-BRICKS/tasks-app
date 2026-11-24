# UB-113: isolate Markdown parsers per editor

## Result and boundary

The shared RichDescription now creates one Marked instance per actual Tiptap editor, before Markdown tokenizer registration. Re-rendering the same editor retains its parser. Closing the editor no longer leaves its manager and component state retained by a process-wide tokenizer registry. Two simultaneously configured editors no longer affect one another's task-list parsing.

This is a common application correction, not an advantage attributable to state-lib: the original React and state-lib implementations had the same leak. Neither backend loses a Markdown feature. Dependency versions remain Tiptap 3.30.3 / marked 17.0.6; marked is declared directly because the application now imports it. A narrow, structurally checked adapter documents the pinned upstream option-type mismatch.

## Reproduced and verified

The actual shared React component's old behavior registered 300 global tokenizers after 100 editor mounts; the corrected component registers none. Two editors with and without TaskList have independent token/schema behavior. The production heap snapshots had 115/117 retained destroyed editors in the two original backends and zero Editor/MarkdownManager instances after 100 and 200 cycles in the corrected builds.

Normal `bun run check` passed with 259 tests and no failures, plus type-aware checks, lint, build, component browser regressions and independent review. Immutable original/fixed production builds each pass the same six UI scenarios / 13 assertions. Each also passes three additional rich-document scenarios / five assertions, with five real HTTP 200 PATCH roundtrips checked against submitted content, subsequent GET and page reload: rich GFM/tasks, lossless unsupported-source fallback, and an exact 53,888-to-53,901-character description edit.

Browser fixtures use only disposable synthetic SQLite in-memory data on localhost. Their source/component category is distinct from genuine production-built routes. No public workspace or production service was accessed or modified.

## Costs and limits

Raw emitted JS grows 290 bytes. The common fix is not presented as a bundle reduction or library speedup. The unchanged standard 100-cycle harness measured retained-heap increases below 1 MiB, while independent mouse-only first-100 runs exceeded that threshold (1,239,668 / 1,061,004 bytes). Those remain budget failures. A separately labelled 100-to-200-cycle control grew 209,336 / 244,048 bytes with zero retained editors, supporting bounded engine warmup rather than the previous accumulating editor leak. This is not a universal whole-app memory-budget pass.

Input-to-next-frame measurements are not INP; synthetic composition checks are not an OS IME study. The actual upstream fix PR #8317 remained open and unmerged when checked. No claim is made that upgrading would already resolve the problem.

## Reproduction and provenance

Product integration files: `src/shared/ui/document/rich-description.tsx`, `editor-marked.ts`, package manifest and matching lock metadata. Regression files: `tests/unit/editor-marked.test.ts`, `tests/browser/markdown-lifetime.tsx`.

The exact local evidence ledger is `/home/ultra/work/UB-113-real-apps-20261016/editor-lifetime/RESULT.md`; immutable builds, command exits, source hashes, sanitized heap analyses and actual-browser screenshots sit beside it. Raw heap snapshots and browser-authentication data must not be published. The issue's evidence attachment should contain only the reviewed report and selected screenshots.

Primary upstream contracts: https://tiptap.dev/docs/editor/markdown/api/extension#marked and https://marked.js.org/using_advanced#instance. Reproduced upstream issue: https://github.com/ueberdosis/tiptap/issues/8316.

This patch does not complete UB-113's common draft/persistence adoption, record/replay or bundle objectives. It must be included identically in the before/after controls used to measure those changes. No main merge, deployment or registry publication is authorized by this experiment.
