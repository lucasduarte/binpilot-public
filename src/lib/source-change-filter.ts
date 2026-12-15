import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isEngineSource } from "./windows-task";

/** On Windows fs.watch also reports a plain read: NTFS refreshes a file's
 * last-access time (at most hourly) and libuv watches that attribute, so any
 * process reading src/lib (the engine's own imports included) looked like an
 * edit and restarted the engine every hour. Only a change of content counts:
 * hashes start from the files at watch time, then follow every real edit,
 * creation and deletion.
 *
 * A git update that rewrites dozens of files overflows Windows' change
 * buffer: fs.watch reports one event without a name and the others are lost.
 * Their hashes stayed stale, so hours later a plain read of one of them (an
 * `npm run engine:status`) restarted the engine. `rescan` compares every file
 * on such an event; `reset` takes new hashes when an engine starts, from the
 * code it imports. */
export function createSourceChangeFilter(
  root: string,
  files: string[],
  read: (path: string) => Buffer | undefined = (path) => {
    try {
      return readFileSync(path);
    } catch {
      return undefined;
    }
  },
) {
  const digest = (relativePath: string) => {
    const content = read(join(root, relativePath));
    return content
      ? createHash("sha256").update(content).digest("hex")
      : "missing";
  };
  const normal = (path: string) => path.split("\\").join("/");
  const known = new Map<string, string>();
  const reset = (listing: string[]) => {
    known.clear();
    for (const file of listing.map(normal).filter(isEngineSource))
      known.set(file, digest(file));
  };
  reset(files);
  const changed = (relativePath: string) => {
    const path = normal(relativePath);
    if (!isEngineSource(path)) return false;
    const now = digest(path);
    if ((known.get(path) ?? "missing") === now) return false;
    known.set(path, now);
    return true;
  };
  /** Every engine file now on disk and every one known (deleted since). */
  const rescan = (listing: string[]) => {
    let any = false;
    for (const path of new Set([...known.keys(), ...listing.map(normal)]))
      if (changed(path)) any = true;
    return any;
  };
  return Object.assign(changed, { rescan, reset });
}
