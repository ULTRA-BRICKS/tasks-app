import { constants, readFileSync } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

// Filesystems that cannot fsync a directory report these; the rename itself already happened.
const UNSUPPORTED_DIRECTORY_SYNC = new Set(['EINVAL', 'EBADF', 'ENOTSUP', 'EISDIR']);
// The lock is held only for local reads and writes, never across a network request, so a holder
// that keeps it this long has crashed. A waiter outlasts that, so a lock abandoned on another host
// (whose process cannot be checked) is taken over instead of failing the command.
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 35_000;
// A lock without its owner record: the holder died between creating the file and writing to it.
const UNWRITTEN_GRACE_MS = 2_000;
// The breaker is held for one read and one unlink; one older than this was left by a crash.
const BREAKER_STALE_MS = 5_000;
// rename() cannot replace a file that is itself a mount point (a Docker single-file bind mount
// reports EBUSY) or that lives on another mount than its directory (EXDEV). Such a target can only
// be rewritten in place, as the plain writeFile this CLI used before did.
const REWRITE_IN_PLACE = new Set(['EBUSY', 'EXDEV']);
// Only names saveCredential itself creates; a save takes milliseconds, so one this old was left by
// an interrupted process and still holds a credential.
const TEMPORARY_NAME = /^\.credential-\d+-[0-9a-f]{24}\.tmp$/;
const TEMPORARY_STALE_MS = 60_000;
// Creating a file beside the config fails with these when only the config file itself is writable:
// a non-root container with a single-file bind mount, or a read-only root filesystem. The plain
// writeFile this CLI used before worked there, so saves fall back to it instead of failing.
const DIRECTORY_NOT_WRITABLE = new Set(['EACCES', 'EPERM', 'EROFS']);
const warned = new Set();
/** One line per process: login and completion would otherwise repeat the same warning. */
function warnOnce(message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.error(message);
}
// A lock record from an earlier boot cannot belong to any running process, even if its pid (often
// 1 in a container) is reused now. Unreadable outside Linux, where only the pid check applies.
const BOOT_ID = (() => {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    return null;
  }
})();
// Lock records this process has written or is about to write. Another contender in the same
// process sees our pid on a live lock; only a record with our pid that is not in this set was left
// by an earlier process that had the same pid.
const ownNonces = new Set();

/** POSIX directory sync makes the rename durable across a machine restart. */
async function syncDirectory(dir, openDirectory) {
  const directory = await openDirectory(dir);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

// Matches the kernel's own limit on nested links, so a loop fails instead of spinning.
const MAX_LINK_HOPS = 40;

/**
 * The file a write to `path` lands in. Like the plain writeFile this CLI used before atomic saves,
 * a symlinked config (for example from a dotfiles repository) is written through: the link stays
 * and its target, which may not exist yet, receives the credential and is cleared on logout.
 */
async function writeTarget(path) {
  let current = join(await realpath(dirname(resolve(path))), basename(path));
  for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') return current;
      throw error;
    }
    if (!info.isSymbolicLink()) return current;
    // A relative link is relative to the directory the kernel actually reached, which differs from
    // the textual parent when that parent is itself a symlink and the link target uses '..'.
    const next = resolve(dirname(current), await readlink(current));
    current = join(await realpath(dirname(next)), basename(next));
  }
  throw Object.assign(new Error(`Too many symbolic links resolving ${path}`), { code: 'ELOOP' });
}

/**
 * A reader sees either the complete old credential or the complete new one, always mode 0600.
 * Rejects only when the new content did not replace the file: once the rename succeeded the
 * credential is on disk, and a caller must not treat it as unsaved (for example by revoking it).
 * Callers that decide what to write from the current file hold withCredentialLock around both.
 */
export async function saveCredential(
  path,
  content,
  {
    openDirectory = (dir) => open(dir, 'r'),
    renameFile = rename,
    openTarget = (target, flags) => open(target, flags),
    createTemporary = (temporary) => open(temporary, 'wx', 0o600),
  } = {},
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const target = await writeTarget(path);
  // The temporary file sits beside the target so the rename stays within one filesystem.
  const dir = dirname(target);
  await removeStaleTemporaries(dir).catch(() => {});
  const temporary = join(dir, `.credential-${process.pid}-${randomBytes(12).toString('hex')}.tmp`);
  const data = JSON.stringify(content);
  let file;
  try {
    file = await createTemporary(temporary);
  } catch (error) {
    if (!DIRECTORY_NOT_WRITABLE.has(error.code)) throw error;
    // Without an existing target there is nothing to rewrite, and the open reports this error.
    await rewriteInPlace(target, data, error, openTarget);
    warnOnce(
      `Warning: ${dir} is not writable (${error.code}); the credential was rewritten in place instead of replaced atomically.`,
    );
    return;
  }
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await renameFile(temporary, target);
    } catch (error) {
      if (!REWRITE_IN_PLACE.has(error.code)) throw error;
      // Not atomic, but the only write such a target accepts; the file now holds the credential.
      await rewriteInPlace(target, data, error, openTarget);
      await unlink(temporary).catch(() => {});
    }
  } catch (error) {
    // After a successful rename the name belongs to the credential, so cleanup runs only on failure
    // and never replaces the error that explains it.
    await unlink(temporary).catch(() => {});
    throw error;
  }
  if (process.platform === 'win32') return;
  await syncDirectory(dir, openDirectory).catch((error) => {
    if (!UNSUPPORTED_DIRECTORY_SYNC.has(error.code))
      console.error(
        `Warning: the credential was saved, but its directory could not be synced (${error.code ?? 'error'}).`,
      );
  });
}

/** Rewrites an existing target through its own inode; the original error explains any failure. */
async function rewriteInPlace(target, data, cause, openTarget) {
  let file;
  try {
    file = await openTarget(target, constants.O_WRONLY | constants.O_TRUNC);
  } catch {
    throw cause;
  }
  try {
    await file.writeFile(data);
  } catch (error) {
    await file.close().catch(() => {});
    throw error;
  }
  // The credential is in the target now. Reporting a later failure as a failed save would make
  // login revoke the token that is on disk, so these only warn.
  try {
    await file.sync();
    // Tighten an existing mode as the earlier writeFile + chmod did; a file owned by someone else
    // (a mount provided by the host) keeps the mode its owner chose.
    await file.chmod(0o600).catch((error) => {
      if (error.code !== 'EPERM') throw error;
    });
  } catch (error) {
    console.error(
      `Warning: the credential was saved, but the file could not be synced or restricted (${error.code ?? 'error'}).`,
    );
  } finally {
    await file.close().catch(() => {});
  }
}

/** Deletes only this module's own temporary files, and only ones an interrupted save left behind. */
async function removeStaleTemporaries(dir) {
  for (const name of await readdir(dir)) {
    if (!TEMPORARY_NAME.test(name)) continue;
    const path = join(dir, name);
    const info = await lstat(path).catch(() => null);
    if (info?.isFile() && Date.now() - info.mtimeMs > TEMPORARY_STALE_MS)
      await unlink(path).catch(() => {});
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Content and age of the lock file, read through one handle so both describe the same file. */
async function inspect(lockPath) {
  let handle;
  try {
    handle = await open(lockPath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const [info, content] = [await handle.stat(), await handle.readFile('utf8')];
    return { content, modifiedMs: info.mtimeMs, dev: info.dev, ino: info.ino };
  } finally {
    await handle.close();
  }
}

/**
 * A holder on this host is judged only by whether its process runs: a slow but live holder is never
 * broken, however old its lock. A record from an earlier boot, or with our own pid but not written
 * by this process, belongs to a process that is gone even though the pid is in use again. Age
 * decides only where liveness cannot be checked: a holder on another host (after staleMs) or a
 * lock whose record was never written (after a short grace).
 */
function abandoned({ content, modifiedMs }, staleMs) {
  const age = Date.now() - modifiedMs;
  let holder;
  try {
    holder = JSON.parse(content);
  } catch {
    holder = null;
  }
  if (typeof holder !== 'object' || holder === null) return age > UNWRITTEN_GRACE_MS;
  if (holder.host === hostname() && Number.isInteger(holder.pid)) {
    if (BOOT_ID && typeof holder.boot === 'string' && holder.boot !== BOOT_ID) return true;
    if (holder.pid === process.pid) return !ownNonces.has(holder.nonce);
    return !processAlive(holder.pid);
  }
  return age > staleMs;
}
const sameLock = (a, b) => a.dev === b.dev && a.ino === b.ino && a.content === b.content;

/**
 * Removes the lock if it is abandoned; returns true when it did.
 *
 * Only the lock's owner, or a process holding `<lock>.break`, ever deletes the lock, and the breaker
 * judges the lock again while holding the breaker. Two waiters that both saw the same abandoned lock
 * therefore cannot both delete it: the second one finds the first one's fresh lock and keeps it.
 * Nothing is renamed or hard-linked, so no step can move a live lock or depend on link() support.
 * The one remaining gap is a breaker left by a crash: after BREAKER_STALE_MS it is cleared, and two
 * waiters that clear it at the same moment may both break.
 */
async function breakIfAbandoned(lockPath, staleMs) {
  const breaker = lockPath + '.break';
  let handle;
  try {
    handle = await open(breaker, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const info = await stat(breaker).catch(() => null);
    if (info && Date.now() - info.mtimeMs > BREAKER_STALE_MS) await unlink(breaker).catch(() => {});
    return false;
  }
  await handle.close();
  try {
    const record = await inspect(lockPath);
    if (!record || !abandoned(record, staleMs)) return false;
    // Delete only the very file that was judged: same inode, same record, read again just now.
    const current = await inspect(lockPath);
    if (!current || !sameLock(record, current)) return false;
    await unlink(lockPath).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    return true;
  } finally {
    await unlink(breaker).catch(() => {});
  }
}

/** Creates the lock with our owner record; false when another process holds it. */
async function tryAcquire(lockPath, owner, createLock) {
  let file;
  try {
    file = await createLock(lockPath);
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    await file.writeFile(owner);
    await file.close();
  } catch (error) {
    await file.close().catch(() => {});
    // An unwritten lock would make every other command wait for the grace period.
    await unlink(lockPath).catch(() => {});
    throw error;
  }
  // A lock broken as abandoned before our record landed belongs to nobody, or to someone else.
  return (await readFile(lockPath, 'utf8').catch(() => null)) === owner;
}

/**
 * Runs `action` while holding `<path>.lock`, the one boundary that every local credential change
 * (login, logout, completion) shares, so a read-then-write cannot overwrite a newer write.
 */
export async function withCredentialLock(
  path,
  action,
  {
    waitMs = LOCK_WAIT_MS,
    staleMs = LOCK_STALE_MS,
    createLock = (lockPath) => open(lockPath, 'wx', 0o600),
  } = {},
) {
  // Keyed to the configured path, not a symlink target: every process derives the same name from
  // TICKETS_CONFIG_DIR even while a link is being changed, and lock files stay in the private config
  // directory instead of appearing in, say, a dotfiles repository.
  const lockPath = path + '.lock';
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const nonce = randomBytes(8).toString('hex');
  const owner = JSON.stringify({
    pid: process.pid,
    host: hostname(),
    ...(BOOT_ID ? { boot: BOOT_ID } : {}),
    at: new Date().toISOString(),
    nonce,
  });
  // Registered before the record can appear, so a contender in this process never judges it.
  ownNonces.add(nonce);
  try {
    const until = Date.now() + waitMs;
    for (let pause = 10; ;) {
      let acquired;
      try {
        acquired = await tryAcquire(lockPath, owner, createLock);
      } catch (error) {
        if (!DIRECTORY_NOT_WRITABLE.has(error.code)) throw error;
        // No process can create a lock in this directory, so there is no holder to wait for. Going
        // ahead is what the plain writeFile did; the save still fails if the file is read-only too.
        warnOnce(
          `Warning: ${dirname(path)} is not writable (${error.code}); concurrent tasks-app commands are not serialized.`,
        );
        return await action();
      }
      if (acquired) break;
      if (await breakIfAbandoned(lockPath, staleMs)) continue;
      if (Date.now() + pause > until)
        throw Object.assign(
          new Error(
            `Another tasks-app process is changing ${path}; try again in a moment (lock: ${lockPath})`,
          ),
          { code: 'CONFIG_LOCKED' },
        );
      await sleep(pause);
      pause = Math.min(pause * 2, 200);
    }
    try {
      return await action();
    } finally {
      const current = await readFile(lockPath, 'utf8').catch(() => null);
      if (current === owner) await unlink(lockPath).catch(() => {});
    }
  } finally {
    ownNonces.delete(nonce);
  }
}
