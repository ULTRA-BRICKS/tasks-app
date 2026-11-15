import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const script = resolve(
  root,
  'scripts/linear-origin-backfill/signed-origin-helper/entity-operator.mjs',
);
const org = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const workspace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const source = '11111111-1111-4111-8111-111111111111';
const original = {
  id: source,
  body: 'Old body',
  user: { id: 'actor' },
  issue: { id: source },
  createdAt: '2026-11-01T12:00:00Z',
  updatedAt: '2026-11-13T12:00:00Z',
};
function run(input) {
  const child = Bun.spawnSync([process.execPath, script], {
    stdin: new TextEncoder().encode(JSON.stringify(input)),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let output;
  try {
    output = JSON.parse(new TextDecoder().decode(child.stdout));
  } catch {
    output = { stderr: new TextDecoder().decode(child.stderr) };
  }
  return { output, status: child.exitCode };
}
function success(input) {
  const result = run(input);
  expect(result.status).toBe(0);
  return result.output;
}
function commentPlan(extra = {}) {
  return success({
    action: 'plan',
    kind: 'linear.comment',
    context: { organizationId: org, workspaceId: workspace },
    original,
    desired: { body: 'Canonical body' },
    ...extra,
  });
}
for (const kind of ['tasks.issue', 'tasks.comment'])
  test('refuses ordinary native mutation plans: ' + kind, () => {
    const field = kind === 'tasks.issue' ? 'description' : 'body';
    const result = run({
      action: 'plan',
      kind,
      context: { organizationId: org, workspaceId: workspace },
      original: { id: source, workspace_id: workspace, version: 7, [field]: 'Old body' },
      desired: { [field]: 'Canonical body' },
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toEqual({ error: 'Unsupported entity' });
  });
test('plans only the designated Linear comment field', () => {
  const plan = commentPlan();
  expect(plan.payload).toEqual({ body: 'Canonical body' });
  expect(plan.original).toEqual(original);
  expect(plan.id).toBe(source);
  expect(plan.mutation).toBe('commentUpdate');
});
test('rejects changing an unrelated field through the link migration', () => {
  const result = run({
    action: 'plan',
    kind: 'linear.comment',
    context: { organizationId: org, workspaceId: workspace },
    original,
    desired: { title: 'Overwrite' },
  });
  expect(result.status).not.toBe(0);
  expect(result.output.error).toBe('Origin maintenance permits only the designated text field');
});
test('rejects concurrent source timestamp or business metadata changes before mutation', () => {
  const plan = commentPlan();
  expect(
    run({ action: 'guard', plan, fresh: { ...original, updatedAt: '2026-11-13T13:00:00Z' } })
      .status,
  ).not.toBe(0);
  expect(
    run({ action: 'guard', plan, fresh: { ...original, user: { id: 'different' } } }).status,
  ).not.toBe(0);
});
test('verifies exact intended body while preserving source metadata', () => {
  const plan = commentPlan();
  const after = { ...original, body: 'Canonical body', updatedAt: '2026-11-13T13:00:00Z' };
  expect(success({ action: 'verify', plan, actual: after }).status).toBe('verified');
  expect(
    run({ action: 'verify', plan, actual: { ...after, user: { id: 'different' } } }).status,
  ).not.toBe(0);
});
test('reconciles an ambiguous response from actual state and never blindly retries', () => {
  const plan = commentPlan();
  expect(success({ action: 'reconcile', plan, actual: original }).status).toBe('not-applied');
  expect(
    success({ action: 'reconcile', plan, actual: { ...original, body: 'Canonical body' } }).status,
  ).toBe('verified-reconciled');
  expect(
    run({ action: 'reconcile', plan, actual: { ...original, body: 'Unexpected body' } }).status,
  ).not.toBe(0);
});
test('preserves comment authorship and timestamps apart from ordinary edit metadata', () => {
  const comment = {
    id: source,
    body: 'Old URL',
    user: { id: 'actor' },
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    issue: { id: source },
  };
  const plan = success({
    action: 'plan',
    kind: 'linear.comment',
    context: { organizationId: org, workspaceId: workspace },
    original: comment,
    desired: { body: 'New URL' },
  });
  expect(plan.payload).toEqual({ body: 'New URL' });
  expect(
    success({
      action: 'verify',
      plan,
      actual: { ...comment, body: 'New URL', updatedAt: '2026-11-13T00:00:00Z' },
    }).status,
  ).toBe('verified');
  expect(
    run({
      action: 'verify',
      plan,
      actual: { ...comment, body: 'New URL', user: { id: 'different' } },
    }).status,
  ).not.toBe(0);
});
test('updates a project external link in place with its existing resource ID', () => {
  const link = {
    id: source,
    url: 'https://tasks-ultrabricks.vercel.app/projects/old',
    label: 'Matching project',
    sortOrder: 1000,
    project: { id: source },
  };
  const plan = success({
    action: 'plan',
    kind: 'linear.projectLink',
    context: { organizationId: org, workspaceId: workspace },
    original: link,
    desired: { url: 'https://tasks.glide.vc/projects/current' },
  });
  expect(plan.id).toBe(source);
  expect(plan.payload).toEqual({ url: 'https://tasks.glide.vc/projects/current' });
  expect(plan.mutation).toBe('entityExternalLinkUpdate');
});
const attachment = {
  id: '192f7f92-7cce-4d8f-b13a-b01cef4ea867',
  title: 'Tasks UB-23',
  subtitle: 'Keep subtitle',
  groupBySource: false,
  source: null,
  metadata: { label: 'keep' },
  url: 'https://tasks-ultrabricks.vercel.app/issues/' + source,
  issue: { id: source },
  creator: { id: 'actor' },
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
};
const canonicalUrl = 'https://tasks.glide.vc/tasks/source/linear/' + org + '/' + source;
function attachmentPlan(extra = {}) {
  return success({
    action: 'plan',
    kind: 'linear.attachment',
    context: { organizationId: org, workspaceId: workspace },
    original: attachment,
    desired: { url: canonicalUrl },
    existing: [],
    ...extra,
  });
}
test('plans deterministic create-verify-delete for immutable attachment URLs without forged author or comments', () => {
  const first = attachmentPlan(),
    second = attachmentPlan();
  expect(first.replacementId).toBe(second.replacementId);
  expect(first.replacementId).not.toBe(attachment.id);
  expect(first.createInput).toEqual({
    id: first.replacementId,
    issueId: source,
    title: 'Tasks UB-23',
    subtitle: 'Keep subtitle',
    groupBySource: false,
    metadata: { label: 'keep' },
    url: canonicalUrl,
  });
  expect(first.createInput.createAsUser).toBeUndefined();
  expect(first.createInput.commentBody).toBeUndefined();
  expect(first.oldId).toBe(attachment.id);
});
test('never deletes an old attachment until replacement readback matches exact business fields', () => {
  const plan = attachmentPlan();
  expect(
    success({ action: 'reconcileAttachment', plan, old: attachment, replacement: null }).status,
  ).toBe('not-applied');
  const created = {
    ...attachment,
    id: plan.replacementId,
    url: canonicalUrl,
    creator: { id: 'current-provider' },
    createdAt: '2026-11-13T00:00:00Z',
  };
  expect(
    success({ action: 'reconcileAttachment', plan, old: attachment, replacement: created }).status,
  ).toBe('replacement-verified-ready-to-delete');
  expect(
    run({
      action: 'reconcileAttachment',
      plan,
      old: attachment,
      replacement: { ...created, metadata: {} },
    }).status,
  ).not.toBe(0);
  expect(
    success({ action: 'reconcileAttachment', plan, old: null, replacement: created }).status,
  ).toBe('verified-reconciled');
});
test('reuses an existing identical canonical attachment and refuses duplicate or conflicting resources', () => {
  const existing = { ...attachment, id: '44444444-4444-4444-8444-444444444444', url: canonicalUrl };
  const plan = attachmentPlan({ existing: [existing] });
  expect(plan.replacementId).toBe(existing.id);
  expect(plan.createInput).toBeNull();
  expect(
    run({
      action: 'plan',
      kind: 'linear.attachment',
      context: { organizationId: org, workspaceId: workspace },
      original: attachment,
      desired: { url: canonicalUrl },
      existing: [existing, { ...existing, id: source }],
    }).status,
  ).not.toBe(0);
});
test('checks original resource freshness before deleting after a replacement was created', () => {
  const plan = attachmentPlan();
  const created = { ...attachment, id: plan.replacementId, url: canonicalUrl };
  expect(
    run({
      action: 'reconcileAttachment',
      plan,
      old: { ...attachment, title: 'Newer owner label' },
      replacement: created,
    }).status,
  ).not.toBe(0);
});

test('replacement identity satisfies the public UUID v4 create contract', () => {
  expect(attachmentPlan().replacementId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});
test('resource guard requires a fresh canonical URL collection and refuses a new conflicting destination', () => {
  const plan = attachmentPlan();
  expect(success({ action: 'guard', plan, fresh: attachment, existing: [] }).status).toBe(
    'guarded',
  );
  expect(run({ action: 'guard', plan, fresh: attachment }).status).not.toBe(0);
  expect(
    run({
      action: 'guard',
      plan,
      fresh: attachment,
      existing: [
        {
          ...attachment,
          id: '44444444-4444-4444-8444-444444444444',
          url: canonicalUrl,
          title: 'Newer human label',
        },
      ],
    }).status,
  ).not.toBe(0);
});
test('integration source metadata is held when the public replacement API cannot preserve it', () => {
  expect(
    run({
      action: 'plan',
      kind: 'linear.attachment',
      context: { organizationId: org, workspaceId: workspace },
      original: { ...attachment, source: { type: 'custom', icon: 'protected' } },
      desired: { url: canonicalUrl },
      existing: [],
    }).status,
  ).not.toBe(0);
});
