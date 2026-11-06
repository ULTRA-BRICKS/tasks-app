/** Makes a silent Linear writer observable without logging on every two-second worker tick.
 * A line is emitted when the reason changes and then at most once per interval while it persists.
 * Only the stable reason code is logged: never configuration values or credentials.
 */
export function inactiveWriterReporter({ log, clock = Date.now, intervalMs = 10 * 60 * 1000 }) {
  let last = null;
  return (tick) => {
    if (!tick) return;
    if (tick.status !== 'inactive') {
      last = null;
      return;
    }
    const time = clock();
    if (last && last.reason === tick.reason && time - last.time < intervalMs) return;
    last = { reason: tick.reason, time };
    log(JSON.stringify({ event: 'linear-worker-inactive', reason: tick.reason }));
  };
}
