/**
 * @file Synchronous publication authority for operations (HYP-1507/HYP-1536).
 * Framework-neutral; async execution remains owned by latestTask or the writer.
 * Exported in the unpublished toolkit package; no renderer or writer is implied.
 * Dispose this scope before its Runtime. Gates authorize synchronous invocation,
 * not arbitrary code, remote rollback, or work already started by a callback.
 */
import { type Runtime } from '@ultrabricks/state-lib';
export type OperationLane = string | symbol;
export type RevocationReason = 'superseded' | 'scope-changed' | 'scope-disposed' | 'cancelled' | 'finished';
type Sync<T> = T extends PromiseLike<unknown> ? never : T;
export type GateResult<T> = {
    readonly status: 'applied';
    readonly value: T;
} | {
    readonly status: 'dropped';
    readonly reason: RevocationReason;
};
export type OperationEventKind = 'begin' | 'revoke' | 'advance' | 'dispose' | 'commit' | 'notify' | 'drop-commit' | 'drop-notify' | 'commit-failed' | 'notify-failed';
export interface OperationEvent {
    readonly sequence: number;
    readonly generation: number;
    readonly operationId: number | null;
    readonly kind: OperationEventKind;
    readonly reason?: RevocationReason;
    readonly published?: boolean;
}
export interface OperationDiagnostics {
    readonly generation: number;
    readonly disposed: boolean;
    readonly activeOperations: number;
    readonly droppedEvents: number;
    readonly trace: readonly OperationEvent[];
}
export interface OperationLease {
    readonly id: number;
    readonly generation: number;
    /** Advisory snapshot; use a gate again after every await. */
    readonly current: boolean;
    /** Same live context, even after supersession/finish; reconciliation only, not publication authority. */
    readonly inScope: boolean;
    commit<T>(fn: () => T & Sync<T>): GateResult<T>;
    notify<T>(fn: () => T & Sync<T>): GateResult<T>;
    /** Bind once; every later invocation independently checks feedback authority. */
    bind<Args extends unknown[], T>(fn: (...args: Args) => T & Sync<T>): (...args: Args) => GateResult<T>;
    finish(): void;
    cancel(): void;
}
export interface OperationScope {
    begin(lane: OperationLane): OperationLease;
    /** Revoke one lane as soon as new intent is queued; keep context membership. */
    supersede(lane: OperationLane): void;
    advance(): void;
    dispose(): void;
    diagnostics(): OperationDiagnostics;
}
/** UI feedback authority only: no atomic state-write capability is exposed. */
export type FeedbackLease = Omit<OperationLease, 'commit'>;
export type FeedbackScope = Omit<OperationScope, 'begin'> & {
    begin(lane: OperationLane): FeedbackLease;
};
export interface OperationScopeOptions {
    readonly traceCapacity?: number;
}
export declare function createOperationScope(runtime: Runtime, options?: OperationScopeOptions): OperationScope;
/**
 * Feedback-only consumers do not allocate or bundle a reactive Runtime.
 * The common pure-computation guard still applies. External writes remain
 * the callback owner's responsibility; this scope never promises rollback.
 */
export declare function createFeedbackScope(options?: OperationScopeOptions): FeedbackScope;
export {};
