import type { AsyncSnapshot } from './async-resource.js';
export interface AsyncStateHandlers<Result, Return> {
    idle: (snapshot: Extract<AsyncSnapshot<Result>, {
        status: 'idle';
    }>) => Return;
    loading: (snapshot: Extract<AsyncSnapshot<Result>, {
        status: 'loading';
    }>) => Return;
    success: (snapshot: Extract<AsyncSnapshot<Result>, {
        status: 'success';
    }>) => Return;
    empty: (snapshot: Extract<AsyncSnapshot<Result>, {
        status: 'empty';
    }>) => Return;
    error: (snapshot: Extract<AsyncSnapshot<Result>, {
        status: 'error';
    }>) => Return;
    cancelled: (snapshot: Extract<AsyncSnapshot<Result>, {
        status: 'cancelled';
    }>) => Return;
}
/** Exhaustive, framework-neutral dispatch over an async snapshot. Every case is
 * required by the types and validated at runtime before dispatch, so an
 * incomplete handler table fails loudly instead of rendering nothing. Pure:
 * handlers receive the narrowed snapshot and must start no network work.
 * Error payloads are `unknown`: narrow them with `instanceof` in the handler. */
export declare function matchAsyncState<Result, Return>(snapshot: AsyncSnapshot<Result>, handlers: AsyncStateHandlers<Result, Return>): Return;
