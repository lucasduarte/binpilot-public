import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

// Import-only check of the engine's module graph, run by the launcher (in a
// child process, src/lib/engine-reload-check.ts) before an auto-reload
// restart: what scripts/engine.ts imports, plus every module the engine
// loads lazily (`import("./x")` in src/lib). Importing a module never starts
// anything (the engine starts in startEngine), so this only proves that the
// code compiles and its imports resolve. scripts/engine.ts itself starts the
// engine when imported: it is only parsed, and its imports are checked.
// Exit 0 = the new code can start.
const root = process.cwd();
const lib = join(root, "src", "lib");
const resolveSource = (path: string) =>
  ["", ".ts", ".tsx", "/index.ts"]
    .map((extension) => `${path.replace(/\.js$/, ".ts")}${extension}`)
    .find((file) => /\.tsx?$/.test(file) && existsSync(file));
const source = (name: string) =>
  resolveSource(join(lib, name)) ?? join(lib, `${name}.ts`);
const modules = new Set(
  [
    "engine-control",
    "engine-log",
    "http-errors",
    "engine-lock",
    "engine-runtime",
    "store",
    "terminal-handlers",
    "engine-warmup",
  ].map(source),
);
for (const file of readdirSync(lib))
  if (/\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    for (const [, name] of readFileSync(join(lib, file), "utf8").matchAll(
      /import\(\s*["']\.\/([\w.-]+?)(?:\.tsx?)?["']\s*\)/g,
    ))
      modules.add(source(name));

/** Syntax of scripts/engine.ts, then what it imports (resolved here: a
 * missing file is reported on its import line). */
async function parseEntry() {
  const file = join(root, "scripts", "engine.ts");
  if (!existsSync(file)) return [];
  const ts = (await import("typescript")).default;
  const text = readFileSync(file, "utf8");
  const { diagnostics = [] } = ts.transpileModule(text, {
    fileName: file,
    reportDiagnostics: true,
  });
  const lineOf = (position: number) =>
    ts.getLineAndCharacterOfPosition(
      ts.createSourceFile(file, text, ts.ScriptTarget.Latest),
      position,
    ).line + 1;
  const error = diagnostics.find(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  if (error)
    throw new Error(
      `${file}:${error.start !== undefined ? lineOf(error.start) : 1}: ${ts.flattenDiagnosticMessageText(error.messageText, " ")}`,
    );
  const imports: string[] = [];
  for (const { fileName, pos } of ts.preProcessFile(text, true, true)
    .importedFiles) {
    if (!fileName.startsWith(".")) {
      imports.push(fileName);
      continue;
    }
    const resolved = resolveSource(join(dirname(file), fileName));
    if (!resolved)
      throw new Error(`${file}:${lineOf(pos)}: '${fileName}' não encontrado`);
    imports.push(pathToFileURL(resolved).href);
  }
  return imports;
}

async function main() {
  const entry = await parseEntry();
  for (const specifier of entry) await import(specifier);
  for (const file of modules) await import(pathToFileURL(file).href);
}
main().then(
  () => {
    process.stdout.write("ok\n");
    process.exit(0);
  },
  (error: unknown) => {
    const detail =
      error instanceof Error
        ? `${error.stack || error.message}`
        : String(error);
    process.stderr.write(`${detail}\n`);
    process.exit(1);
  },
);
