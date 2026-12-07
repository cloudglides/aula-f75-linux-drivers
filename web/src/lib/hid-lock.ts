/**
 * One FIFO queue per HID device.
 *
 * Wired reads are SET-then-GET (docs/PROTOCOL.md): the GET only returns config
 * data when the SET right before it was the read request. Any other SET that
 * lands in between (a direct-mode heartbeat, a second operation's request)
 * changes what the GET returns, and a read-modify-write then writes that
 * wrong data back over the config region. So every multi-step exchange
 * (read, read-modify-write, frame burst) runs inside `runExclusive`.
 *
 * Exported I/O primitives in f75.ts / direct-mode.ts / wireless-mode.ts do
 * NOT lock: the caller holds the lock around the whole exchange. The lock is
 * not re-entrant, so never call `runExclusive` from inside a locked section
 * for the same device.
 */

interface QueueState {
  tail: Promise<void>;
  pending: number;
}

const queues = new WeakMap<HIDDevice, QueueState>();
const noop = () => {};

function stateFor(device: HIDDevice): QueueState {
  let s = queues.get(device);
  if (!s) {
    s = { tail: Promise.resolve(), pending: 0 };
    queues.set(device, s);
  }
  return s;
}

/** Run `fn` after every exchange queued before it on `device` has settled. */
export function runExclusive<T>(device: HIDDevice, fn: () => Promise<T>): Promise<T> {
  const s = stateFor(device);
  s.pending++;
  const result = s.tail.then(async () => {
    try {
      return await fn();
    } finally {
      s.pending--;
    }
  });
  s.tail = result.then(noop, noop);
  return result;
}

/** True while an exchange is running or queued on `device`. */
export function isDeviceBusy(device: HIDDevice): boolean {
  return (queues.get(device)?.pending ?? 0) > 0;
}

/**
 * Run `fn` only if the device is idle; returns null (and does nothing) when
 * something else holds or waits for the lock. For periodic frames (direct-mode
 * heartbeat, animation stream) where skipping one beat beats queueing a
 * backlog behind a long operation.
 */
export function tryRunExclusive<T>(device: HIDDevice, fn: () => Promise<T>): Promise<T> | null {
  if (isDeviceBusy(device)) return null;
  return runExclusive(device, fn);
}

/**
 * Forget the queue for a device that went away. An exchange that is still
 * pending on the old handle keeps its own state; new exchanges start fresh
 * instead of waiting behind it.
 */
export function resetDeviceQueue(device: HIDDevice): void {
  queues.delete(device);
}
