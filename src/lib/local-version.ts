import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
export function gitShortSha(root = process.cwd()) {
  try {
    let gitDir = join(root, ".git");
    try {
      const pointer = readFileSync(
        /* turbopackIgnore: true */ gitDir,
        "utf8",
      ).match(/^gitdir:\s*(.+)$/m);
      if (pointer)
        gitDir = isAbsolute(pointer[1].trim())
          ? pointer[1].trim()
          : resolve(root, pointer[1].trim());
    } catch {
      /* a directory: read below */
    }
    const head = readFileSync(
      /* turbopackIgnore: true */ join(gitDir, "HEAD"),
      "utf8",
    ).trim();
    const ref = head.match(/^ref:\s*(.+)$/)?.[1];
    if (!ref) return head.slice(0, 7) || undefined;
    const commonFile = join(gitDir, "commondir");
    let common = gitDir;
    try {
      common = resolve(
        gitDir,
        readFileSync(/* turbopackIgnore: true */ commonFile, "utf8").trim(),
      );
    } catch {
      /* not a worktree */
    }
    for (const dir of [gitDir, common]) {
      try {
        return readFileSync(/* turbopackIgnore: true */ join(dir, ref), "utf8")
          .trim()
          .slice(0, 7);
      } catch {
        /* packed */
      }
    }
    const packed = readFileSync(
      /* turbopackIgnore: true */ join(common, "packed-refs"),
      "utf8",
    );
    const line = packed
      .split("\n")
      .find((l) => l.endsWith(` ${ref}`) && !l.startsWith("#"));
    return line?.slice(0, 7);
  } catch {
    return undefined;
  }
}
