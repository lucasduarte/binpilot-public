import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { serverEnv, settingsDirectory } from "./runtime-config";
import { writePrivateFileAtomic } from "./secure-file";
import { RefusalError } from "./refusal";
import { logSwallowed } from "./diagnostic-log";

/** An environment to read (tests pass their own). */
export type EnvSource = Readonly<Record<string, string | undefined>>;

// The pure constants live in usdc-world-constants.ts (the panel's settings
// component imports them without pulling node:fs); same names, same values.
export {
  DEFAULT_USDC_STRATEGIES,
  usdcStrategiesOf,
  type UsdcStrategy,
} from "./usdc-world-constants";
import { usdcStrategiesOf, type UsdcStrategy } from "./usdc-world-constants";

const savedSchema = z
  .object({
    enabled: z.boolean().optional(),
    gridEnabled: z.boolean().optional(),
    exitsEnabled: z.boolean().optional(),
    sellEnabled: z.boolean().optional(),
    maxOpenUsd: z.number().min(0).finite().optional(),
    maxTotalUsd: z.number().min(0).finite().optional(),
    maxBuyUsd: z.number().min(0).finite().optional(),
    strategies: z
      .array(z.enum(["accumulate", "autogrid"]))
      .min(1)
      .max(2)
      .optional(),
  })
  .strict();
export type SavedUsdcWorld = z.infer<typeof savedSchema>;

const usdcWorldFile = () => join(settingsDirectory(), "usdc-world.json");

/** mtime of the file whose rejection was already logged (one line per
 * distinct file version, not one per read). */
let reportedMtime: number | undefined;

/** Says once per file version why the saved file is ignored (fail-closed:
 * the dollar world stays off). */
function reportIgnored(reason: string) {
  let mtime = -1;
  try {
    mtime = statSync(usdcWorldFile()).mtimeMs;
  } catch {
    /* gone meanwhile: report under -1 */
  }
  if (reportedMtime === mtime) return;
  reportedMtime = mtime;
  logSwallowed(
    "usdc-flag:savedUsdcWorld",
    new Error(
      `data/usdc-world.json ignorado (${reason}; arquivo de ${new Date(mtime).toISOString()}); mundo em dólar desligado.`,
    ),
  );
}

/** The saved dollar-world setting; `undefined` when the file is missing,
 * unreadable or invalid (= defaults = world off). A file that exists but is
 * invalid is logged once per file version. */
export function savedUsdcWorld(): SavedUsdcWorld | undefined {
  let text: string;
  try {
    text = readFileSync(usdcWorldFile(), "utf8");
  } catch {
    return undefined; // missing or unreadable: the normal default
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
  const issue = parsed.error.issues[0];
  const key = issue?.path.join(".") || "(raiz)";
  const bad =
    issue?.code === "unrecognized_keys"
      ? `chave desconhecida ${issue.keys.join(",")}`
      : `chave ${key} com valor inválido`;
  reportIgnored(bad);
  return undefined;
}

/** Saves the owner's dollar-world setting (a whole replacement of the file;
 * the caller merges). A cap of 0 is dropped from the file (= no limit); there
 * is no ceiling. Same atomic, private write as the other settings files. */
export function saveUsdcWorldSettings(input: unknown): SavedUsdcWorld {
  const parsed = savedSchema.safeParse(input);
  if (!parsed.success)
    throw new RefusalError(
      "limit",
      "Configuração das pools em dólar (USDC) inválida. Nada foi salvo.",
    );
  const saved: SavedUsdcWorld = { ...parsed.data };
  if (!saved.maxOpenUsd) delete saved.maxOpenUsd;
  if (!saved.maxTotalUsd) delete saved.maxTotalUsd;
  if (!saved.maxBuyUsd) delete saved.maxBuyUsd;
  writePrivateFileAtomic(
    usdcWorldFile(),
    JSON.stringify(saved),
    "Não foi possível salvar a configuração das pools em dólar.",
  );
  return saved;
}

/** Why a sale of a dollar-world token is not available (pt-BR). */
export const USDC_SELL_OFF_TEXT =
  "A venda em USDC das pools em dólar está desligada. Ligue-a nas configurações (fica em teste: começar com 5 a 10 dólares) para usar esta função.";

export interface UsdcWorldState {
  /** The world is on at all (env OR saved). */
  enabled: boolean;
  /** Phase 2 sub-flag: Auto Grid in the dollar world (needs `enabled`). */
  grid: boolean;
  /** Reserved sub-flag (needs `enabled`); nothing reads it today. */
  exits: boolean;
  /** Phase 3 sub-flag: selling the pool's token into USDC (Zap Out, claim
   * and sell, TP/SL, the sweep of dollar tokens). Needs the world AND `grid`
   * on, and its own saved switch `sellEnabled`. */
  sell: boolean;
  /** Optional safety net: largest single opening, in US$. undefined = no
   * limit (the default; also a saved 0). */
  maxOpenUsd: number | undefined;
  /** Optional safety net: largest sum of open dollar-world positions, in
   * US$. undefined = no limit. */
  maxTotalUsd: number | undefined;
  /** Optional safety net: largest purchase of the local buy-token command,
   * in US$. undefined = no limit. */
  maxBuyUsd: number | undefined;
  strategies: readonly UsdcStrategy[];
}

/** The environment switch alone (BINPILOT_USDC_WORLD=on). */
export const usdcEnvOn = (source: EnvSource = process.env): boolean =>
  serverEnv(source as NodeJS.ProcessEnv).BINPILOT_USDC_WORLD === "on";

export function usdcWorldState(
  source: EnvSource = process.env,
): UsdcWorldState {
  const saved = savedUsdcWorld();
  const enabled = usdcEnvOn(source) || saved?.enabled === true;
  const grid = enabled && saved?.gridEnabled === true;
  return {
    enabled,
    grid,
    exits: enabled && saved?.exitsEnabled === true,
    sell: grid && saved?.sellEnabled === true,
    maxOpenUsd: saved?.maxOpenUsd || undefined,
    maxTotalUsd: saved?.maxTotalUsd || undefined,
    maxBuyUsd: saved?.maxBuyUsd || undefined,
    strategies: usdcStrategiesOf(saved?.strategies),
  };
}

/** Refuses (a `RefusalError`, kind "limit") when the dollar world, or the
 * given sub-flag, is off. Without `kind` it checks the world only. */
export function assertUsdcWorldEnabled(
  kind?: "grid" | "exits" | "sell",
  source: EnvSource = process.env,
): void {
  const state = usdcWorldState(source);
  if (!state.enabled)
    throw new RefusalError(
      "limit",
      "As pools em dólar (USDC) estão desligadas. Ligue-as nas configurações para usar esta função.",
    );
  if (kind === "grid" && !state.grid)
    throw new RefusalError(
      "limit",
      "O Auto Grid das pools em dólar (USDC) está desligado. Ligue-o nas configurações para usar esta função.",
    );
  if (kind === "sell" && !state.sell)
    throw new RefusalError("limit", USDC_SELL_OFF_TEXT);
  if (kind === "exits" && !state.exits)
    throw new RefusalError(
      "limit",
      "As saídas das pools em dólar (USDC) estão desligadas. Ligue-as nas configurações para usar esta função.",
    );
}
