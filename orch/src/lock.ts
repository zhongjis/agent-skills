import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

// Never unlink a lock file: another caller may already have opened the same
// inode and be waiting on it.
export const FLOCK_HELPER = String.raw`
import fcntl, os, sys

if sys.argv[1] == 'hold':
    import threading

    def watch_parent() -> None:
        while os.read(0, 4096):
            pass
        os._exit(0)

    watcher = threading.Thread(target=watch_parent, daemon=True)
    watcher.start()
    locks = [os.open(path, os.O_CREAT | os.O_RDWR, 0o600) for path in sys.argv[2:]]
    for lock in locks:
        fcntl.flock(lock, fcntl.LOCK_EX)
    print('ready', flush=True)
    watcher.join()
else:  # try
    try:
        fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print(os.read(3, 4096).decode().strip() or 'unknown')
        sys.exit(2)
    os.ftruncate(3, 0)
    os.write(3, sys.argv[2].encode())
`;

export function spawnHoldHelper(paths: readonly string[]): ChildProcessWithoutNullStreams {
  return spawn('python3', ['-I', '-c', FLOCK_HELPER, 'hold', ...paths], { detached: true });
}

type TryLockResult =
  | { readonly kind: 'acquired' }
  | { readonly kind: 'held'; readonly holder: string }
  | { readonly kind: 'failed'; readonly reason: string | null };

// flock is attached to the open file description. The helper locks inherited fd 3,
// then exits; the caller's original fd keeps that same inode locked until close or exit.
export function tryLockFd(fd: number, pid: number): TryLockResult {
  const result = spawnSync('python3', ['-I', '-c', FLOCK_HELPER, 'try', String(pid)], {
    stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status === 0) return { kind: 'acquired' };
  if (result.status === 2) return { kind: 'held', holder: result.stdout.trim() };
  return { kind: 'failed', reason: result.stderr.trim() || result.signal };
}
