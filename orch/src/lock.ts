import { dlopen, FFIType, read, type Pointer } from 'bun:ffi';
import { closeSync, constants, ftruncateSync, openSync, readSync, writeSync } from 'node:fs';
import timers from 'node:timers/promises';

const LOCK_EX = 2;
const LOCK_NB = 4;
const EINTR = 4;
const EWOULDBLOCK = process.platform === 'darwin' ? 35 : 11;

type Libc = {
  readonly flock: (fd: number, operation: number) => number;
  readonly errno: () => number;
};

let cachedLibc: Libc | undefined;

function libc(): Libc {
  if (cachedLibc) return cachedLibc;
  if (process.platform === 'darwin') {
    const lib = dlopen('libSystem.B.dylib', {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    });
    cachedLibc = {
      flock: lib.symbols.flock,
      errno: () => read.i32(lib.symbols.__error() as Pointer, 0),
    };
  } else {
    const lib = dlopen('libc.so.6', {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      __errno_location: { args: [], returns: FFIType.ptr },
    });
    cachedLibc = {
      flock: lib.symbols.flock,
      errno: () => read.i32(lib.symbols.__errno_location() as Pointer, 0),
    };
  }
  return cachedLibc;
}

export function flockNonBlocking(fd: number): 'acquired' | 'held' | number {
  const api = libc();
  for (;;) {
    if (api.flock(fd, LOCK_EX | LOCK_NB) === 0) return 'acquired';
    const err = api.errno();
    if (err === EINTR) continue;
    if (err === EWOULDBLOCK) return 'held';
    return err;
  }
}

// Never unlink a lock file: another caller may already have opened the same
// inode and be waiting on it.
export async function acquireLocks(paths: readonly string[], signal: AbortSignal): Promise<() => void> {
  const fds: number[] = [];
  const release = () => {
    while (fds.length > 0) {
      const fd = fds.pop();
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* closing on exit/release */ }
      }
    }
  };
  try {
    for (const path of paths) {
      signal.throwIfAborted();
      const fd = openSync(path, constants.O_CREAT | constants.O_RDWR, 0o600);
      fds.push(fd);
      let backoff = 1;
      for (;;) {
        const result = flockNonBlocking(fd);
        if (result === 'acquired') break;
        if (result !== 'held') throw new Error(`flock(${path}) failed (errno ${result})`);
        await timers.setTimeout(backoff, undefined, { signal });
        backoff = Math.min(backoff * 2, 10);
      }
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

type TryLockResult =
  | { readonly kind: 'acquired' }
  | { readonly kind: 'held'; readonly holder: string }
  | { readonly kind: 'failed'; readonly reason: string | null };

export function tryLockFd(fd: number, pid: number): TryLockResult {
  const result = flockNonBlocking(fd);
  if (result === 'acquired') {
    ftruncateSync(fd, 0);
    writeSync(fd, Buffer.from(String(pid)));
    return { kind: 'acquired' };
  }
  if (result === 'held') {
    const buf = Buffer.allocUnsafe(4096);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    const holder = buf.subarray(0, bytes).toString('utf8').trim() || 'unknown';
    return { kind: 'held', holder };
  }
  return { kind: 'failed', reason: `errno ${result}` };
}
