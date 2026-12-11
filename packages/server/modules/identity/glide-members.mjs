// Operator-only database procedure. No HTTP route and no matching accounts by email.
import { assert } from '../../core/errors.mjs';
import { hashPassword, secret, now } from '../../core/crypto.mjs';
import { assertEmailAllowed } from './policy.mjs';

export async function provisionGlideMember(
  db,
  { workspaceId, userId, subject, email, name, role = 'member', apply = false, bindings = {} },
) {
  const localId = /^[A-Za-z0-9_-]{1,128}$/;
  assert(
    localId.test(workspaceId || '') &&
      localId.test(userId || '') &&
      /^[a-z0-9]{26}$/.test(subject || ''),
    422,
    'INVALID_ID',
    'Provide explicit workspace, Tasks user and native Chat user IDs.',
  );
  assert(
    ['member', 'viewer', 'admin'].includes(role),
    422,
    'INVALID_ROLE',
    'Choose member, viewer or admin.',
  );
  assert(
    bindings &&
      typeof bindings === 'object' &&
      !Array.isArray(bindings) &&
      (!bindings[subject] || bindings[subject] === userId) &&
      !Object.entries(bindings).some(([other, mapped]) => other !== subject && mapped === userId),
    409,
    'BINDING_CONFLICT',
    'An immutable identity is already bound differently. Review the existing binding.',
  );
  // A fresh, undisclosed random password cannot be used as an onboarding credential.
  const passwordHash = apply ? await hashPassword(secret()) : undefined;
  return db.transaction(
    async (tx) => {
      if (apply) await tx.lock(workspaceId);
      assert(
        await tx.one('SELECT id FROM workspaces WHERE id=?', [workspaceId]),
        404,
        'WORKSPACE_NOT_FOUND',
        'Workspace not found.',
      );
      const user = await tx.one('SELECT id,email,name FROM users WHERE id=?', [userId]);
      const membership = await tx.one(
        'SELECT role FROM memberships WHERE workspace_id=? AND user_id=?',
        [workspaceId, userId],
      );
      const address =
        user?.email ||
        String(email || '')
          .trim()
          .toLowerCase();
      const displayName = user?.name || String(name || '').trim();
      assert(
        address.length <= 254 &&
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) &&
          displayName.length > 0 &&
          displayName.length <= 200,
        422,
        'PROFILE_REQUIRED',
        'A new explicit Tasks ID requires a valid email and display name.',
      );
      await assertEmailAllowed(tx, workspaceId, address);
      if (!user)
        assert(
          !(await tx.one('SELECT id FROM users WHERE email=?', [address])),
          409,
          'EMAIL_IN_USE',
          'Email belongs to an existing Tasks ID. Verify that identity and provide its explicit ID; automatic linking is refused.',
        );
      const action = provisionAction(membership, user);
      if (apply && !membership) {
        if (!user)
          await tx.exec(
            'INSERT INTO users(id,email,name,password_hash,created_at) VALUES(?,?,?,?,?)',
            [userId, address, displayName, passwordHash, now()],
          );
        await tx.exec('INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,?)', [
          workspaceId,
          userId,
          role,
        ]);
      }
      return {
        mode: apply ? 'apply' : 'dry-run',
        action,
        workspaceId,
        userId,
        role: membership?.role || role,
        proposedBinding: { [subject]: userId },
      };
    },
    { readOnly: !apply },
  );
}

function provisionAction(membership, user) {
  if (membership) return 'existing';
  return user ? 'add-membership' : 'create-member';
}
