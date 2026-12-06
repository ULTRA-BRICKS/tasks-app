# Page-first interaction contract

Observed: 2026-09-10. Status: design requirements, **not a completed UI rewrite**. Source inspected: tickets-app main `58f2425cae7b635548d781719d14d140e0f35e11`.

## User requirement

> «Никаких форм не должно быть: ты просто сразу попадаешь на страницу тикета, но поля пустые, имеют плейсхолдеры и редактируются инлайн. Везде должен быть такой подход».

Spelling and punctuation normalized; intended scope retained. This requirement supersedes the older creation dialog and global Save/Preview/Markdown patterns. It is a product decision.

## Current implementation gaps

| Current code                       | Problem                                                                                   | Required replacement                                                           |
| ---------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `src/app/main.tsx`                 | `createOpen` opens a modal; no explicit draft-page route.                                 | A dedicated new-object route in the normal workspace shell.                    |
| `src/features/issue-create/ui.tsx` | Standalone `Modal` and `form`, visually boxed title/body, separate component from detail. | Empty instance of the shared entity editor.                                    |
| `src/widgets/issue-details/ui.tsx` | Permanent input presentation, Preview/Markdown switch, global Save bar.                   | Text-like resting state, click-in-place edit and field-level committed saves.  |
| Existing visual baselines          | Approve what was implemented, not the new contract.                                       | Inspect new captures against this contract before deliberate baseline changes. |

## Target contract

`/issues/new` and `/issues/:id` share a document surface: toolbar/breadcrumb, title, description, property rail (stacked on mobile), contextual related content. Title and body placeholders occupy the final text positions. No create form first and "real ticket" page second. Project/parent defaults travel as structured state or validated IDs; private content does not travel in URLs.

A new object is a draft until deliberately created. Opening and leaving an empty page must not publish a ticket. Keep a compact Create action in the page toolbar, not a form footer. Repeated activation/network uncertainty must not create duplicates; retries reuse the same idempotent payload. On success replace the route with the durable object ID without remounting or losing in-flight text.

Existing objects save committed field edits in place. Preserve drafts on errors and conflicts; do not silently overwrite. Cancel affects the active field, not unrelated edits. Property controls stay compact and keyboard-operable. The document body should support rich editing with Markdown round trips; replacing a textarea border alone is not implementation of this contract.

Apply this model to issues, epics, projects, cycles, milestones, labels and saved views. Authentication, secrets and destructive confirmation are separate interaction categories, not reasons to reintroduce entity creation forms.

## Required evidence before calling the rewrite complete

Browser tests must cover new and existing entities, draft navigation/recovery, errors/conflicts, repeat clicks, permissions, IME, focus restoration, narrow screens and related-object defaults. Include at least one project and cycle workflow before claiming "everywhere". Compare screenshots of the same state and viewport; old green baselines cannot establish conformance. Keep any unmet requirement visible in the PR and verification report.

## Skills evaluated

[Anthropic frontend-design](https://github.com/anthropics/skills/tree/main/skills/frontend-design), blob `a5333457c414d20d625f307df945842c0952ecc3`, and [Vercel web-design-guidelines](https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines), blob `ceae92ab319216a68274168fba9b63b998b65997`, were read on the observation date. The former is useful for intentional visual design; the latter for interaction/accessibility review. Neither contains our specific page-first product requirement. Use the original repository-specific [reference-led-product-ui skill](../skills/reference-led-product-ui/SKILL.md) to bind references and acceptance criteria to this app. Upstream skill files have not been vendored or silently installed.
