export function copyIdentity(copy) {
    return copy.value === null ? null : copy.valueVersion;
}
export function receiptIdentity(receipt) {
    return receipt.acknowledgedVersion ?? null;
}
export function receiptFor(copy) {
    return copy.value === null ? {} : { acknowledgedVersion: copy.valueVersion };
}
export function acknowledgesCopy(receipt, copy) {
    return copyIdentity(copy) !== null && receiptIdentity(receipt) === copyIdentity(copy);
}
