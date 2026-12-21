import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";

export interface ExecutableRuntimeIdentity {
  digest: string;
  mode: number;
  size: number;
}

const FILE_PERMISSIONS = 0o7777;
const EXECUTABLE_CHUNK = 1024 * 1024;

export function executableRuntimeMetadata(info: Stats | undefined): Omit<ExecutableRuntimeIdentity, "digest"> | undefined {
  if (!info?.isFile() || !Number.isSafeInteger(info.size) || info.size <= 0) return;
  const mode = info.mode & FILE_PERMISSIONS;
  if ((mode & constants.S_IXUSR) === 0 || mode > 0o777) return;
  return { mode, size: info.size };
}

function executableBytes(file: string, write?: (bytes: Buffer) => void): ExecutableRuntimeIdentity {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = fstatSync(fd);
    const identity = executableRuntimeMetadata(initial);
    if (!identity) throw new Error("compiled runtime must be a nonempty regular executable without special mode bits");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(initial.size, EXECUTABLE_CHUNK));
    for (let offset = 0; offset < initial.size;) {
      const length = readSync(fd, buffer, 0, Math.min(buffer.length, initial.size - offset), offset);
      if (!length) throw new Error("compiled runtime changed during verification");
      const bytes = buffer.subarray(0, length);
      hash.update(bytes);
      write?.(bytes);
      offset += length;
    }
    const named = lstatSync(file);
    if (!named.isFile() || named.dev !== initial.dev || named.ino !== initial.ino || named.size !== initial.size
      || named.mode !== initial.mode || named.mtimeMs !== initial.mtimeMs || named.ctimeMs !== initial.ctimeMs)
      throw new Error("compiled runtime changed during verification");
    return { digest: hash.digest("hex"), ...identity };
  } finally {
    closeSync(fd);
  }
}

export function inspectExecutableRuntime(file: string): ExecutableRuntimeIdentity {
  return executableBytes(file);
}

function requireSameExecutable(actual: ExecutableRuntimeIdentity, expected: ExecutableRuntimeIdentity): ExecutableRuntimeIdentity {
  if (actual.digest !== expected.digest || actual.size !== expected.size || actual.mode !== expected.mode)
    throw new Error("retained compiled runtime mode, size or digest changed; reinstall ahub through asuite and inspect the project runtime record");
  return actual;
}

/** The caller owns the containing cache directory. An existing destination is never replaced. */
export function preserveExecutableRuntime(source: string, destination: string, expected: ExecutableRuntimeIdentity): ExecutableRuntimeIdentity {
  try {
    return requireSameExecutable(inspectExecutableRuntime(destination), expected);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const temporary = join(dirname(destination), `.executable-${randomUUID()}`);
  const output = openSync(temporary, "wx", 0o600);
  try {
    try {
      const copied = executableBytes(source, bytes => {
        for (let offset = 0; offset < bytes.length;) {
          const written = writeSync(output, bytes, offset, bytes.length - offset);
          if (!written) throw new Error("compiled runtime copy could not be written");
          offset += written;
        }
      });
      requireSameExecutable(copied, expected);
      fchmodSync(output, expected.mode);
      fsyncSync(output);
    } finally {
      closeSync(output);
    }
    requireSameExecutable(inspectExecutableRuntime(temporary), expected);
    try {
      linkSync(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return requireSameExecutable(inspectExecutableRuntime(destination), expected);
  } finally {
    unlinkSync(temporary);
  }
}
