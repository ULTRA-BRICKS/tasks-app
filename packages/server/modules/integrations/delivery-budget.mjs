// Leave room to persist the provider outcome before the caller's transaction budget expires.
const FINALIZATION_RESERVE_MS = 2000;
const MINIMUM_REQUEST_MS = 1000;
export function providerRequestTimeout(clock, deadline) {
  const available = deadline - clock() - FINALIZATION_RESERVE_MS;
  return available < MINIMUM_REQUEST_MS ? null : Math.floor(Math.min(10000, available));
}
