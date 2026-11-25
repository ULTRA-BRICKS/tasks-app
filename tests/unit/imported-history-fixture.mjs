import { targetId } from '../../packages/server/modules/imported-history/source-ids.mjs';
/**
 * Seeds imported history directly in its stored shape: the import that wrote it is retired, so the
 * rows (import run, source records, source person, task, history events) are inserted as they exist
 * in an already-migrated database. The table and provider keys are the stored schema.
 */
export async function seedImportedHistory(f) {
  const workspace = f.init.workspace_id;
  const ids = Object.fromEntries(
    ['org', 'user', 'state', 'done', 'label', 'milestone', 'issue', 'import'].map((key) => [
      key,
      crypto.randomUUID(),
    ]),
  );
  const target = (collection, id) => targetId(workspace, ids.org, collection, id);
  const stamp = '2024-02-03T04:05:06.007Z';
  const events = [
    {
      id: crypto.randomUUID(),
      createdAt: '2024-03-01T00:00:00Z',
      actorId: ids.user,
      fromStateId: ids.state,
      toStateId: ids.done,
    },
    {
      id: crypto.randomUUID(),
      createdAt: '2024-03-02T00:00:00Z',
      actorId: null,
      updatedDescription: true,
    },
    {
      id: crypto.randomUUID(),
      createdAt: '2024-03-03T00:00:00Z',
      actorId: ids.user,
      fromPriority: 0,
      toPriority: 1,
      toAssigneeId: ids.user,
      fromAssigneeId: null,
      addedLabelIds: [ids.label],
      changes: { toProjectMilestoneId: ids.milestone },
    },
    {
      id: crypto.randomUUID(),
      createdAt: '2024-03-04T00:00:00Z',
      actorId: ids.user,
      relationChanges: [{ type: 'ar', identifier: 'SRC-8' }],
    },
  ];
  const records = {
    users: [{ id: ids.user, name: 'Source author', email: 'source-only@example.test' }],
    workflowStates: [
      { id: ids.state, name: 'Todo' },
      { id: ids.done, name: 'Done' },
    ],
    issueLabels: [{ id: ids.label, name: 'Imported fixture' }],
    projectMilestones: [{ id: ids.milestone, name: 'Original milestone' }],
    issues: [{ id: ids.issue, identifier: 'SRC-7', title: 'Parent' }],
  };
  const person = target('users', ids.user);
  const issue = target('issues', ids.issue);
  await f.db.transaction(async (tx) => {
    const status = await tx.one(
      'SELECT id FROM statuses WHERE workspace_id=? AND team_id=? LIMIT 1',
      [workspace, f.init.team_id],
    );
    await tx.exec(
      "INSERT INTO linear_imports(id,workspace_id,source_workspace_id,status,manifest,created_by,created_at,completed_at) VALUES(?,?,?,'completed','{}',?,?,?)",
      [ids.import, workspace, ids.org, f.init.user_id, stamp, stamp],
    );
    for (const [collection, rows] of Object.entries(records))
      for (const row of rows)
        await tx.exec(
          'INSERT INTO linear_import_records(workspace_id,import_id,collection,source_id,payload,payload_hash) VALUES(?,?,?,?,?,?)',
          [workspace, ids.import, collection, row.id, JSON.stringify(row), 'fixture'],
        );
    await tx.exec(
      'INSERT INTO statuses(id,workspace_id,team_id,name,category,color,position) VALUES(?,?,?,?,?,?,?)',
      [
        target('workflowStates', ids.state),
        workspace,
        f.init.team_id,
        'Imported fixture state',
        'unstarted',
        '#777777',
        900,
      ],
    );
    await tx.exec(
      'INSERT INTO source_people(id,workspace_id,provider,source_id,name,email) VALUES(?,?,?,?,?,?)',
      [person, workspace, 'linear', ids.user, 'Source author', 'source-only@example.test'],
    );
    await tx.exec(
      'INSERT INTO issues(id,workspace_id,team_id,number,key,title,status_id,creator_id,position,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      [
        issue,
        workspace,
        f.init.team_id,
        7000,
        'SRC-7',
        'Parent',
        status.id,
        f.init.user_id,
        1,
        stamp,
        stamp,
      ],
    );
    await tx.exec(
      'INSERT INTO external_links(id,workspace_id,issue_id,provider,external_id,url,title) VALUES(?,?,?,?,?,?,?)',
      [
        crypto.randomUUID(),
        workspace,
        issue,
        'linear',
        ids.issue,
        'https://example.test/SRC-7',
        'SRC-7',
      ],
    );
    for (const event of events)
      await tx.exec(
        "INSERT INTO activity(id,workspace_id,issue_id,actor_id,actor_source_id,action,data,created_at) VALUES(?,?,?,?,?,'linear_imported_change',?,?)",
        [
          event.id,
          workspace,
          issue,
          f.init.user_id,
          event.actorId ? person : null,
          JSON.stringify(event),
          event.createdAt,
        ],
      );
  });
  return { source: { ids }, issue };
}
