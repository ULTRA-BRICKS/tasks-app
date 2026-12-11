// Run in the existing Tasks service environment. Dry-run is the default; never prints credentials.
import { parseArgs } from 'node:util';
import { createDatabase } from '../packages/db/index.mjs';
import { provisionGlideMember } from '../packages/server/modules/identity/glide-members.mjs';

const { values } = parseArgs({
  options: {
    'workspace-id': { type: 'string' },
    'tasks-user-id': { type: 'string' },
    'chat-user-id': { type: 'string' },
    email: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string', default: 'member' },
    apply: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});
if (values.help) {
  console.log(
    'bun scripts/glide-member.mjs --workspace-id ID --tasks-user-id ID --chat-user-id NATIVE_ID [--email ADDRESS --name NAME] [--role member|viewer|admin] [--apply]',
  );
  process.exit(0);
}
const db = await createDatabase({
  url: process.env.DATABASE_URL,
  sqlitePath: process.env.SQLITE_PATH,
  production: process.env.NODE_ENV === 'production',
});
try {
  const report = await provisionGlideMember(db, {
    workspaceId: values['workspace-id'],
    userId: values['tasks-user-id'],
    subject: values['chat-user-id'],
    email: values.email,
    name: values.name,
    role: values.role,
    apply: values.apply,
    bindings: JSON.parse(process.env.GLIDE_AUTH_USER_MAP || '{}'),
  });
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(
    JSON.stringify({
      code: error.code || 'PROVISION_FAILED',
      message: error.code
        ? error.message
        : 'Provisioning failed. Check the configured service environment.',
    }),
  );
  process.exitCode = 1;
} finally {
  await db.close();
}
