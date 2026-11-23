/**
 * @file Framework-neutral editable document owner, reached by editor adapters.
 * Policy owns reconciliation and validation; the supplied writer owns external
 * outcomes. Commands are synchronous at Runtime boundaries. UI revocation does
 * not cancel writes, and replay never starts a parallel writer.
 */
import { Runtime, StateError, toExternalStore } from '@ultrabricks/state-lib';
export function createEditableDocument(options) {
    const runtime = options.runtime ?? new Runtime();
    const policy = options.policy;
    let active = true;
    let disposed = false;
    let generation = 0;
    let editing = false;
    let paused = false;
    let requested = false;
    let latest = options.initial;
    const edits = new Map();
    const subscriptions = new Set();
    let flight = null;
    let publishing = false;
    let persisting = false;
    const probe = () => {
        if (runtime.inTransaction)
            throw new StateError('STATE_EDITABLE_BOUNDARY', 'Run document commands outside transactions');
        runtime.assertOperationBoundary();
        if (publishing)
            throw new StateError('STATE_EDITABLE_BOUNDARY', 'Document publication cannot reenter commands');
    };
    probe();
    const unavailable = (error) => !(error instanceof StateError || error instanceof AggregateError || error instanceof TypeError) &&
        (options.persistence?.isStorageFailure?.(error) ??
            (error instanceof DOMException &&
                ['QuotaExceededError', 'SecurityError', 'NotAllowedError'].includes(error.name)));
    let restored = policy.fresh(latest);
    let storageError = false;
    try {
        restored = options.persistence?.restore(latest) ?? restored;
    }
    catch (error) {
        if (!unavailable(error))
            throw error;
        storageError = true;
    }
    const state = runtime.signal(Object.freeze({
        draft: Object.freeze({ ...restored }),
        dirty: policy.dirty(restored),
        busy: false,
        error: null,
        conflict: null,
        storageError,
    }));
    const external = toExternalStore(state);
    const current = () => state.get().draft;
    const valid = (token) => active && !disposed && generation === token;
    const command = () => {
        if (disposed || !active)
            return false;
        probe();
        return true;
    };
    const update = (patch) => runtime.transaction(() => state.set(Object.freeze({ ...state.get(), ...patch })));
    function publish(next, patch = {}) {
        probe();
        const draft = Object.freeze({ ...next });
        const dirty = policy.dirty(draft);
        const failures = [];
        publishing = true;
        try {
            const before = runtime.version;
            try {
                update({ ...patch, draft, dirty, storageError: false });
            }
            catch (error) {
                if (runtime.version === before)
                    throw error;
                failures.push(error);
            }
            // Memory has committed. External storage cannot participate in rollback,
            // even when a setter performs its write and then throws a programmer error.
            persisting = true;
            try {
                options.persistence?.write(draft, dirty);
            }
            catch (error) {
                try {
                    update({ storageError: true });
                }
                catch (observer) {
                    failures.push(observer);
                }
                if (!unavailable(error))
                    failures.push(error);
            }
            finally {
                persisting = false;
            }
        }
        finally {
            publishing = false;
        }
        if (failures.length === 1)
            throw failures[0];
        if (failures.length > 1)
            throw new AggregateError(failures, 'Accepted document publication and persistence failed');
    }
    function observe(incoming) {
        if (!command())
            return;
        latest = policy.merge(latest, incoming);
        if (!state.get().busy) {
            const next = policy.observe(current(), latest, editing);
            if (next !== current())
                publish(next);
        }
    }
    async function sendRequested(token) {
        update({ busy: true });
        while (requested && valid(token)) {
            requested = false;
            const sent = Object.freeze({ ...current() });
            const sentEdits = new Map(edits);
            if (!policy.dirty(sent))
                continue;
            const invalid = policy.validate(sent);
            if (invalid !== null) {
                update({ error: invalid });
                return null;
            }
            let result;
            // Only transport invocation/rejection is classified as writer failure.
            // Policy, publication and observer failures propagate to the caller.
            try {
                result = await options.save(sent, latest);
            }
            catch (error) {
                if (!valid(token))
                    return null;
                const known = policy.failure(error, latest);
                if (!known)
                    throw error;
                latest = known.latest;
                paused = true;
                update({ error: known.error, conflict: known.conflict });
                return null;
            }
            if (!valid(token)) {
                // Revoked authority may not publish into a newer generation, but the
                // writer's stored result is still source data for the next save.
                if (!disposed)
                    latest = policy.merge(latest, result);
                return null;
            }
            const invalidResult = policy.validateResult(sent, result);
            if (invalidResult !== null) {
                paused = true;
                update({ error: invalidResult });
                return null;
            }
            latest = policy.merge(latest, result);
            const changed = new Set([...edits.keys()].filter((key) => edits.get(key) !== sentEdits.get(key)));
            publish(policy.accept(current(), sent, result, latest, editing, changed), { error: null, conflict: null });
        }
        return valid(token) ? latest : null;
    }
    async function drain(token, finish) {
        if (!valid(token)) {
            finish();
            return null;
        }
        let outcome;
        try {
            do {
                outcome = { ok: true, value: await sendRequested(token) };
            } while (outcome.value !== null && requested && valid(token) && !paused);
        }
        catch (error) {
            outcome = { ok: false, error };
        }
        // Retire ownership synchronously after the final request check. Completion
        // observers and later microtasks must never join a drain that cannot send.
        finish();
        if (valid(token)) {
            try {
                update({ busy: false });
            }
            catch (error) {
                if (!outcome.ok)
                    throw new AggregateError([outcome.error, error], 'Document publication and completion observers failed');
                throw error;
            }
        }
        if (!outcome.ok)
            throw outcome.error;
        return outcome.value;
    }
    function commit() {
        if (!command() || paused)
            return Promise.resolve(null);
        requested = true;
        if (flight?.generation === generation)
            return flight.promise;
        const token = generation;
        // Preserve serialization across deactivate/activate while letting the old
        // writer finish independently of its revoked UI publication authority.
        const previous = flight;
        let start = () => { };
        const pending = new Promise((resolve) => {
            start = () => resolve(drain(token, clear));
        });
        const entry = { generation: token, promise: pending };
        flight = entry;
        const clear = () => {
            if (flight === entry)
                flight = null;
        };
        void pending.then(clear, clear);
        // Publish ownership before any policy, observer or writer can reenter.
        if (previous)
            void previous.promise.then(start, start);
        else
            start();
        return pending;
    }
    function flush() {
        if (!command())
            return Promise.resolve(null);
        const next = async () => {
            let result = await commit();
            while (result !== null && active && !disposed && policy.dirty(current()) && !paused)
                result = await commit();
            return result;
        };
        return next();
    }
    function dispose() {
        if (disposed)
            return;
        if (persisting)
            throw new StateError('STATE_EDITABLE_BOUNDARY', 'Cannot dispose during persistence');
        if (options.runtime) {
            try {
                probe();
            }
            catch (error) {
                // A closed borrowed Runtime cannot publish, but local ownership still needs revocation.
                if (!(error instanceof StateError) || error.code !== 'STATE_DISPOSED')
                    throw error;
            }
        }
        else
            runtime.dispose();
        for (const stop of subscriptions)
            stop();
        subscriptions.clear();
        disposed = true;
        active = false;
        generation++;
        requested = false;
        flight = null;
    }
    return Object.freeze({
        subscribe(notify) {
            if (disposed)
                throw new StateError('STATE_EDITABLE_DISPOSED', 'Document controller is disposed');
            const detach = external.subscribe(notify);
            const stop = () => {
                detach();
                subscriptions.delete(stop);
            };
            subscriptions.add(stop);
            return stop;
        },
        getSnapshot() {
            if (disposed)
                throw new StateError('STATE_EDITABLE_DISPOSED', 'Document controller is disposed');
            return external.getSnapshot();
        },
        observe,
        commit,
        flush,
        dispose,
        change(field, value) {
            if (!command() || Object.is(current()[field], value))
                return;
            // Record field intent before notification delivery, including A → B → A.
            // A rejected persistence callback must not consume an edit revision.
            const previous = edits.get(field);
            const version = runtime.version;
            edits.set(field, (previous ?? 0) + 1);
            try {
                publish({ ...current(), [field]: value });
            }
            catch (error) {
                if (runtime.version === version) {
                    if (previous === undefined)
                        edits.delete(field);
                    else
                        edits.set(field, previous);
                }
                throw error;
            }
        },
        beginEdit() {
            if (command())
                editing = true;
        },
        endEdit() {
            if (!command())
                return;
            editing = false;
            if (!state.get().busy) {
                const next = policy.observe(current(), latest, false);
                if (next !== current())
                    publish(next);
            }
        },
        resolveConflict() {
            if (!command())
                return Promise.resolve(null);
            const conflict = state.get().conflict;
            if (conflict === null || state.get().busy)
                return Promise.resolve(null);
            publish(policy.rebase(current(), conflict), { conflict: null, error: null });
            paused = false;
            return commit();
        },
        retry() {
            if (!command() || state.get().conflict !== null)
                return Promise.resolve(null);
            if (state.get().storageError)
                publish(current());
            paused = false;
            return commit();
        },
        discard() {
            if (!command() || state.get().busy)
                return;
            publish(policy.fresh(latest), { conflict: null, error: null });
            paused = false;
        },
        deactivate() {
            if (!command())
                return;
            active = false;
            generation++;
            requested = false;
            const token = generation;
            queueMicrotask(() => {
                if (!active && !disposed && generation === token)
                    dispose();
            });
        },
        activate() {
            if (disposed)
                throw new StateError('STATE_EDITABLE_DISPOSED', 'Document controller is disposed');
            probe();
            if (!active) {
                active = true;
                generation++;
                update({ busy: false });
            }
        },
    });
}
