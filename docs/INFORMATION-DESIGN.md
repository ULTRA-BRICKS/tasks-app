# Information design review

Every user-visible change needs an information-design review, including server changes that
alter data, permissions, grouping, notifications, progress or error states shown by a client.
The review inspects actual rendered states and their source data. A passing screenshot
capture or a generic code-quality review does not establish that the interface is understandable.

## The reader must understand the result

Show the action, the affected object and the meaningful result. Use recognizable codes and names.
Keep the information that helps the reader choose or verify an action visible before disclosure.
A collapsed heading must summarize its contents; opening it reveals detail rather than
finally explaining what the heading was about.

| Weak presentation                                       | Useful presentation                                       | Reason                                                            |
| ------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------- |
| Made 2 updates                                          | Linked 2 tasks                                            | Names what happened and what the count measures.                  |
| Linked a task                                           | Linked task TS-42: Make everything good                   | Identifies the object; its title is a working task link.          |
| Made 3 updates                                          | Changed Status, Assignee and Description                  | Names all affected fields before the group opens.                 |
| Changed Status                                          | Changed Status Todo → Done                                | Shows the previous and resulting state.                           |
| Removed a task link                                     | Unlinked task TS-42: Make everything good                 | Names the removed relationship's other endpoint.                  |
| Linked task TS-42 (for a dependency)                    | Marked this task as blocking TS-42: Make everything good  | Preserves dependency direction.                                   |
| Attached a file                                         | Attached file mobile-layout.png                           | Identifies the file; link only when it is still available.        |
| Updated successfully (after a failed save)              | Could not save the description. Your draft is kept. Retry | Reports the actual result and recovery.                           |
| 3 tasks archived (three historical actions on one task) | Archived this task 3 times                                | Counts operations without inventing different objects.            |
| Raw UUID or an unrelated task that reused an old code   | TS-42 (Task unavailable)                                  | Admits missing historical identity without misleading navigation. |

## Required checks

- Group only consecutive compatible operations on the same task by the same actor, within the
  stated time window. Comments, changes of actor, dependency direction and unrelated actions
  must not silently merge. Preserve every original event in chronological order.
- Counts, singular/plural forms and action verbs describe the committed result. A duplicate
  request, a no-op or a failed mutation must not add a completed action. Count distinct objects
  only when their identity is verified; ambiguous codes and duplicate display names count operations.
- Equal timestamps do not establish a final field value. Preserve the original changes and use
  an outcome-neutral heading when their causal order cannot be established.
- Preserve task identity independently of its current code or title. New events store stable
  IDs and readable snapshots. Resolve older codes through verified history; never assume a
  reused code still identifies the historical task. Respect workspace visibility.
- Unknown, deleted and unavailable objects need truthful plain text. Do not offer a dead link.
  Imported history that lacks a description or relation operation must not invent one.
- Use native links and buttons. Disclosures expose their purpose and expanded state, work with
  Enter and Space, and do not contain another interactive control. Link activation opens its
  named target, not the disclosure.
- At 320 px and 390 px, codes, titles, values and dates remain readable without overlap or
  horizontal page overflow. Wrap meaningful text; do not rely on hover for its full meaning.
  Preserve keyboard focus and adequate text contrast.
- Review loading, empty, success, failure, partial-success, read-only and unavailable states
  when the change affects them. Ask what the reader knows, can verify and can do next.

Record concrete findings as observed state → user consequence → expected behavior, with a
regression scenario. Use meaningful before/after evidence from the exact application commits.
The mandatory information-design role in review-cli is tracked in
[review-cli #914](https://git.hyperide.ai/ultrabricks/review-cli/issues/914).
