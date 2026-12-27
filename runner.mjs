// Single-runner lock per agent: overlapping cron open/close/restart
// runs must never trade concurrently. Lockfile holds pid + start time.
// A stale lock is only broken when its pid is provably dead; a live
// holder always wins and the second runner exits HOLD.
import {
  openSync, writeSync, closeSync, readFileSync, unlinkSync, existsSync,
} from 'node:fs';

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; } // exists, not ours
}

export function acquireLock(lockPath, { pid = process.pid, now = Date.now() } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, JSON.stringify({ pid, started_at: new Date(now).toISOString() }));
      closeSync(fd);
      return {
        ok: true,
        release() {
          try {
            const cur = JSON.parse(readFileSync(lockPath, 'utf8'));
            if (cur.pid === pid) unlinkSync(lockPath);
          } catch { /* already gone */ }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let holder = null;
      try { holder = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { holder = null; }
      if (holder && pidAlive(holder.pid) && holder.pid !== pid) {
        return { ok: false, holder, release() {} };
      }
      // Dead pid or unreadable lock: break it once and retry.
      try { unlinkSync(lockPath); } catch { /* raced removal */ }
    }
  }
  return { ok: false, holder: null, release() {} };
}

export function lockExists(lockPath) {
  return existsSync(lockPath);
}
