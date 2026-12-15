import { z } from "zod";
import { HttpError } from "./http-errors";
import { openDualDriftProblem } from "./engine-open-dual";
import { binPrice } from "./math";
import {
  SPLIT_LADDER_PARTS_MAX,
  SPLIT_LADDER_PARTS_MIN,
  splitLadderLayout,
  splitLadderSolSide,
  ladderPriceSpan,
  splitLadderSettingsProblem,
  type SplitLadderRule,
  type SplitLadderSettings,
} from "./split-ladder-policy";
import type { SplitLadderResult } from "./engine-split-ladder";
import type { SplitLadderControlResult } from "./split-ladder-control";
import type { Pool } from "./types";
import { engineVaultGrant } from "./server-wallet";

/** The panel's door to the ladder (`POST /api/terminal/split-ladder`): the
 * owner's vault session on this machine, like the other real-money commands
 * (terminal-handlers-settings.ts). A ladder is created only from a preview
 * the owner saw, with the price where it was (the dual's drift rule). */

const SOL_AMOUNT = /^(?:[1-9]\d{0,9}|0)(?:\.\d{1,9})?$/;
const settingsSchema = z
  .object({
    shape: z.enum(["bidask", "spot"]),
    parts: z
      .number()
      .int()
      .min(SPLIT_LADDER_PARTS_MIN)
      .max(SPLIT_LADDER_PARTS_MAX),
    widthPercent: z.number().finite().min(1).max(90),
    totalSol: z.string().regex(SOL_AMOUNT),
  })
  .strict();
const pool = z.string().min(32).max(44);
const ladderId = z.string().min(10).max(120);
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z
    .object({
      action: z.literal("preview"),
      pool,
      settings: settingsSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("create"),
      pool,
      settings: settingsSchema,
      previewActive: z.number().int(),
    })
    .strict(),
  z
    .object({
      action: z.literal("openPart"),
      ladderId,
      part: z
        .number()
        .int()
        .min(0)
        .max(SPLIT_LADDER_PARTS_MAX - 1),
      rebuilds: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      action: z.enum(["pause", "resume", "end"]),
      ladderId,
    })
    .strict(),
]);

export type SplitLadderPanelDeps = {
  vaultWallet: () => string | null;
  pool: (address: string) => Promise<Pool>;
  lamports: (wallet: string) => Promise<number>;
  list: (wallet: string) => Promise<SplitLadderRule[]>;
  create: (request: {
    pool: string;
    settings: SplitLadderSettings;
  }) => Promise<SplitLadderResult>;
  openPart: (request: {
    ladderId: string;
    part: number;
  }) => Promise<SplitLadderResult>;
  control: (
    action: "pause" | "resume" | "end",
    wallet: string,
    id: string,
  ) => Promise<SplitLadderControlResult>;
};

export type SplitLadderPreview = {
  pool: string;
  name: string;
  activeBin: number;
  builtAt: string;
  balanceSol: number;
  range: { minBin: number; maxBin: number; minPrice: number; maxPrice: number };
  parts: {
    index: number;
    minBin: number;
    maxBin: number;
    bins: number;
    minPrice: number;
    maxPrice: number;
    sol: number;
  }[];
};

/** What the panel shows before creating: the ladder drawn at the price now,
 * each part's range in prices and its SOL, and the wallet's SOL. Pure. */
export function splitLadderPreview(
  pool: Pick<Pool, "address" | "name" | "binStep" | "activeId" | "x" | "y">,
  settings: SplitLadderSettings,
  balanceLamports: number,
  now: Date,
): SplitLadderPreview {
  const active = Number(pool.activeId);
  const solSide = splitLadderSolSide(pool);
  if (solSide === null)
    throw new Error(
      "A escada exige uma pool com SOL (TOKEN-SOL ou SOL-TOKEN).",
    );
  const side = { solSide };
  const layout = splitLadderLayout(
    settings,
    pool.binStep,
    active,
    side.solSide,
  );
  // The token's price in SOL (inverted in a SOL-TOKEN pool).
  const span = (range: { minBin: number; maxBin: number }) =>
    ladderPriceSpan(side, range, (bin) =>
      binPrice(bin, pool.binStep, pool.x.decimals, pool.y.decimals),
    );
  return {
    pool: pool.address,
    name: pool.name,
    activeBin: active,
    builtAt: now.toISOString(),
    balanceSol: balanceLamports / 1e9,
    range: {
      ...layout.range,
      minPrice: span(layout.range)[0],
      maxPrice: span(layout.range)[1],
    },
    parts: layout.parts.map((p) => ({
      index: p.index,
      minBin: p.minBin,
      maxBin: p.maxBin,
      bins: p.maxBin - p.minBin + 1,
      minPrice: span(p)[0],
      maxPrice: span(p)[1],
      sol: Number(p.lamports) / 1e9,
    })),
  };
}

const refuse = (result: { message: string; pending?: boolean }) => {
  throw new HttpError(409, result.message);
};

export async function splitLadderPanel(
  deps: SplitLadderPanelDeps,
  wallet: string,
  raw: unknown,
) {
  const owner = deps.vaultWallet();
  if (!owner || owner !== wallet)
    throw new HttpError(
      409,
      "A escada roda no cofre do bot: destrave o cofre desta carteira.",
    );
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, "Pedido da escada inválido.");
  const body = parsed.data;
  if (body.action === "list")
    return {
      ladders: (await deps.list(wallet)).filter((r) => r.state !== "ended"),
    };
  if (body.action === "preview" || body.action === "create") {
    const info = await deps.pool(body.pool);
    if (splitLadderSolSide(info) === null)
      throw new HttpError(
        409,
        "A escada exige uma pool com SOL (TOKEN-SOL ou SOL-TOKEN).",
      );
    const problem = splitLadderSettingsProblem(body.settings, info.binStep);
    if (problem) throw new HttpError(409, problem);
    if (body.action === "preview")
      return splitLadderPreview(
        info,
        body.settings,
        await deps.lamports(wallet),
        new Date(),
      );
    const drift = openDualDriftProblem(
      body.previewActive,
      Number(info.activeId),
      info.binStep,
    );
    if (drift) throw new HttpError(409, drift);
    const result = await deps.create({
      pool: body.pool,
      settings: body.settings,
    });
    if (!result.ok && !result.pending) refuse(result);
    return result;
  }
  if (body.action === "openPart") {
    const rule = (await deps.list(wallet)).find((r) => r.id === body.ladderId);
    if (!rule) throw new HttpError(404, "Escada não encontrada.");
    if ((rule.rebuilds ?? 0) !== body.rebuilds)
      throw new HttpError(
        409,
        "A escada foi remontada desde que a tela foi desenhada. Atualize e tente de novo.",
      );
    const result = await deps.openPart({
      ladderId: body.ladderId,
      part: body.part,
    });
    if (!result.ok && !result.pending) refuse(result);
    return result;
  }
  const result = await deps.control(body.action, wallet, body.ladderId);
  if (!result.ok) refuse(result);
  return result;
}

/** The panel door with the engine's real dependencies. */
export function engineSplitLadderPanelDeps(): SplitLadderPanelDeps {
  return {
    vaultWallet: () => engineVaultGrant()?.wallet ?? null,
    pool: async (address) => (await import("./meteora")).poolInfo(address),
    lamports: async (wallet) => {
      const [{ PublicKey }, meteora] = await Promise.all([
        import("@solana/web3.js"),
        import("./meteora"),
      ]);
      return meteora.rpc().getBalance(new PublicKey(wallet), "confirmed");
    },
    list: async (wallet) => {
      const [store, meteora] = await Promise.all([
        import("./split-ladder-store"),
        import("./meteora"),
      ]);
      return (await store.listSplitLadders(wallet)).filter(
        (rule) => rule.network === meteora.network,
      );
    },
    create: async (request) =>
      (await import("./split-ladder-engine"))
        .engineSplitLadder()
        .create(request),
    openPart: async (request) =>
      (await import("./split-ladder-engine"))
        .engineSplitLadder()
        .openPart(request),
    control: async (action, wallet, id) =>
      (await import("./split-ladder-engine"))
        .engineSplitLadderControl()
        [action](wallet, id),
  };
}
