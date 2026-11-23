/**
 * @file Synchronous publication authority for operations (HYP-1507/HYP-1536).
 * Framework-neutral; async execution remains owned by latestTask or the writer.
 * Exported in the unpublished toolkit package; no renderer or writer is implied.
 * Dispose this scope before its Runtime. Gates authorize synchronous invocation,
 * not arbitrary code, remote rollback, or work already started by a callback.
 */
import { assertSideEffectsAllowed, StateError } from '@ultrabricks/state-lib';
export function createOperationScope(runtime, options = {}) {
    if (runtime === undefined || runtime === null)
        throw new TypeError('An operation scope requires a Runtime');
    return createAuthorityScope(runtime, options);
}
/**
 * Feedback-only consumers do not allocate or bundle a reactive Runtime.
 * The common pure-computation guard still applies. External writes remain
 * the callback owner's responsibility; this scope never promises rollback.
 */
export function createFeedbackScope(options = {}) {
    return createAuthorityScope(undefined, options);
}
function createAuthorityScope(runtime, options) {
    // Only absence selects the default: null from a JavaScript caller is invalid.
    const requestedCapacity = options.traceCapacity;
    const capacity = requestedCapacity === undefined ? 0 : requestedCapacity;
    if (!Number.isInteger(capacity) || capacity < 0 || capacity > 4096) {
        throw new RangeError('traceCapacity must be an integer from 0 to 4096');
    }
    const active = new Map();
    const events = [];
    let generation = 0;
    let nextId = 0;
    let sequence = 0;
    let droppedEvents = 0;
    let disposed = false;
    // Check the same phase restrictions without allocating an empty transaction.
    // Real operation commits still publish through runtime.transaction below.
    const probe = runtime === undefined ? assertSideEffectsAllowed : () => runtime.assertOperationBoundary();
    const assertLive = () => {
        if (disposed)
            throw new StateError('STATE_OPERATION_DISPOSED', 'The operation scope was disposed');
    };
    const record = (kind, ticket, reason, published) => {
        if (capacity === 0)
            return;
        events.push(Object.freeze({
            sequence: ++sequence,
            generation: ticket?.generation ?? generation,
            operationId: ticket?.id ?? null,
            kind,
            ...(reason === undefined ? {} : { reason }),
            ...(published === undefined ? {} : { published }),
        }));
        if (events.length > capacity) {
            events.shift();
            droppedEvents++;
        }
    };
    const revoke = (ticket, reason) => {
        if (ticket.reason !== undefined)
            return;
        ticket.reason = reason;
        if (active.get(ticket.lane) === ticket)
            active.delete(ticket.lane);
        record('revoke', ticket, reason);
    };
    probe();
    return Object.freeze({
        begin(lane) {
            assertLive();
            probe();
            if (typeof lane !== 'string' && typeof lane !== 'symbol') {
                throw new TypeError('Operation lane must be a string or symbol');
            }
            const previous = active.get(lane);
            if (previous)
                revoke(previous, 'superseded');
            const ticket = { id: ++nextId, generation, lane };
            active.set(lane, ticket);
            record('begin', ticket);
            const gate = (kind, fn) => {
                try {
                    probe();
                }
                catch (error) {
                    // Ordered teardown already revoked this lease. Do not manufacture a
                    // late error or mutate trace when the Runtime can no longer probe purity.
                    if (ticket.reason !== undefined &&
                        error instanceof StateError &&
                        (error.code === 'STATE_DISPOSED' ||
                            error.code === 'STATE_IMPURE_DERIVE' ||
                            error.code === 'STATE_REENTRANT_WRITE' ||
                            error.code === 'STATE_OPERATION_BOUNDARY')) {
                        // A revoked call has no work left to perform. In a forbidden phase
                        // even trace recording is a side effect, so return a read-only drop.
                        // Live leases still propagate every Runtime boundary refusal.
                        return { status: 'dropped', reason: ticket.reason };
                    }
                    throw error;
                }
                if (ticket.reason !== undefined) {
                    record(kind === 'commit' ? 'drop-commit' : 'drop-notify', ticket, ticket.reason);
                    return { status: 'dropped', reason: ticket.reason };
                }
                const before = runtime?.version;
                try {
                    const value = kind === 'commit' && runtime !== undefined ? runtime.transaction(fn) : fn();
                    if (kind === 'notify' &&
                        value !== null &&
                        (typeof value === 'object' || typeof value === 'function') &&
                        'then' in value) {
                        const then = value.then;
                        if (typeof then === 'function') {
                            // Cache the method: a lazy then getter is itself an effect. Drain
                            // exactly once in a microtask with the original receiver.
                            void new Promise((resolve, reject) => {
                                queueMicrotask(() => {
                                    try {
                                        Reflect.apply(then, value, [resolve, reject]);
                                    }
                                    catch (error) {
                                        reject(error);
                                    }
                                });
                            }).catch(() => { });
                            throw new StateError('STATE_ASYNC_FEEDBACK', 'Feedback must be synchronous; gate again after awaiting work');
                        }
                    }
                    record(kind, ticket);
                    return { status: 'applied', value };
                }
                catch (error) {
                    // The callback itself may throw NotificationError before publication.
                    // Record this Runtime's publication fact, not the exception's class.
                    record(kind === 'commit' ? 'commit-failed' : 'notify-failed', ticket, undefined, kind === 'commit' ? runtime?.version !== before : undefined);
                    throw error;
                }
            };
            const end = (reason) => {
                if (ticket.reason !== undefined)
                    return;
                probe();
                revoke(ticket, reason);
            };
            const lease = {
                id: ticket.id,
                generation: ticket.generation,
                get current() {
                    return ticket.reason === undefined;
                },
                get inScope() {
                    return !disposed && ticket.generation === generation;
                },
                notify: (fn) => gate('notify', fn),
                bind: (fn) => (...args) => gate('notify', () => fn(...args)),
                finish: () => end('finished'),
                cancel: () => end('cancelled'),
            };
            // Build the accessor-bearing lease once: spreading it would snapshot its
            // live getters. Only the full capability receives the transaction method.
            if (runtime !== undefined) {
                return Object.freeze(Object.assign(lease, {
                    commit: (fn) => gate('commit', fn),
                }));
            }
            return Object.freeze(lease);
        },
        supersede(lane) {
            assertLive();
            probe();
            if (typeof lane !== 'string' && typeof lane !== 'symbol') {
                throw new TypeError('Operation lane must be a string or symbol');
            }
            const ticket = active.get(lane);
            if (ticket)
                revoke(ticket, 'superseded');
        },
        advance() {
            assertLive();
            probe();
            for (const ticket of active.values())
                revoke(ticket, 'scope-changed');
            generation++;
            record('advance');
        },
        dispose() {
            if (disposed)
                return;
            probe();
            disposed = true;
            for (const ticket of active.values())
                revoke(ticket, 'scope-disposed');
            record('dispose');
        },
        diagnostics: () => Object.freeze({
            generation,
            disposed,
            activeOperations: active.size,
            droppedEvents,
            trace: Object.freeze([...events]),
        }),
    });
}
