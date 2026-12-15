import { join } from "node:path";
import {
  buildReport,
  DEFAULT_LOGS,
  HEAVY_LOGS,
  parseWhen,
  renderReport,
} from "../src/lib/log-report";

const args = process.argv.slice(2);
const value = (name: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "Uso: npm run logs:report -- [--since 24h|ISO] [--until ISO] [--position ENDEREÇO] [--pool ENDEREÇO] [--files a.log,b.log | --all] [--top N] [--json] [--dir DIR]",
  );
  process.exit(0);
}

async function main() {
  const now = Date.now();
  const dataDir = process.env.TERMINAL_DATA_DIR || join(process.cwd(), "data");
  const files = args.includes("--all")
    ? [...DEFAULT_LOGS, ...HEAVY_LOGS]
    : value("files")
      ? value("files")!
          .split(",")
          .map((name) => name.trim())
      : undefined;
  const report = await buildReport({
    dir: value("dir") ?? join(dataDir, "logs"),
    since: parseWhen(value("since") ?? "24h", now),
    until: value("until") ? parseWhen(value("until")!, now) : now,
    position: value("position"),
    pool: value("pool"),
    files,
    top: value("top") ? Number(value("top")) : undefined,
  });
  console.log(
    args.includes("--json")
      ? JSON.stringify(report, null, 2)
      : renderReport(report),
  );
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
