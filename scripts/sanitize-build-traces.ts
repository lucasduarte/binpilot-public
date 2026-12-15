import { readdir, readFile, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

// Next 16.3 Turbopack does not apply route tracing exclusions to instrumentation.
// Keep mutable/private runtime data out of deployment manifests as well as routes.
// Only generated *.nft.json manifests are rewritten; source/runtime files stay intact.
const root = process.cwd();
const privateRoots = [
  resolve(root, "data"),
  resolve(root, "artifacts"),
  ...(process.env.TERMINAL_DATA_DIR
    ? [resolve(process.env.TERMINAL_DATA_DIR)]
    : []),
];
const vault =
  process.env.TERMINAL_VAULT_PATH && resolve(process.env.TERMINAL_VAULT_PATH);
const inside = (parent: string, file: string) => {
  const path = relative(parent, file);
  return (
    !path ||
    (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path))
  );
};
let excluded = 0;
async function sanitize(directory: string) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !["cache", "dev", "static"].includes(entry.name))
      await sanitize(path);
    else if (entry.isFile() && entry.name.endsWith(".nft.json")) {
      const manifest = JSON.parse(await readFile(path, "utf8"));
      const files: string[] = manifest.files;
      manifest.files = files.filter((file) => {
        const target = resolve(dirname(path), file);
        const name = basename(target);
        return !(
          privateRoots.some((dir) => inside(dir, target)) ||
          target === vault ||
          name === "wallet-vault.json" ||
          name.startsWith(".env")
        );
      });
      excluded += files.length - manifest.files.length;
      if (files.length !== manifest.files.length)
        await writeFile(path, JSON.stringify(manifest));
    }
  }
}
void sanitize(join(root, ".next"))
  .then(() => {
    console.log(`Build traces: ${excluded} runtime data paths excluded.`);
  })
  .catch((error: unknown) => {
    console.error("Failed to sanitize build traces:", error);
    process.exitCode = 1;
  });
