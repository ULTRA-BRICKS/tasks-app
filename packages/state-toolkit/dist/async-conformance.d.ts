import { Runtime } from '@ultrabricks/state-lib';
import type { AsyncResourceOptions } from './async-resource.js';
/** Minimal assertion surface so the scenarios run under node:test, bun test,
 * or a future browser harness without importing node:assert in this module. */
export interface ConformanceAssert {
    equal(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): void;
    throws(fn: () => unknown, expected?: RegExp, message?: string): void;
    rejects(prone: Promise<unknown>, expected?: RegExp, message?: string): Promise<void>;
}
export type ConformanceFactory = <Input, Result>(runtime: Runtime, options: AsyncResourceOptions<Input, Result>) => {
    getSnapshot(): {
        status: string;
        data?: unknown;
        error?: unknown;
    };
    subscribe(listener: () => void): () => void;
    run(input: Input): Promise<unknown>;
    retry(): Promise<unknown>;
    cancel(): void;
    dispose(): void;
};
export interface ConformanceScenario {
    id: string;
    title: string;
    requirement: string;
}
export declare const CONFORMANCE_SCENARIOS: ConformanceScenario[];
/** Shared invariant scenarios. Future renderer and source adapters reuse these
 * by supplying their own factory over the same headless contract; this pilot
 * runs them against createAsyncResource directly. */
export declare function runConformanceScenario(id: string, create: ConformanceFactory, runtime: Runtime, check: ConformanceAssert): Promise<void>;
export declare function runFullConformance(runtime: Runtime, check: ConformanceAssert): Promise<void>;
export declare function checkExhaustiveMatch(check: ConformanceAssert): void;
export declare function checkCommittedErrorDistinct(check: ConformanceAssert): Promise<void>;
