import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { AppError, assert, requirePermission } from '../../core/errors.mjs';
import { now } from '../../core/crypto.mjs';

const DELIVERY_SECONDS = 60;
// Both values bind the exact proof (loopback code + PKCE verifier, or the device code); the server
// stores neither. The row is found by `proofHash`, but only `deliveryKey` decrypts it, so a database
// dump plus AUTH_SECRET cannot recover a delivered token without the requester's own proof.
const proofMac = (signingKey, label, origin, input) =>
  createHmac('sha256', signingKey).update(
    JSON.stringify([
      label,
      origin,
      input.grant_type,
      input.code ?? '',
      input.code_verifier ?? '',
      input.redirect_uri ?? '',
      input.device_code ?? '',
    ]),
  );
const proofHash = (signingKey, origin, input) =>
  proofMac(signingKey, 'cli-delivery-proof:v1', origin, input).digest('hex');
const deliveryKey = (signingKey, origin, input) =>
  proofMac(signingKey, 'cli-delivery-key:v2', origin, input).digest();

function seal(value, key, hash) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(hash));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function open(value, key, hash) {
  try {
    const bytes = Buffer.from(value, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(hash));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'),
    );
  } catch {
    throw new AppError(
      500,
      'DELIVERY_UNAVAILABLE',
      'The saved sign-in response could not be recovered',
    );
  }
}

/** A lost exchange response can be replayed only with its exact proof, for sixty seconds. */
export async function deliverCredential(tx, input, { signingKey, origin }, mint) {
  const hash = proofHash(signingKey, origin, input);
  await tx.lock('cli-delivery:' + hash);
  const cached = await tx.one(
    'SELECT d.payload FROM cli_credential_deliveries d JOIN api_tokens t ON t.id=d.token_id WHERE d.hash=? AND d.expires_at>? AND t.cli_delivery=1 AND t.expires_at>?',
    [hash, now(), now()],
  );
  if (cached) return open(cached.payload, deliveryKey(signingKey, origin, input), hash);
  const issued = await mint();
  await tx.exec('DELETE FROM cli_credential_deliveries WHERE expires_at<=?', [now()]);
  await tx.exec(
    'INSERT INTO cli_credential_deliveries(hash,token_id,payload,expires_at) VALUES(?,?,?,?)',
    [
      hash,
      issued.id,
      seal(issued, deliveryKey(signingKey, origin, input), hash),
      new Date(Date.now() + DELIVERY_SECONDS * 1000).toISOString(),
    ],
  );
  return issued;
}

/** Only the authenticated token being acknowledged can become permanent; the secret is already saved. */
export async function completeCredentialDelivery(tx, actor, input) {
  requirePermission(actor, 'read');
  assert(
    actor.auth_type === 'token' && actor.token_id === input.id,
    403,
    'TOKEN_REQUIRED',
    'Acknowledge with the CLI credential being saved',
  );
  await tx.lock('identity:user:' + actor.id);
  const token = await tx.one(
    'SELECT cli_delivery FROM api_tokens WHERE id=? AND workspace_id=? AND user_id=? AND hash=? AND (never_expires=1 OR expires_at>?)',
    [input.id, actor.workspace_id, actor.id, actor.token_hash, now()],
  );
  assert(token, 401, 'UNAUTHENTICATED', 'This credential was revoked or expired');
  assert(
    [1, 2].includes(token.cli_delivery),
    403,
    'NOT_CLI_CREDENTIAL',
    'Only a pending CLI sign-in can be completed',
  );
  const updated = await tx.exec(
    'UPDATE api_tokens SET never_expires=1,cli_delivery=2 WHERE id=? AND hash=? AND (never_expires=1 OR expires_at>?)',
    [input.id, actor.token_hash, now()],
  );
  assert(updated.changes === 1, 401, 'UNAUTHENTICATED', 'This credential was revoked or expired');
  await tx.exec('DELETE FROM cli_credential_deliveries WHERE token_id=?', [input.id]);
  return { id: input.id, expires_at: null };
}
