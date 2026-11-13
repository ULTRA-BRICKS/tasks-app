const badResponse = (message) => Object.assign(new Error(message), { code: 'BAD_RESPONSE' });
const sameCredential = (current, config) =>
  current.token === config.token && current.id === config.id;
// The server will never accept this acknowledgement (route absent after a rollback, or not a
// pending CLI credential), so retrying on every command only adds a request and a warning.
const NEVER_COMPLETES = new Set([403, 404]);

/**
 * Rewrites the stored credential with `change` only if the file still holds `config`'s token and
 * id. The re-read and the final rename happen under the shared credential lock, so a logout or a
 * replacement login either finishes first (and this writes nothing) or waits and then wins.
 */
function updateIfUnchanged({ config, load, save, lock }, change) {
  return lock(async () => {
    const current = await load();
    if (sameCredential(current, config)) await save(change(current));
  });
}

/** The secret is already durable before this request can turn a finite grant into a permanent one. */
export async function completeStoredCredential({ config, client, load, save, lock }) {
  if (!config.pending_completion) return;
  if (typeof config.id !== 'string')
    throw badResponse('The saved sign-in is missing its credential identity');
  const done = await client.request('/api/auth/cli/complete', {
    method: 'POST',
    body: { id: config.id },
  });
  if (done?.id !== config.id || done.expires_at !== null)
    throw badResponse('The server did not confirm this saved credential');
  await updateIfUnchanged({ config, load, save, lock }, (current) => {
    const stored = { ...current, expires_at: null };
    delete stored.pending_completion;
    return stored;
  });
}

/**
 * Completion after the credential is saved: the stored token keeps working while it is finite, so
 * only a rejected token (401) is an error. A refusal that can never change (403/404) stops further
 * attempts and keeps the finite credential; anything else is retried by the next command.
 */
export async function completeStoredCredentialOrWarn(options, terminal) {
  try {
    await completeStoredCredential(options);
  } catch (error) {
    if (error.status === 401) throw error;
    const reason = terminal(error.message);
    if (!NEVER_COMPLETES.has(error.status)) {
      console.error(
        `Warning: could not finish saving this sign-in (${reason}); the next command retries.`,
      );
      return;
    }
    let cleared = true;
    try {
      await updateIfUnchanged(options, (current) => {
        const stored = { ...current };
        delete stored.pending_completion;
        return stored;
      });
    } catch {
      // The credential on disk still works; failing the command here would cost more than a retry.
      cleared = false;
    }
    const until = terminal(options.config.expires_at);
    console.error(
      cleared
        ? `Warning: this server cannot confirm the saved sign-in (${reason}); it stays valid until ${until}.`
        : `Warning: this server cannot confirm the saved sign-in (${reason}); it stays valid until ${until}, and it stays marked pending because the local file could not be updated.`,
    );
  }
}
