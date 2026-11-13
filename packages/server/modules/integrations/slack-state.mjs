/** Fixed Slack outbox keys and JSON expressions shared by capture, status and delivery.
 * Expressions contain only owned field names; request values remain SQL parameters.
 */
const jsonFields = {
  channel: {
    postgres: "(payload::jsonb->>'channel')",
    sqlite: "json_extract(payload,'$.channel')",
  },
  activation_generation: {
    postgres: "(payload::jsonb->>'activation_generation')",
    sqlite: "json_extract(payload,'$.activation_generation')",
  },
};
export function slackJsonField(tx, field) {
  const expression = jsonFields[field];
  if (!expression) throw Error('Unsupported Slack JSON field');
  return expression[tx.dialect];
}
export const activationKey = (workspace) => `slack-activation:${workspace}`;
export const gateKey = (workspace, channel) => `slack-gate:${workspace}:${channel}`;
export const deliveryLock = (workspace) => `tickets-app:slack-delivery:${workspace}`;
export const isSlackPreview = (env) => Boolean(env.VERCEL_ENV && env.VERCEL_ENV !== 'production');

// The lock is held through commit, preserving new job order when clock milliseconds tie.
// Historic equal timestamps retain their UUID tie-break because their order is unknowable.
export async function nextSlackOrderTime(tx, workspace, time) {
  const key = 'slack-order:' + workspace;
  await tx.lock('tickets-app:slack-order:' + workspace);
  const state = await tx.one('SELECT payload FROM outbox WHERE id=? AND workspace_id=?', [
    key,
    workspace,
  ]);
  const prior = state
    ? JSON.parse(state.payload).last
    : (
        await tx.one(
          "SELECT MAX(created_at) AS last FROM outbox WHERE workspace_id=? AND provider='slack' AND status NOT IN ('state','lease')",
          [workspace],
        )
      )?.last;
  const ordered = new Date(
    Math.max(Date.parse(time), prior ? Date.parse(prior) + 1 : 0),
  ).toISOString();
  await tx.exec(
    "INSERT INTO outbox(id,workspace_id,provider,event,payload,status,attempts,next_attempt_at,created_at) VALUES(?,?,'slack','ordering',?,'state',0,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
    [key, workspace, JSON.stringify({ last: ordered }), time, time],
  );
  return ordered;
}
