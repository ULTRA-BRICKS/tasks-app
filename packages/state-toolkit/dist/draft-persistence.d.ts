/**
 * @file Opt-in draft recovery projection, reached by a caller's editor storage adapter.
 * Borrows one Runtime; ports and account policy are per instance, never ambient globals.
 * Per-writer slots preserve concurrent text; immutable receipts name exact revisions.
 * Storage is synchronous, fallible and NOT a multi-key transaction: crashes/quota can
 * leave only memory/session copies. No CAS, remote rollback, or blind garbage collection.
 */
import { type Runtime } from '@ultrabricks/state-lib';
import { type DraftClock } from './draft-version.js';
export interface DraftStorage {
    readonly length: number;
    key(index: number): string | null;
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}
export interface DraftStorageEvent {
    readonly key: string | null;
    readonly newValue: string | null;
}
export interface DraftPersistencePorts {
    readonly local: () => DraftStorage;
    readonly session: () => DraftStorage;
    readonly subscribe: (listener: (event: DraftStorageEvent) => void) => () => void;
    readonly now: () => number;
    /** Must return globally unique, nonempty IDs for writers, revisions and receipts. */
    readonly uuid: () => string;
    readonly path: () => string;
}
export interface RecoveryDraft {
    readonly schema: 1;
    readonly namespace: string;
    readonly key: string;
    readonly value: string | null;
    readonly valueVersion: string;
    readonly writer: string;
    readonly clock: DraftClock;
    readonly updatedAt: number;
    readonly path: string;
    readonly acknowledgedVersion?: string;
}
export type DraftWarningStatus = 'memory-only' | 'session-only' | 'unreadable' | 'unknown-format';
export interface DraftWarning {
    readonly key: string;
    readonly status: DraftWarningStatus;
}
export interface DraftPersistenceOptions<O> {
    readonly namespace: string;
    readonly owner: O;
    /** Both key allowlist and owner validation; sensitive fields must never pass this policy. */
    readonly owns: (key: string, owner: O) => boolean;
    readonly ports: DraftPersistencePorts;
    readonly isStorageFailure?: (error: unknown) => boolean;
}
export interface DraftPersistence<O> {
    hasRecord(key: string): boolean;
    /** Explicit validated conversion boundary; the application owns legacy decoding. */
    importCopy(item: RecoveryDraft): boolean;
    getItem(key: string): string | null;
    capture(key: string): RecoveryDraft | null;
    acknowledge(submitted: RecoveryDraft): void;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
    retry(key: string): void;
    list(owner: O, includeAcknowledged?: boolean): readonly RecoveryDraft[];
    warnings(owner: O): readonly DraftWarning[];
    hasLocalCopies(owner: O): boolean;
    removeLocalCopies(owner: O): void;
    /** Explicitly promotes accepted session envelopes, never arbitrary legacy text. */
    migrate(owner: O): void;
    restore(item: RecoveryDraft, owner: O): void;
    subscribe(listener: () => void): () => void;
    getSnapshot(): number;
    connect(): () => void;
    dispose(): void;
}
export declare function createDraftPersistence<O>(runtime: Runtime, options: DraftPersistenceOptions<O>): DraftPersistence<O>;
