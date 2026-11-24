/**
 * @file Framework-neutral editable document owner, reached by editor adapters.
 * Policy owns reconciliation and validation; the supplied writer owns external
 * outcomes. Commands are synchronous at Runtime boundaries. UI revocation does
 * not cancel writes, and replay never starts a parallel writer.
 */
import { Runtime } from '@ultrabricks/state-lib';
export interface EditableSnapshot<D, C, E> {
    readonly draft: Readonly<D>;
    readonly dirty: boolean;
    readonly busy: boolean;
    readonly error: E | null;
    readonly conflict: C | null;
    readonly storageError: boolean;
}
export interface EditablePolicy<D, S, C, E> {
    fresh(source: S): D;
    dirty(draft: D): boolean;
    merge(latest: S, incoming: S): S;
    observe(draft: D, source: S, editing: boolean): D;
    accept(current: D, sent: D, result: S, latest: S, editing: boolean, changed: ReadonlySet<keyof D>): D;
    validate(draft: D): E | null;
    validateResult(sent: D, result: S): E | null;
    /** Return undefined to propagate an unclassified writer failure unchanged. */
    failure(error: unknown, latest: S): {
        error: E;
        latest: S;
        conflict: C | null;
    } | undefined;
    rebase(draft: D, conflict: C): D;
}
export interface EditableDocumentOptions<D extends object, S, C, E> {
    /** Borrowed when supplied: the caller retains Runtime disposal ownership. */
    runtime?: Runtime;
    initial: S;
    policy: EditablePolicy<D, S, C, E>;
    save(sent: D, latest: S): PromiseLike<S>;
    /** Opt-in persistence; callbacks run synchronously and must not reenter commands. */
    persistence?: {
        restore(source: S): D;
        write(draft: D, dirty: boolean): void;
        isStorageFailure?(error: unknown): boolean;
    };
}
export declare function createEditableDocument<D extends object, S, C = never, E = string>(options: EditableDocumentOptions<D, S, C, E>): Readonly<{
    subscribe(notify: () => void): () => void;
    getSnapshot(): EditableSnapshot<D, C, E>;
    observe: (incoming: S) => void;
    commit: () => Promise<S | null>;
    flush: () => Promise<S | null>;
    dispose: () => void;
    change<K extends keyof D>(field: K, value: D[K]): void;
    beginEdit(): void;
    endEdit(): void;
    resolveConflict(): Promise<S | null>;
    retry(): Promise<S | null>;
    discard(): void;
    deactivate(): void;
    activate(): void;
}>;
