import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const system32 = (exe: string) =>
  join(process.env.SystemRoot || "C:\\Windows", "System32", exe);

/** SID from `whoami /user /fo csv /nh`. Local and domain accounts use S-1-5-…,
 * Microsoft Entra ID (Azure AD) sign-ins use S-1-12-1-…. */
export function parseUserSid(output: string) {
  return output.match(/\bS-1-\d+(?:-\d+)+\b/)?.[0];
}
let currentUserSid: string | undefined;

/** Windows: drop inherited ACLs and grant only the current user. POSIX files
 * are created with mode 0600 by the caller, so nothing else is needed. */
export function restrictToCurrentUser(path: string) {
  if (process.platform !== "win32") return;
  currentUserSid ??= parseUserSid(
    execFileSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      windowsHide: true,
    }),
  );
  if (!currentUserSid)
    throw new Error("Não foi possível identificar o usuário local.");
  execFileSync(
    system32("icacls.exe"),
    [path, "/inheritance:r", "/grant:r", `*${currentUserSid}:(F)`],
    { stdio: "pipe", windowsHide: true },
  );
}

/** Windows: like restrictToCurrentUser for a directory, with the grant
 * inherited by files created later (SQLite WAL/SHM, rotated logs), where a
 * per-file `mode` is ignored. Best effort: a failure is reported, not thrown,
 * so the database and logs keep working. */
export function restrictDirectoryToCurrentUser(path: string) {
  if (process.platform !== "win32") return true;
  try {
    currentUserSid ??= parseUserSid(
      execFileSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
        encoding: "utf8",
        windowsHide: true,
      }),
    );
    if (!currentUserSid) return false;
    execFileSync(
      system32("icacls.exe"),
      [path, "/inheritance:r", "/grant:r", `*${currentUserSid}:(OI)(CI)(F)`],
      { stdio: "pipe", windowsHide: true },
    );
    return true;
  } catch {
    return false;
  }
}

// Windows: antivirus, indexers or a sync client may briefly hold the target
// open, and MoveFileEx then fails with EPERM/EACCES/EBUSY. Retry briefly.
const RETRYABLE_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);
const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function renameWithRetry(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
  attempts = 5,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !RETRYABLE_RENAME.has(code) || attempt >= attempts)
        throw error;
      pause(20 * 2 ** attempt);
    }
  }
}

export type PrivateWriteSteps = {
  mkdir: (path: string) => string | undefined;
  restrictDirectory: (path: string) => unknown;
  write: (path: string, content: string, flag: "wx" | "w") => void;
  restrict: (path: string) => void;
  wipe: (path: string) => void;
  rename: (from: string, to: string) => void;
  /** The file's content before the wipe (absent or unreadable: undefined),
   * and putting it back when the rename fails. Optional: the defaults. */
  read?: (path: string) => Buffer | undefined;
  restore?: (path: string, content: Buffer) => void;
};
const privateWriteSteps: PrivateWriteSteps = {
  mkdir: (path) => mkdirSync(path, { recursive: true, mode: 0o700 }),
  restrictDirectory: restrictDirectoryToCurrentUser,
  write: (path, content, flag) =>
    writeFileSync(path, content, { flag, mode: 0o600 }),
  restrict: restrictToCurrentUser,
  wipe: (path) => {
    try {
      writeFileSync(path, Buffer.alloc(Math.min(statSync(path).size, 1 << 20)));
    } catch {
      /* absent or locked: the rename still replaces it */
    }
  },
  rename: (from, to) => renameWithRetry(from, to),
};

const readPrevious = (path: string) => {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
};

/** Write a private (0600/ACL-restricted) file atomically: an empty exclusive
 * temporary in the same directory is restricted first, only then receives the
 * content and is renamed over the target, so the content never exists under
 * inherited permissions. A directory created here is restricted as well.
 * `wipePrevious` zeroes the replaced file's content right before the rename.
 * The exact temporary path is removed on failure and `failure` is thrown
 * instead of the underlying error (which may include local paths). */
export function writePrivateFileAtomic(
  file: string,
  content: string,
  failure: string,
  options: { wipePrevious?: boolean; steps?: PrivateWriteSteps } = {},
) {
  const steps = options.steps ?? privateWriteSteps;
  const directory = dirname(file);
  const temporary = join(directory, `.${randomBytes(12).toString("hex")}.tmp`);
  // The old content could not be put back after a failed rename: the new
  // one stays in the temporary file (private too) instead of being lost.
  let keepTemporary = false;
  try {
    // mkdir returns the first directory it created (e.g. ~/.binpilot-community).
    const created = steps.mkdir(directory);
    if (created) steps.restrictDirectory(directory);
    steps.write(temporary, "", "wx");
    steps.restrict(temporary);
    steps.write(temporary, content, "w");
    // The wipe comes before the rename, so a rename that fails (a file held
    // by another process on Windows, a full disk) would leave the old file
    // zeroed and no new one: the old content is put back then.
    let previous: Buffer | undefined;
    if (options.wipePrevious) {
      previous = (steps.read ?? readPrevious)(file);
      steps.wipe(file);
    }
    try {
      steps.rename(temporary, file);
    } catch (error) {
      if (previous) {
        try {
          (steps.restore ?? writeFileSync)(file, previous);
        } catch {
          keepTemporary = true;
        }
      }
      throw error;
    } finally {
      previous?.fill(0);
    }
  } catch {
    try {
      if (!keepTemporary) unlinkSync(temporary);
    } catch {
      /* exact temporary path only; absent after a successful rename */
    }
    throw new Error(failure);
  }
}

/** Remove a private file (e.g. a protected auto-unlock blob). Windows may
 * refuse an unlink while another process holds the file; then the content is
 * overwritten with zeros, the file renamed to a tombstone in the same
 * directory (so the original name is free and no longer valid) and the unlink
 * retried. Returns false only when the original path could not be cleared. */
export function removePrivateFile(
  file: string,
  fs: {
    unlink: (path: string) => void;
    writeFile: (path: string, content: Buffer) => void;
    rename: (from: string, to: string) => void;
    size: (path: string) => number;
  } = {
    unlink: unlinkSync,
    writeFile: (path, content) => writeFileSync(path, content),
    rename: renameSync,
    size: (path) => statSync(path).size,
  },
) {
  const gone = (error: unknown) =>
    (error as NodeJS.ErrnoException)?.code === "ENOENT";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.unlink(file);
      return true;
    } catch (error) {
      if (gone(error)) return true;
      pause(20 * 2 ** attempt);
    }
  }
  try {
    fs.writeFile(file, Buffer.alloc(Math.min(fs.size(file), 1 << 20)));
  } catch (error) {
    if (gone(error)) return true;
    /* still try to move it out of the way */
  }
  const tombstone = join(
    dirname(file),
    `.${randomBytes(12).toString("hex")}.deleted`,
  );
  try {
    renameWithRetry(file, tombstone, fs.rename);
  } catch (error) {
    return gone(error);
  }
  try {
    fs.unlink(tombstone);
  } catch {
    /* an emptied tombstone with a random name is harmless */
  }
  return true;
}
