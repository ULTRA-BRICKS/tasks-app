/**
 * @file A fixed-schema UI field set on the existing reactive kernel (UB-113).
 * Values follow Runtime's caller-owned immutable-update convention. No global
 * registry, timers or I/O: views own observers only while subscribed. React
 * releases those subscriptions; unreachable field sets can be garbage collected.
 * Imperative owners may dispose explicitly. This is not a persistence/draft API.
 */
import { type ExternalStore } from '@ultrabricks/state-lib';
export interface Field<T> extends ExternalStore<T> {
    /** React-style dispatch: wrap a function-valued T in an updater. */
    set(value: T | ((previous: T) => T)): void;
}
export interface FieldSource<S extends object> {
    select<K extends keyof S>(keys: readonly K[]): ExternalStore<Readonly<Pick<S, K>>>;
}
export interface FieldSet<S extends object> extends FieldSource<S> {
    readonly fields: {
        readonly [K in keyof S]: Field<S[K]>;
    };
    assign(patch: Partial<S>): void;
    reset(): void;
    dispose(): void;
}
export declare function createFieldSet<S extends object>(initial: S): FieldSet<S>;
