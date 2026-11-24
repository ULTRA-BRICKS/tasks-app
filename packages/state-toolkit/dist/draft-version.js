export function advanceClock(clock, writer) {
    const next = (clock[writer] ?? 0) + 1;
    if (!Number.isSafeInteger(next))
        throw new Error('Draft version counter exhausted');
    return Object.freeze({ ...clock, [writer]: next });
}
export function followsClock(a, b) {
    let later = false;
    for (const [writer, count] of Object.entries(b)) {
        if ((a[writer] ?? 0) < count)
            return false;
        if ((a[writer] ?? 0) > count)
            later = true;
    }
    return later || Object.keys(a).some((writer) => !Object.hasOwn(b, writer));
}
export function sameClock(a, b) {
    const writers = Object.keys(a);
    return writers.length === Object.keys(b).length && writers.every((writer) => a[writer] === b[writer]);
}
