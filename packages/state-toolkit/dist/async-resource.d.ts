import { type LatestOutcome, type Runtime } from '@ultrabricks/state-lib';
export type AsyncStatus = 'idle' | 'loading' | 'success' | 'empty' | 'error' | 'cancelled';
export type AsyncSnapshot<Result> = {
    readonly status: 'idle';
} | {
    readonly status: 'loading';
    readonly data: Result | undefined;
    readonly hasData: boolean;
} | {
    readonly status: 'success';
    readonly data: Result;
} | {
    readonly status: 'empty';
    readonly data: Result;
} | {
    readonly status: 'error';
    readonly error: unknown;
    readonly data: Result | undefined;
    readonly hasData: boolean;
} | {
    readonly status: 'cancelled';
    readonly data: Result | undefined;
    readonly hasData: boolean;
};
export interface AsyncResourceOptions<Input, Result> {
    load: (input: Input, signal: AbortSignal) => Result | PromiseLike<Result>;
    isEmpty?: (value: Result, input: Input) => boolean;
}
export interface AsyncResource<Input, Result> {
    getSnapshot(): AsyncSnapshot<Result>;
    subscribe(listener: () => void): () => void;
    run(input: Input): Promise<LatestOutcome>;
    retry(): Promise<LatestOutcome>;
    cancel(): void;
    dispose(): void;
    readonly lastInput: Input | undefined;
}
/** Framework-neutral request state on the current public Runtime/latestTask surface.
 * Cancellation, latest-wins ownership and kernel boundary probes come from
 * `latestTask`; this module adds only the discriminated snapshot, refresh/empty
 * policy and retry/dispose ownership. No retry, dedupe, cache or mutation logic.
 *
 * Failure payloads stay `unknown`: callers narrow with `instanceof` instead of
 * declaring a payload type no runtime normalizer enforces. State records are
 * frozen shallowly: the discriminated record is immutable, caller-owned result
 * payloads are not deep-frozen. */
export declare function createAsyncResource<Input, Result>(runtime: Runtime, options: AsyncResourceOptions<Input, Result>): AsyncResource<Input, Result>;
