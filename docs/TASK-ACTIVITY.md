# Task activity shows what changed

## Current activity contract (UB-350, 4 December 2026)

This contract supersedes the historical heading rules below. A compact group names its actual
operation: `linked 2 tasks`, `attached 2 files`, or `changed Status, Assignee and Description`.
Repeated changes to one scalar field show the final value and number of changes; additions
and removals of labels retain those verbs and names. The disclosure keeps every original
event and its timestamp. A chevron and accessible expanded state show that details can open.

Native link/unlink rows expose a structured reference with the task code, title and verified
UUID route. New audit payloads keep stable target IDs and code/title snapshots; legacy code-only
events resolve only when historical ownership is provable. An unchanged current target must
predate the event, including its local creation or completed-import receipt. A later numbering
receipt can establish earlier ownership only for a task that had never been edited before that
migration (version one). Live reassignment, later imports, ambiguous timestamps, missing proof
and unreadable receipts retain a plain code without a misleading title or link. Deleted/unavailable objects are named without a dead link.
The audit rows are not rewritten and there is no schema migration. REST and GraphQL unlink use the same snapshot writer. New no-op field, lifecycle, label-set and comment requests do not add completed activity; validation and version behavior stay compatible. Positively unchanged historical requests (empty updates or recognized equal from/to values) stay visible as “saved without changing task details” and do not group with real edits. Malformed, unknown and lifecycle-only payloads do not establish a no-op.

Attachment events name the file and link only an existing ready attachment while its module is enabled. Comment events
name a plain-text excerpt and link the corresponding comment in the current task. Native
parent changes show the parent code/title and verified task link; imported parent titles
use their immutable source snapshot without inventing a current destination.

The API adds optional `operation` and `reference` fields to Activity and optional
`from_reference`/`to_reference` to value changes. Existing action, summary, data and timestamp
fields remain compatible. Reference lookups are batched and workspace-scoped. Native grouping
uses a stable operation key, including relationship meaning, so target titles do not split
otherwise compatible groups. It also compares task identity, actor and the ten-minute boundary.

See [Information design](INFORMATION-DESIGN.md) for mandatory review examples. Targeted coverage:
`activity-information-design.test.ts`, `activity-references.test.mjs`, `activity-write-results.test.mjs`, Task activity Storybook,
and `task-activity-references.spec.ts` (Chromium/WebKit, 1440/390/320 px, keyboard and navigation).

## Historical design and implementation decisions

User report, 29 September 2026 (UB-76 / 27b3f56d-de08-4912-a031-3dfdfbb36461): the task Activity lists only "Alex updated the issue" entries, so nobody can see which status, assignee, dates or description text changed. Activity is the task's audit trail; each update must name its fields with old → new values.

## What the stored history already contains (no migration)

- Native `updated` rows have stored `{ field: { from, to } }` for every editable field since the first tickets commit (d9771a6): `title`, `description` (full text before and after), `kind`, `status_id`, `priority`, `assignee_id`, `project_id`, `cycle_id`, `milestone_id`, `parent_id`, `estimate`, `start_date`, `due_date`, `position`, the `archived`/`deleted` flags, and `label_ids` as `{ from: [...], to: [...] }`. Linear team moves add `team_id` and `key`. The old presentation discarded all of it and printed a fixed verb, so **every existing native update is derivable** from the current `activity.data` column.
- Imported Linear history (`linear_imported_change`) stores Linear's from/to IDs for fields and labels. Linear records a description edit only as `updatedDescription: true`; its text is not in the history API, so **imported description diffs are not derivable**. They show "Description edited (Linear history does not include the text)", never a fake diff.
- Capture going forward needs no change: the writer already stores full before/after values. No production migration, re-import or audit rewrite is involved; the `activity` rows stay byte-identical.

## API contract

`GET /api/v1/issues/:id` activity rows keep `id`, `action`, `data` (immutable audit payload), `actor_name`, `created_at`, and gain:

- `summary`: the event verb without the actor: `updated the task`, `created the task`, `added a comment`, `archived the task`, `moved the task to trash`, `created the task in Linear`, …
- `changes`: ordered structured field changes:
  - `{ kind: 'value', field, label, from, to }` for status, assignee, priority, title, type, team, ID, project, milestone, cycle, parent task, estimate, start date and due date. `from`/`to` are display text: referenced records resolve to their names in the same workspace, cleared values to a readable empty label (`Unassigned`, `No due date`, …), missing records to `Unavailable …`, never a raw UUID. Assignee changes also carry `from_id`/`to_id`: the stored person ID (native) or the canonical person the Linear user maps to (imported), `null` when cleared or unmapped, so the client can show that person's avatar and card.
  - `{ kind: 'labels', field: 'labels', label: 'Labels', added, removed }` with every label name (arrays carry names only, never a count placeholder); an unchanged label set yields nothing. Name lookups are batched per table, not capped, so a resolvable record never reads as unavailable.
  - `{ kind: 'text', field: 'description', label: 'Description', from, to }`: full Markdown before/after for native edits; both `null` when the source did not record text (imported Linear).
- `details`: extra non-field notes (`reordered the task`, `updated task links: SRC-8`, `updated attachment: …`, a second imported verb such as `moved the task to trash`).

People (assignee values and imported Linear users) use the canonical person projection shared with the rest of the detail response; unknown or former members fall back to their stored account/source name, then `Unavailable person`. Imported references still resolve against the matching immutable import records (see IMPORTED-HISTORY.md). Unknown payload keys and action codes are never shown.

## Presentation

UB-100 (user report, 30 September 2026: «изменения стали 2 строчными … надо однострочно как раньше / диффы некрасиво показываются») replaced the UB-76 heading-plus-grid layout, where even one status change took two rows (`Alex updated the task` / `Status  Todo → Backlog`).

- **One change is one line**: `<Actor> changed <Field> <old> → <new>` with the entry time at the end of that line, e.g. `Alex Morgan changed Status Todo → Backlog` … `Sep 30`. The old value is muted, the new value is medium-weight text; assignee values with a person ID (`from_id`/`to_id`) show that person's avatar and open their card when the directory knows them, and an initials avatar with the stored name when it does not; values without an ID (`Unassigned`, other fields) are plain text. The line wraps only when the viewport cannot fit it; values break inside rather than widening the page.
- Other changes read the same way: labels inline as chips (`added label Bug`, `added labels Bug Frontend and removed Backend`), a description edit as `edited the description` with a `View changes` disclosure on the same line, an imported description edit as `edited the description (Linear history does not include the text)`. Events without field changes read `<Actor> <summary>` (`created the task`, `added a comment`) or their detail (`reordered the task`).
- **Repeated operations start as one count line** (UB-333, direct request from Ultra on 2 December 2026): `Alex Morgan made N updates`. Its keyboard-accessible disclosure opens every original event with its own time, changes, notes and description diff. A single event retains the existing one-line presentation. No event is discarded or reduced to a net change.
- Description diff: the `View changes` / `Hide changes` disclosure is a button on the description line (`aria-expanded`, `aria-controls`), and the diff opens directly below that line inside the entry, so the line itself stays one line; the diff is computed only when opened. (UB-76 used `<details>`/`<summary>`, but a disclosure cannot sit inline in a sentence and put its panel below the line without nesting the line's person button inside `<summary>`.) A header names the field and counts changed lines (`−1 +1`, announced as "1 line removed, 1 line added"). Rows are line-based on a monospace 12 px / 20 px grid with a −/+ sign gutter; replaced lines highlight only the changed words. Colours come from the DTCG `success`/`danger` semantic tokens (tinted row, stronger word highlight) in both themes, and colour is never the only cue: gutter signs, visually hidden "Removed:"/"Added:" prefixes, `<del>` strike-through and `<ins>` underline. Unchanged runs keep two lines of context and collapse the rest into a `Show N unchanged lines` button that expands them in place. The diff box scrolls vertically inside itself (max 320 px) and wraps long lines, so neither the page nor the panel scrolls sideways. When the two versions total more than 4,000 lines (a pasted document would otherwise render one row per line) or the changed region needs more than a million line comparisons, the complete before and after texts are shown instead of a diff.
- Grouping applies to every operation, including files, links, archive and restore. Only adjacent events with the same native/source actor identity and operation, each within 10 minutes of the previous event, share an entry. Native updates may change different fields. Known imported attachment and task-link operations ignore their changing item names; unknown summaries keep exact matching. Comments, changed authors or operations, invalid timestamps, backwards time and longer gaps separate entries. Imported comments are identified by the existing immutable sourceCommented flag, so a change in displayed tracker wording cannot merge them. Native archive/unarchive summaries distinguish them from ordinary `updated` rows. Grouping changes presentation only: the API and stored audit records remain unchanged, every event stays inspectable in chronological order, and the panel shows the latest eight entries.
- Wording says Task, never Issue.
- Permissions: activity is part of the task detail, which already requires workspace `read`; every name lookup is scoped to the viewer's workspace, so no value from another workspace can appear. There are no per-field visibility rules for workspace readers.
- Phone (390×844, 320 px): the same one-line sentences wrap within the entry column (time stays at the end of the first line); the diff spans the entry column and scrolls inside its own box; the page never overflows horizontally.

## Decisions and rejected alternatives

- Structured `changes` computed on the server, not by the browser parsing `data`: one presentation for native and imported history. The client consumes those named field changes; grouping also reads the existing immutable comment discriminator.
- Diff in the browser from the provided before/after text, not a server-side diff: the texts are already in the response; no second endpoint or dependency. Rejected: lazy per-event diff endpoint (more routes for data already sent); third-party diff package (a small bounded LCS covers Markdown descriptions).
- Grouping on the client over the returned events: the API keeps one row per audit record.
- Rejected: collapsing repeated edits of one field inside a group into net old → new (hides intermediate values, violating "every change inspectable").
- UB-333 supersedes UB-100 only for multiple homogeneous events: the new user request explicitly asks for one count line with expandable original details. Single changes still use the UB-100 one-line layout. A comma-separated group summary and a label/value grid remain unsuitable. Assignee IDs come from the server because two people can share a name.

## Acceptance → tests

| Criterion                                                                                                                                                                                                                                               | Test                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Native events map to old → new for every field type (assignee with person IDs), labels added/removed, description before/after, legacy rows, unknown keys hidden                                                                                        | `tests/unit/activity-changes.test.mjs` (HTTP: real updates then `GET /api/v1/issues/:id`) |
| Imported Linear history presents the same `changes` shape; description marked as not recorded                                                                                                                                                           | `tests/unit/activity-presentation.test.mjs`                                               |
| Grouping window/actor/verb rules, one-line composition of entries (single change, grouped, labels, description, details) and the line/word diff with expandable context                                                                                 | `tests/unit/activity-view.test.ts`                                                        |
| One change renders as one line box (actor, field, values and time share a line), grouped operations begin with one expandable count line, labels/description/imported wording, diff expand of hidden context, axe in dark and light                     | `src/widgets/issue-details/activity-feed.stories.tsx` (`bun run test:ui`)                 |
| Assignee values (native and imported) show the canonical person name across Linear/Slack aliases                                                                                                                                                        | `tests/unit/identity-bindings.test.mjs`                                                   |
| Browser: change status + assignee + description, then expand the count line to inspect each change (entry height ≈ one line for a single change at 1440) and expand the diff and hidden context with the keyboard; phone 390/320 wraps without overflow | `tests/e2e/task-activity.spec.ts` (Chromium + WebKit)                                     |
| Imported history on desktop/mobile: separate operations remain separate and grouped details stay inspectable                                                                                                                                            | `tests/e2e/imported-history.spec.ts`                                                      |

Out of scope: activity pagination beyond the existing 200-event query, comment edit diffs, and description history for imported Linear rows (the source has no text).
