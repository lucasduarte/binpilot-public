/** The Auto Grid dual is OFF by default: nothing opens, rebalances or moves
 * until the owner turns it on. Two switches, like the dollar world's
 * (usdc-flag.ts):
 * - env `BINPILOT_AUTO_GRID_DUAL` = `on` (anything else, or absent, = off);
 * - the owner's saved setting, in its OWN file `data/auto-grid-dual.json`
 *   (never in `server-settings.json`, whose schema is strict: an older build
 *   must keep reading the settings it knows after a rollback).
 * Effective `enabled` = env is "on" OR saved.enabled is true. A missing,
 * unreadable or invalid file = off. There is NO amount limit anywhere here:
 * the owner chooses what to open with. Nothing here writes the file: no
 * screen turns the dual on, the owner edits it himself (read at every check,
 * no restart needed). */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { settingsDirectory } from "./runtime-config";
import { RefusalError } from "./refusal";
import { logSwallowed } from "./diagnostic-log";

export type EnvSource = Readonly<Record<string, string | undefined>>;

const savedSchema = z.object({ enabled: z.boolean().optional() }).strict();
export type SavedAutoGridDual = z.infer<typeof savedSchema>;

const flagFile = () => join(settingsDirectory(), "auto-grid-dual.json");

/** mtime of the file whose rejection was already logged. */
let reportedMtime: number | undefined;
function reportIgnored(reason: string) {
  let mtime = -1;
  try {
    mtime = statSync(flagFile()).mtimeMs;
  } catch {
    /* gone meanwhile: report under -1 */
  }
  if (reportedMtime === mtime) return;
  reportedMtime = mtime;
  logSwallowed(
    "auto-grid-dual-flag:saved",
    new Error(
      `data/auto-grid-dual.json ignorado (${reason}); Auto Grid dual desligado.`,
    ),
  );
}

/** The saved switch; `undefined` when the file is missing, unreadable or
 * invalid (= off). */
export function savedAutoGridDual(): SavedAutoGridDual | undefined {
  let text: string;
  try {
    text = readFileSync(flagFile(), "utf8");
  } catch {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    reportIgnored("JSON inválido");
    return undefined;
  }
  const parsed = savedSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  reportIgnored("chave desconhecida ou valor inválido");
  return undefined;
}

export const autoGridDualEnvOn = (source: EnvSource = process.env): boolean =>
  source.BINPILOT_AUTO_GRID_DUAL === "on";

export const autoGridDualEnabled = (source: EnvSource = process.env): boolean =>
  autoGridDualEnvOn(source) || savedAutoGridDual()?.enabled === true;

export const AUTO_GRID_DUAL_OFF_TEXT =
  'O Auto Grid dual está desligado. Para ligar, grave {"enabled": true} no arquivo data/auto-grid-dual.json (ou use BINPILOT_AUTO_GRID_DUAL=on no motor). Nada foi feito.';

/** Refuses (a `RefusalError`, kind "limit") while the Auto Grid dual is off. */
export function assertAutoGridDualEnabled(source: EnvSource = process.env) {
  if (!autoGridDualEnabled(source))
    throw new RefusalError("limit", AUTO_GRID_DUAL_OFF_TEXT);
}
