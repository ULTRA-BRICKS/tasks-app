/** @file Exact submitted-copy identities; bodies never participate in new receipts. */
export type DraftCopy = {
    readonly value: string | null;
    readonly valueVersion: string;
};
export type DraftReceipt = {
    readonly acknowledgedVersion?: string;
};
export declare function copyIdentity(copy: DraftCopy): string | null;
export declare function receiptIdentity(receipt: DraftReceipt): string | null;
export declare function receiptFor(copy: DraftCopy): DraftReceipt;
export declare function acknowledgesCopy(receipt: DraftReceipt, copy: DraftCopy): boolean;
