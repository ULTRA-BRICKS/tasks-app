/**
 * @file A fixed-schema UI field set on the existing reactive kernel (UB-113).
 * Values follow Runtime's caller-owned immutable-update convention. No global
 * registry, timers or I/O: views own observers only while subscribed. React
 * releases those subscriptions; unreachable field sets can be garbage collected.
 * Imperative owners may dispose explicitly. This is not a persistence/draft API.
 */
import { Runtime } from '@ultrabricks/state-lib';
export function createFieldSet(initial) {
    const runtime = new Runtime();
    // Each own key is constructed exactly once with the corresponding S[K].
    const keys = Reflect.ownKeys(initial);
    const defaults = Object.fromEntries(keys.map((key) => [key, initial[key]]));
    const fields = Object.create(null);
    const add = (key) => {
        const signal = runtime.signal(defaults[key]);
        fields[key] = Object.freeze({
            getSnapshot: signal.get,
            subscribe: (notify) => signal.subscribe(() => notify()),
            set: (value) => {
                if (typeof value === 'function')
                    signal.update(value);
                else
                    signal.set(value);
            },
        });
    };
    for (const key of keys)
        add(key);
    Object.freeze(fields);
    const check = (key) => {
        if (!Object.hasOwn(fields, key))
            throw new TypeError(`Unknown field: ${String(key)}`);
    };
    const assign = (patch) => runtime.transaction(() => {
        const changed = Reflect.ownKeys(patch);
        for (const key of changed)
            check(key);
        for (const key of changed) {
            // A function in a patch is a value, not an updater instruction.
            const value = patch[key];
            fields[key].set(() => value);
        }
    });
    return Object.freeze({
        fields,
        assign,
        reset: () => assign(defaults),
        dispose: () => runtime.dispose(),
        select(requested) {
            const selected = [...new Set(requested)];
            selected.forEach(check);
            let snapshot;
            const getSnapshot = () => {
                // Always read every field, even on a cache hit: Runtime.watch must track
                // the complete dependency set on each evaluation, not just changed keys.
                const values = selected.map((key) => fields[key].getSnapshot());
                if (!snapshot || selected.some((key, i) => !Object.is(snapshot?.[key], values[i]))) {
                    snapshot = Object.freeze(Object.fromEntries(selected.map((key, i) => [key, values[i]])));
                }
                return snapshot;
            };
            return Object.freeze({
                getSnapshot,
                subscribe: (notify) => runtime.watch(() => ({ value: getSnapshot() }), notify, (left, right) => Object.is(left.value, right.value)),
            });
        },
    });
}
