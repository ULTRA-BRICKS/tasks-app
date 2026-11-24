/** @file Causal copy clocks, extracted from the Tasks recovery protocol. */
export type DraftClock = Readonly<Record<string, number>>;
export declare function advanceClock(clock: DraftClock, writer: string): DraftClock;
export declare function followsClock(a: DraftClock, b: DraftClock): boolean;
export declare function sameClock(a: DraftClock, b: DraftClock): boolean;
