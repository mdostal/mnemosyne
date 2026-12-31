// parent.mjs — PANT-4799: when a desktop shell starts Mnemosyne, it sets
// MNEMOSYNE_PARENT_PID to its own process id. If the shell crashes or is
// killed nothing tells the server, so the server checks that its parent is
// still there and stops when it is gone. Without MNEMOSYNE_PARENT_PID nothing
// changes.

export const PARENT_PID_ENV = "MNEMOSYNE_PARENT_PID";
export const PARENT_POLL_MS = 250;

/** True while a process with this id exists. Signal 0 checks without sending anything. */
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else, so it is still alive.
    return error?.code === "EPERM";
  }
}

/**
 * Calls `onGone` once when the process named by MNEMOSYNE_PARENT_PID is gone,
 * or when this process was handed to another parent (a crashed shell's
 * children are adopted). Returns a function that stops watching.
 */
export function exitWithParent(
  env,
  onGone,
  { intervalMs = PARENT_POLL_MS, alive = isAlive, ppid = () => process.ppid } = {}
) {
  const raw = env?.[PARENT_PID_ENV]?.trim();
  const parent = raw ? Number(raw) : NaN;
  if (!Number.isInteger(parent) || parent <= 0) return () => {};
  // Only a direct child can notice being adopted; one started through a wrapper relies on the id check.
  const direct = ppid() === parent;
  const timer = setInterval(() => {
    const adopted = direct && ppid() !== parent;
    if (adopted || !alive(parent)) {
      clearInterval(timer);
      onGone();
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
