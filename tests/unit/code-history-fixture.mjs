import { fixture } from './helpers.mjs';
import { now } from '../../packages/server/core/crypto.mjs';
/**
 * Two tasks held under reused codes: Child is SRC-8, Parent is SRC-7. The canonical renumbering that
 * wrote task-code receipts is retired, so `renumber` stores a receipt row in the same stored shape
 * (outbox provider `linear-numbering`) that the history lookup still reads.
 */
export async function numberingSetup() {
  const f = await fixture();
  const ids = [];
  for (const [title, number] of [
    ['Child', 8],
    ['Parent', 7],
  ]) {
    const created = await f.create({ title });
    ids.push(created.data.id);
    await f.db.transaction((tx) =>
      tx.exec('UPDATE issues SET number=?,key=? WHERE id=?', [
        number,
        'SRC-' + number,
        created.data.id,
      ]),
    );
  }
  const codes = ['SRC-8', 'SRC-7'];
  return {
    f,
    ids,
    input: { records: ids.map((id, index) => ({ id, code: codes[index] })) },
  };
}
/** Applies the given target codes and records the origin-scoped receipt; returns `{ id }` of the receipt. */
export async function renumber(f, input) {
  const receiptId = crypto.randomUUID(),
    stamp = now();
  await f.db.transaction(async (tx) => {
    const pairs = [];
    for (const record of input.records) {
      const row = await tx.one('SELECT key,team_id FROM issues WHERE workspace_id=? AND id=?', [
        f.init.workspace_id,
        record.id,
      ]);
      pairs.push({
        id: record.id,
        teamId: row.team_id,
        oldCode: row.key,
        newCode: record.code,
        newNumber: Number(record.code.split('-')[1]),
      });
    }
    // Park moving tasks on temporary keys first so swapped codes never collide.
    const moving = pairs.filter((pair) => pair.oldCode !== pair.newCode);
    for (const pair of moving)
      await tx.exec('UPDATE issues SET number=?,key=? WHERE id=?', [
        -pair.newNumber,
        'TMP-' + pair.id,
        pair.id,
      ]);
    for (const pair of moving)
      await tx.exec('UPDATE issues SET number=?,key=? WHERE id=?', [
        pair.newNumber,
        pair.newCode,
        pair.id,
      ]);
    await tx.exec(
      "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'linear-numbering','canonical-migration',?,'state',0,?,?)",
      [receiptId, f.init.workspace_id, JSON.stringify({ pairs }), stamp, stamp],
    );
  });
  return { id: receiptId, applied: true };
}
