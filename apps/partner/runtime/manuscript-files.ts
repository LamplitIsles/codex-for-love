import { join } from 'node:path';
import { closeSync, fstatSync, readlinkSync } from 'node:fs';
import koffi from 'koffi';
import { createHash } from 'node:crypto';

export class ManuscriptError extends Error {
  status: number;
  staleLocation: boolean;
  constructor(status: number, staleLocation = false) {
    super('Manuscripts unavailable');
    this.status = status;
    this.staleLocation = staleLocation;
  }
}

export function digest(scope: string, bytes: Buffer) {
  return createHash('sha256').update(scope).update('\0').update(bytes).digest('base64url');
}

// Linux x86-64 ABI. O_PATH pins even a substituted special file without opening
// it for I/O. Only reopen a verified regular file via its own descriptor.
const O_PATH = 0x200000n, NO_SYMLINKS = 4n, BENEATH = 8n, NO_XDEV = 1n;
const AT_FDCWD = -100, AT_EMPTY_PATH = 0x1000;
const rootHow = new BigUint64Array([O_PATH, 0n, NO_SYMLINKS]);
const childHow = new BigUint64Array([O_PATH, 0n, NO_SYMLINKS | BENEATH | NO_XDEV]);

function linux() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new ManuscriptError(503);
  const libc = koffi.load(null);
  return {
    syscall: libc.func('long syscall(long, ...)'),
    handle: libc.func('int name_to_handle_at(int, const char *, void *, void *, int)'),
  };
}
let native: ReturnType<typeof linux> | undefined;

// Never use inode and timestamps alone. Rapid delete/recreate can repeat both.
// Mount IDs are transient, so keep them out of the durable identity.
function generation(fd: number) {
  const handle = Buffer.alloc(8 + 128);
  handle.writeUInt32LE(128);
  if (native!.handle(fd, '', handle, Buffer.alloc(4), AT_EMPTY_PATH) !== 0
    || !handle.readUInt32LE() || handle.readUInt32LE() > 128) throw new ManuscriptError(503);
  return handle;
}

export const manuscriptIdentity = { generation };

export function pin(workspace: string, root?: number, path?: string, directory = true) {
  native ??= linux();
  const how = path ? childHow : rootHow;
  const fd = native.syscall(437 /* openat2 */, 'int', root ?? AT_FDCWD, 'str', path ?? workspace,
    'void *', how, 'size_t', how.byteLength) as number;
  if (fd < 0) {
    const errno = koffi.errno();
    const { ELOOP, EXDEV, ENOENT, ENOTDIR } = koffi.os.errno;
    throw new ManuscriptError(errno === ELOOP || errno === EXDEV ? 403 : 503, errno === ENOENT || errno === ENOTDIR);
  }
  try {
    const proc = `/proc/self/fd/${fd}`;
    const expected = path ? join(workspace, path) : workspace;
    const stat = fstatSync(fd, { bigint: true });
    if (!readlinkSync(proc, { encoding: 'buffer' }).equals(Buffer.from(expected))) throw new ManuscriptError(403);
    if (!directory && stat.isDirectory()) throw new ManuscriptError(403, true);
    if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) throw new ManuscriptError(403);
    const key = digest(String(stat.birthtimeNs), manuscriptIdentity.generation(fd));
    return { fd, proc, key, size: stat.size, stamp: `${key}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`,
      close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function inspect(...args: Parameters<typeof pin>) {
  const file = pin(...args);
  try { return { key: file.key, stamp: file.stamp }; }
  finally { file.close(); }
}

// Observe a directory while its descriptor is still pinned. Missing paths,
// links and wrong types are definitive. I/O or handle failures are not.
export function directoryAccess(workspace: string, fd: number, observe?: (path: string, key?: string) => void) {
  const absent = (error: unknown) => error instanceof ManuscriptError && (error.staleLocation || error.status === 403);
  function open(path: string) {
    let directory;
    try { directory = pin(workspace, fd, path); }
    catch (error) {
      if (absent(error)) observe?.(path);
      throw error;
    }
    try {
      observe?.(path, directory.key);
      return directory;
    } catch (error) { directory.close(); throw error; }
  }
  function stat(path: string) {
    const directory = open(path);
    try { return { key: directory.key, stamp: directory.stamp }; }
    finally { directory.close(); }
  }
  function key(path: string) {
    try { return stat(path).key; }
    catch (error) { if (!absent(error)) throw error; }
  }
  return { open, stat, key };
}
export type DirectoryAccess = ReturnType<typeof directoryAccess>;
