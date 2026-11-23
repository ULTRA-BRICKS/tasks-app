/**
 * @file Opt-in draft recovery projection, reached by a caller's editor storage adapter.
 * Borrows one revision host; Runtime callers use their existing owner directly.
 * Per-writer slots preserve concurrent text; immutable receipts name exact revisions.
 * Storage is synchronous, fallible and NOT a multi-key transaction: crashes/quota can
 * leave only memory/session copies. No CAS, remote rollback, or blind garbage collection.
 */
import { StateError } from '@ultrabricks/state-lib';
import { advanceClock, followsClock, sameClock } from './draft-version.js';
import { acknowledgesCopy, receiptFor } from './draft-receipt.js';
function parse(raw) {
    let item;
    try {
        item = JSON.parse(raw);
    }
    catch {
        return null;
    }
    if (!item ||
        typeof item !== 'object' ||
        !('schema' in item) ||
        item.schema !== 1 ||
        !('namespace' in item) ||
        typeof item.namespace !== 'string' ||
        !('key' in item) ||
        typeof item.key !== 'string' ||
        !('writer' in item) ||
        typeof item.writer !== 'string' ||
        !item.writer ||
        !('value' in item) ||
        (item.value !== null && typeof item.value !== 'string') ||
        !('valueVersion' in item) ||
        typeof item.valueVersion !== 'string' ||
        !item.valueVersion ||
        !('updatedAt' in item) ||
        typeof item.updatedAt !== 'number' ||
        !Number.isFinite(item.updatedAt) ||
        !('path' in item) ||
        typeof item.path !== 'string' ||
        !('clock' in item) ||
        !item.clock ||
        typeof item.clock !== 'object' ||
        Array.isArray(item.clock) ||
        ('acknowledgedVersion' in item && typeof item.acknowledgedVersion !== 'string'))
        return null;
    const clock = Object.create(null);
    for (const [actor, count] of Object.entries(item.clock)) {
        if (!actor ||
            ['__proto__', 'constructor', 'prototype'].includes(actor) ||
            typeof count !== 'number' ||
            !Number.isSafeInteger(count) ||
            count <= 0)
            return null;
        clock[actor] = count;
    }
    if (Object.keys(clock).length === 0)
        return null;
    return Object.freeze({
        schema: 1,
        namespace: item.namespace,
        key: item.key,
        writer: item.writer,
        value: item.value,
        valueVersion: item.valueVersion,
        updatedAt: item.updatedAt,
        path: item.path,
        clock: Object.freeze(clock),
        ...('acknowledgedVersion' in item && typeof item.acknowledgedVersion === 'string'
            ? { acknowledgedVersion: item.acknowledgedVersion }
            : {}),
    });
}
export function createDraftPersistence(runtime, options) {
    const { namespace, owner, owns } = options;
    let operating = false;
    let faults = [];
    const run = (work) => {
        if (operating)
            throw new StateError('STATE_DRAFT_REENTRY', 'Draft operations cannot reenter a port or observer');
        operating = true;
        faults = [];
        let value;
        try {
            value = work();
        }
        catch (error) {
            if (!faults.includes(error))
                faults.push(error);
        }
        finally {
            operating = false;
        }
        if (faults.length === 1)
            throw faults[0];
        if (faults.length > 1)
            throw new AggregateError(faults, 'Draft operation and external callbacks failed');
        return value;
    };
    const storageCall = (work) => {
        try {
            return work();
        }
        catch (error) {
            const unavailable = !(error instanceof StateError || error instanceof AggregateError || error instanceof TypeError) &&
                (options.isStorageFailure?.(error) ??
                    (error instanceof DOMException &&
                        ['QuotaExceededError', 'SecurityError', 'NotAllowedError'].includes(error.name)));
            if (!unavailable && !faults.includes(error))
                faults.push(error);
            throw error;
        }
    };
    const storage = (open) => {
        const port = storageCall(open);
        return {
            get length() {
                return storageCall(() => port.length);
            },
            key: (index) => storageCall(() => port.key(index)),
            getItem: (key) => storageCall(() => port.getItem(key)),
            setItem: (key, value) => storageCall(() => port.setItem(key, value)),
            removeItem: (key) => storageCall(() => port.removeItem(key)),
        };
    };
    const ports = {
        ...options.ports,
        local: () => storage(options.ports.local),
        session: () => storage(options.ports.session),
    };
    if (!namespace)
        throw new TypeError('A nonempty draft namespace is required');
    const probe = () => {
        if (runtime.inTransaction)
            throw new StateError('STATE_DRAFT_BOUNDARY', 'Change persistence outside transactions');
        runtime.assertOperationBoundary();
    };
    probe();
    const revision = runtime.signal(0);
    const writer = ports.uuid();
    if (!writer || ['__proto__', 'constructor', 'prototype'].includes(writer))
        throw new TypeError('Invalid draft writer ID');
    const prefix = `${namespace}:draft-v1:`;
    const physical = (key, actor) => `${prefix + encodeURIComponent(key)}:${encodeURIComponent(actor)}`;
    const sessionPath = (key) => `${prefix}session:${encodeURIComponent(key)}`;
    const accepted = (key, scope = owner) => owns(key, owner) && owns(key, scope);
    const assertKey = (key) => {
        if (!accepted(key))
            throw new TypeError('Draft key is outside the opted-in owner projection');
    };
    const memory = new Map();
    const records = new Map();
    const pending = new Map();
    const problems = new Map();
    const uncertain = new Set();
    const localIntent = new Set();
    const owned = new Set();
    let indexed = false, disposed = false;
    let stopEvents;
    let connection;
    const boundary = () => {
        if (disposed)
            throw new StateError('STATE_DRAFT_DISPOSED', 'Draft persistence was disposed');
        probe();
    };
    const publish = () => revision.set(revision.peek() + 1);
    const warning = (key, status) => problems.set(key, status);
    const valid = (item, name) => item.namespace === namespace && accepted(item.key) && name === physical(item.key, item.writer);
    const index = (item) => {
        const name = physical(item.key, item.writer), previous = records.get(name);
        if (previous === item)
            return false;
        if (previous) {
            if (followsClock(previous.clock, item.clock))
                return false;
            if (!followsClock(item.clock, previous.clock) &&
                sameClock(previous.clock, item.clock) &&
                previous.value === item.value &&
                previous.valueVersion === item.valueVersion &&
                previous.updatedAt === item.updatedAt &&
                previous.path === item.path &&
                previous.acknowledgedVersion === item.acknowledgedVersion)
                return false;
        }
        records.set(name, item);
        return true;
    };
    const names = (storage) => Array.from({ length: storage.length }, (_, i) => storage.key(i));
    const attributedKey = (name) => {
        try {
            const key = decodeURIComponent(name.slice(prefix.length).split(':')[0] ?? '');
            return accepted(key) ? key : undefined;
        }
        catch {
            return undefined;
        }
    };
    const scan = (requested) => {
        if (indexed)
            return;
        let reading;
        try {
            const storage = ports.local();
            for (const name of names(storage)) {
                if (!name?.startsWith(prefix))
                    continue;
                reading = attributedKey(name);
                const raw = storage.getItem(name);
                if (raw === null)
                    continue;
                const item = parse(raw);
                if (item && valid(item, name))
                    index(item);
                else {
                    const encoded = name.slice(prefix.length).split(':')[0];
                    try {
                        const key = decodeURIComponent(encoded ?? '');
                        if (accepted(key))
                            warning(key, 'unknown-format');
                    }
                    catch {
                        /* Unknown paths remain untouched. */
                    }
                }
            }
            indexed = true;
        }
        catch {
            for (const key of new Set([requested, reading]))
                if (key !== undefined) {
                    uncertain.add(key);
                    if (problems.get(key) !== 'unknown-format')
                        warning(key, 'unreadable');
                }
        }
    };
    const unacknowledged = (copies) => {
        const receipts = new Set(copies.filter((item) => item.value === null).map((item) => item.acknowledgedVersion));
        return copies.filter((item) => item.value !== null && !receipts.has(item.valueVersion));
    };
    const outstanding = (key) => unacknowledged([...records.values()].filter((item) => item.key === key));
    const load = (key) => {
        assertKey(key);
        if (memory.has(key))
            return memory.get(key) ?? null;
        scan(key);
        let selected = null;
        try {
            const raw = ports.session().getItem(sessionPath(key));
            if (raw !== null) {
                const item = parse(raw);
                if (item && item.namespace === namespace && item.key === key && accepted(item.key)) {
                    selected = item;
                    index(item);
                    for (const candidate of records.values()) {
                        if (candidate.key !== key)
                            continue;
                        if (candidate.writer === selected.writer && followsClock(candidate.clock, selected.clock))
                            selected = candidate;
                    }
                    // Resolve the newest same-writer copy before looking for its receipt;
                    // storage enumeration order must not let an old receipt hide newer text.
                    for (const candidate of records.values())
                        if (candidate.key === key && candidate.value === null && acknowledgesCopy(candidate, selected)) {
                            selected = candidate;
                            break;
                        }
                }
                else
                    warning(key, 'unknown-format');
            }
        }
        catch {
            uncertain.add(key);
            warning(key, 'unreadable');
        }
        selected ??=
            outstanding(key).sort((a, b) => b.updatedAt - a.updatedAt || a.writer.localeCompare(b.writer))[0] ?? null;
        memory.set(key, selected);
        return selected;
    };
    const canReplace = (storage, name, item, session) => {
        const raw = storage.getItem(name);
        if (raw === null)
            return true;
        const previous = parse(raw);
        return (previous !== null &&
            previous.namespace === namespace &&
            previous.key === item.key &&
            (session || previous.writer === item.writer) &&
            (session || valid(previous, name)));
    };
    const persist = (item, updateCurrent) => {
        const serialized = JSON.stringify(item);
        let durable = false, session = !updateCurrent, blocked = false;
        try {
            const storage = ports.local(), name = physical(item.key, item.writer);
            if (canReplace(storage, name, item, false)) {
                storage.setItem(name, serialized);
                durable = true;
            }
            else
                blocked = true;
        }
        catch {
            /* A rejected port is represented in the status, not a rollback of UI input. */
        }
        try {
            if (updateCurrent) {
                const storage = ports.session(), name = sessionPath(item.key);
                if (canReplace(storage, name, item, true)) {
                    if (item.value === null)
                        storage.removeItem(name);
                    else
                        storage.setItem(name, serialized);
                    session = true;
                }
                else
                    blocked = true;
            }
        }
        catch {
            /* Keep the synchronous in-memory projection. */
        }
        if (durable && session) {
            pending.delete(physical(item.key, item.writer));
            if (!blocked &&
                !uncertain.has(item.key) &&
                problems.get(item.key) !== 'unknown-format' &&
                ![...pending.values()].some((record) => record.key === item.key))
                problems.delete(item.key);
        }
        else {
            pending.set(physical(item.key, item.writer), item);
            warning(item.key, blocked ? 'unknown-format' : durable ? 'unreadable' : session ? 'session-only' : 'memory-only');
        }
        return durable;
    };
    const write = (key, value, submitted, fresh = false) => {
        const current = load(key), old = submitted ?? current;
        const update = submitted === undefined || (current !== null && current.valueVersion === submitted.valueVersion);
        const actor = value === null ? `${writer}-ack-${ports.uuid()}` : writer;
        const own = records.get(physical(key, writer));
        const base = { ...old?.clock, [writer]: Math.max(old?.clock[writer] ?? 0, own?.clock[writer] ?? 0) };
        const item = Object.freeze({
            schema: 1,
            namespace,
            key,
            value,
            writer: actor,
            valueVersion: value !== null && !fresh && old?.value === value ? old.valueVersion : ports.uuid(),
            ...(value === null && old ? receiptFor(old) : {}),
            clock: advanceClock(base, writer),
            updatedAt: Math.max(ports.now(), (old?.updatedAt ?? 0) + 1),
            path: old && (value === null || old.value === value) ? old.path : ports.path(),
        });
        if (update) {
            memory.set(key, item);
            localIntent.add(key);
        }
        index(item);
        persist(item, update);
        publish();
    };
    const api = {
        hasRecord(key) {
            boundary();
            assertKey(key);
            scan(key);
            return [...records.values()].some((item) => item.key === key);
        },
        importCopy(candidate) {
            boundary();
            const parsed = parse(JSON.stringify(candidate));
            if (!parsed || parsed.namespace !== namespace || !accepted(parsed.key) || parsed.value === null)
                throw new TypeError('Invalid imported draft projection');
            // Imported identities are shared by migration callers. A fresh physical
            // writer preserves the revision/receipt identity without overwriting a
            // successor in that shared slot; a read-before-write is not a reservation.
            const item = Object.freeze({ ...parsed, writer: ports.uuid() });
            indexed = false;
            scan(item.key);
            // Hydrate the tab's current text (session mirror included) before the
            // imported copy joins the index; an empty cache is not an empty slot.
            const current = load(item.key);
            index(item);
            const selected = records.get(physical(item.key, item.writer)) ?? item;
            const acknowledged = [...records.values()].some((record) => record.key === selected.key && record.value === null && acknowledgesCopy(record, selected));
            const adopt = !current && !acknowledged;
            if (adopt) {
                memory.set(item.key, selected);
                localIntent.add(item.key);
            }
            const durable = persist(selected, adopt);
            publish();
            return durable;
        },
        getItem(key) {
            if (disposed)
                return memory.get(key)?.value ?? null;
            boundary();
            return load(key)?.value ?? null;
        },
        capture(key) {
            if (disposed)
                return null;
            boundary();
            const item = load(key);
            return item?.value != null ? item : null;
        },
        setItem(key, value) {
            boundary();
            assertKey(key);
            if (load(key)?.value === value && ![...pending.values()].some((item) => item.key === key))
                return;
            write(key, value);
        },
        acknowledge(submitted) {
            if (disposed)
                return;
            boundary();
            const item = parse(JSON.stringify(submitted));
            if (!item || item.namespace !== namespace || !accepted(item.key) || item.value === null)
                throw new TypeError('Invalid submitted draft');
            write(item.key, null, item);
        },
        removeItem(key) {
            boundary();
            if (load(key)?.value != null)
                write(key, null);
        },
        retry(key) {
            boundary();
            assertKey(key);
            indexed = false;
            scan(key);
            if (uncertain.has(key) && indexed && !localIntent.has(key)) {
                memory.delete(key);
                uncertain.delete(key);
                load(key);
            }
            if (indexed && localIntent.has(key))
                uncertain.delete(key);
            const retries = [...pending.values()].filter((item) => item.key === key);
            for (const item of retries) {
                let retry = item;
                // Imported writers can be shared by concurrent migrations. A retry gets
                // its own slot; a preflight read cannot reserve the original writer slot.
                if (item.value !== null && item.writer !== writer) {
                    retry = Object.freeze({ ...item, writer: ports.uuid() });
                    const name = physical(item.key, item.writer);
                    pending.delete(name);
                    if (records.get(name) === item)
                        records.delete(name);
                    if (memory.get(key) === item)
                        memory.set(key, retry);
                    index(retry);
                }
                persist(retry, memory.get(key) === retry);
            }
            if (indexed &&
                !uncertain.has(key) &&
                problems.get(key) === 'unreadable' &&
                ![...pending.values()].some((item) => item.key === key))
                problems.delete(key);
            publish();
        },
        list(scope, includeAcknowledged = false) {
            if (disposed)
                return [];
            boundary();
            scan();
            const groups = new Map();
            for (const item of records.values()) {
                const group = groups.get(item.key);
                if (group)
                    group.push(item);
                else
                    groups.set(item.key, [item]);
            }
            return Object.freeze([...groups]
                .filter(([key]) => accepted(key, scope))
                .flatMap(([, copies]) => (includeAcknowledged ? copies : unacknowledged(copies)))
                .sort((a, b) => b.updatedAt - a.updatedAt || a.writer.localeCompare(b.writer)));
        },
        warnings(scope) {
            return Object.freeze([...problems].filter(([key]) => accepted(key, scope)).map(([key, status]) => Object.freeze({ key, status })));
        },
        hasLocalCopies(scope) {
            if (disposed)
                return false;
            boundary();
            scan();
            return [...records.values()].some((item) => accepted(item.key, scope));
        },
        removeLocalCopies(scope) {
            boundary();
            scan();
            let cleanupFailed = false;
            for (const port of ['local', 'session']) {
                try {
                    const storage = ports[port]();
                    for (const name of names(storage)) {
                        if (!name?.startsWith(prefix))
                            continue;
                        const raw = storage.getItem(name);
                        const item = raw === null ? null : parse(raw);
                        if (item &&
                            item.namespace === namespace &&
                            accepted(item.key, scope) &&
                            (port === 'local' ? valid(item, name) : name === sessionPath(item.key)))
                            storage.removeItem(name);
                    }
                }
                catch {
                    cleanupFailed = true;
                    for (const key of memory.keys())
                        if (accepted(key, scope))
                            warning(key, 'unreadable');
                }
            }
            for (const [name, item] of records)
                if (accepted(item.key, scope)) {
                    records.delete(name);
                    pending.delete(name);
                }
            for (const key of memory.keys())
                if (accepted(key, scope))
                    memory.delete(key);
            for (const key of localIntent)
                if (accepted(key, scope))
                    localIntent.delete(key);
            for (const key of uncertain)
                if (accepted(key, scope))
                    uncertain.delete(key);
            if (!cleanupFailed)
                for (const [key, status] of problems)
                    if (accepted(key, scope) && status !== 'unknown-format')
                        problems.delete(key);
            indexed = false;
            publish();
        },
        migrate(scope) {
            boundary();
            const promote = new Set();
            try {
                const storage = ports.session();
                for (const name of names(storage)) {
                    if (!name?.startsWith(`${prefix}session:`))
                        continue;
                    let key;
                    try {
                        key = decodeURIComponent(name.slice(`${prefix}session:`.length));
                    }
                    catch {
                        // A foreign malformed name is skipped; it must not hide later keys.
                        continue;
                    }
                    if (!accepted(key, scope))
                        continue;
                    const raw = storage.getItem(name), item = raw === null ? null : parse(raw);
                    if (item && item.namespace === namespace && item.key === key && name === sessionPath(key)) {
                        index(item);
                        if (!memory.has(key))
                            load(key);
                        promote.add(key);
                    }
                    else
                        warning(key, 'unknown-format');
                }
            }
            catch {
                /* Explicit migration keeps unreadable originals untouched. */
            }
            let published = false;
            for (const key of promote) {
                const current = memory.get(key);
                // Promotion forks into this instance's writer slot. Never write an old
                // session envelope back over another instance's current durable slot.
                if (current?.value != null) {
                    write(key, current.value);
                    published = true;
                }
            }
            if (!published)
                publish();
        },
        restore(candidate, scope) {
            boundary();
            const item = parse(JSON.stringify(candidate));
            if (!item || item.namespace !== namespace || !accepted(item.key, scope) || item.value === null)
                throw new TypeError('Draft is outside the opted-in owner projection');
            const current = load(item.key);
            if (current?.value != null) {
                const backup = Object.freeze({ ...current, writer: ports.uuid() });
                index(backup);
                if (!persist(backup, false)) {
                    publish();
                    throw new StateError('STATE_DRAFT_BACKUP', 'Restore requires a durable backup; retry when storage is available');
                }
            }
            memory.set(item.key, item);
            write(item.key, item.value, undefined, true);
        },
        subscribe(listener) {
            boundary();
            const stop = revision.subscribe(() => listener());
            owned.add(stop);
            return () => {
                if (!owned.has(stop))
                    return;
                try {
                    probe();
                }
                catch (error) {
                    if (!(error instanceof StateError) || error.code !== 'STATE_DISPOSED')
                        throw error;
                }
                owned.delete(stop);
                stop();
            };
        },
        getSnapshot: () => revision.peek(),
        connect() {
            boundary();
            if (!stopEvents) {
                const token = {};
                connection = token;
                stopEvents = ports.subscribe((event) => run(() => {
                    if (disposed || connection !== token)
                        return;
                    boundary();
                    if (event.key !== null && !event.key.startsWith(prefix))
                        return;
                    // Read the authoritative slot: delayed/duplicate event payloads cannot
                    // resurrect a removed record or move a writer backwards. Never echo writes.
                    let changed = false;
                    if (event.key === null) {
                        records.clear();
                        indexed = false;
                        scan();
                        changed = true;
                    }
                    else {
                        try {
                            const raw = ports.local().getItem(event.key), item = raw === null ? null : parse(raw);
                            if (item && valid(item, event.key))
                                changed = index(item);
                            else if (raw === null) {
                                const key = attributedKey(event.key);
                                const local = key !== undefined && localIntent.has(key) ? memory.get(key) : null;
                                changed =
                                    local && physical(local.key, local.writer) === event.key ? index(local) : records.delete(event.key);
                            }
                            else {
                                const encoded = event.key.slice(prefix.length).split(':')[0];
                                const key = decodeURIComponent(encoded ?? '');
                                if (accepted(key)) {
                                    warning(key, 'unknown-format');
                                    changed = true;
                                }
                            }
                        }
                        catch {
                            /* Re-reading later can recover a temporarily unavailable slot. */
                        }
                    }
                    // Display caches outlive remote deletion, but only accepted local
                    // intent belongs in the recovery index after its slot disappears.
                    if (event.key === null) {
                        for (const key of localIntent) {
                            const item = memory.get(key);
                            if (item)
                                index(item);
                        }
                    }
                    if (changed)
                        publish();
                }));
            }
            const active = stopEvents;
            return () => {
                if (disposed || stopEvents !== active)
                    return;
                boundary();
                connection = undefined;
                stopEvents = undefined;
                active?.();
            };
        },
        dispose() {
            if (disposed)
                return;
            try {
                probe();
            }
            catch (error) {
                if (!(error instanceof StateError) || error.code !== 'STATE_DISPOSED')
                    throw error;
            }
            disposed = true;
            connection = undefined;
            const stop = stopEvents;
            stopEvents = undefined;
            try {
                stop?.();
            }
            finally {
                for (const stop of owned)
                    stop();
                owned.clear();
                records.clear();
                pending.clear();
                memory.clear();
                problems.clear();
                uncertain.clear();
                localIntent.clear();
            }
        },
    };
    return Object.freeze({
        getSnapshot: api.getSnapshot,
        hasRecord: (key) => run(() => api.hasRecord(key)),
        importCopy: (item) => run(() => api.importCopy(item)),
        warnings: api.warnings,
        getItem: (key) => run(() => api.getItem(key)),
        capture: (key) => run(() => api.capture(key)),
        setItem: (key, value) => run(() => api.setItem(key, value)),
        acknowledge: (item) => run(() => api.acknowledge(item)),
        removeItem: (key) => run(() => api.removeItem(key)),
        retry: (key) => run(() => api.retry(key)),
        list: (scope, includeAcknowledged = false) => run(() => api.list(scope, includeAcknowledged)),
        hasLocalCopies: (scope) => run(() => api.hasLocalCopies(scope)),
        removeLocalCopies: (scope) => run(() => api.removeLocalCopies(scope)),
        migrate: (scope) => run(() => api.migrate(scope)),
        restore: (item, scope) => run(() => api.restore(item, scope)),
        subscribe: (listener) => {
            const stop = run(() => api.subscribe(listener));
            return () => run(stop);
        },
        connect: () => {
            const stop = run(() => api.connect());
            return () => run(stop);
        },
        dispose: () => run(() => api.dispose()),
    });
}
