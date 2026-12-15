/** The panel API's follower and Auto Grid commands (POST /range-follow),
 * split out of handlePOST in terminal-handlers.ts. */
import { ownerExitSell, ownerExitSellSettings } from "@/lib/server-services";
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { sessionMode, sessionGrant } from "@/lib/auth";
import { DEFAULT_PRIORITY_FEE_LAMPORTS } from "@/lib/operation-defaults";
import { requireLoopback, assertVaultUnlocked } from "@/lib/server-wallet";
import { followLimitsRequestSchema } from "@/lib/range-follow-budget";
import { followTriggerSchema } from "@/lib/range-follow-trigger";
import { network } from "@/lib/meteora";
import {
  autoGridActivationSchema,
  autoGridPatchSchema,
} from "@/lib/validation";
import {
  enableAutoGrid,
  enableRangeFollower,
  previewAutoGridActivation,
  updateRangeFollowerTrigger,
  pauseRangeFollower,
  previewRebalanceNow,
  rebalanceNow,
  resumeAutoGrid,
  updateAutoGridSettings,
} from "@/lib/range-follow";
import { endAutoGrid } from "@/lib/auto-grid-guard";
import { json, type PostArgs } from "./terminal-handlers-common";

/** POST /range-follow: the follower and the Auto Grid's commands (enable,
 * pause, trigger, grid settings, resume, end, rebalance, exit, activation). */
export async function postRangeFollow({
  request,
  body,
  wallet,
}: Omit<PostArgs, "path">) {
  requireLoopback(request.url, request.headers.get("host"));
  const input = z
    .object({
      // "trigger": change when an active rule moves and the distance
      // it keeps, without pausing it. "grid-*": an Auto Grid's own
      // (its settings with the position open, resume, end).
      command: z.enum([
        "enable",
        "pause",
        "trigger",
        "grid-settings",
        "grid-resume",
        "grid-end",
        // "Rebalancear agora": the preview, then the confirmed request
        // (range-follow rebalanceNow).
        "grid-rebalance-preview",
        "grid-rebalance-now",
        // "Fechar e vender": the preview, then the confirm that carries
        // its token (exit-and-sell.ts).
        "grid-exit-preview",
        "grid-exit",
        // "Ativar Auto Grid" on a position that exists: the preview
        // (a read only), then the activation (nothing is sent).
        "grid-enable-preview",
        "grid-enable",
      ]),
      pool: z.string().max(44),
      position: z.string().max(44),
      strategy: z.enum(["spot", "curve", "bidask", "bidask-spot"]).optional(),
      priorityFeeLamports: z.number().int().min(0).max(1000000).optional(),
      // The stored rule's limits handed back by Retomar may carry an
      // expander maximum from before the compute bound: the engine takes
      // it at the bound (enableRangeFollower), a new one stays strict.
      limits: followLimitsRequestSchema.optional(),
      // Percent, minutes out of the range and distance to the price.
      // "enable" without a distance takes defaultEnableGap, never the
      // one the price happens to have from the range at that moment.
      trigger: followTriggerSchema.optional(),
      grid: autoGridPatchSchema.optional(),
      // "grid-end": also let its token be sold again (🔒 list). The
      // token is the grid's own, read from its rule.
      release: z.boolean().optional(),
      // "grid-rebalance-now": the active bin of the preview confirmed
      // (required: the engine only confirms a preview it made).
      previewActive: z.number().int().optional(),
      // "grid-exit": the token of the preview confirmed (single use).
      previewToken: z.string().min(1).max(64).optional(),
      // "grid-enable(-preview)": the owner's choice (the width is the
      // range's own) and, to activate, what the preview showed (its
      // range, the side of the price, the first move for this choice,
      // its time): refused if the price changed it since.
      activation: autoGridActivationSchema.optional(),
      expected: z
        .object({
          minBin: z.number().int(),
          maxBin: z.number().int(),
          side: z.enum(["above", "in", "below"]),
          firstMove: z.enum(["none", "rebuild", "redistribute"]),
          at: z.number().int().nonnegative(),
        })
        .strict()
        .optional(),
      // The token's ticker for the 🔒 list (cosmetic).
      symbol: z.string().max(32).optional(),
    })
    .strict()
    .parse(body);
  new PublicKey(input.pool);
  new PublicKey(input.position);
  // A ladder's part takes no follower nor Auto Grid (split-ladder-*.ts).
  if (
    input.command === "enable" ||
    input.command === "grid-enable-preview" ||
    input.command === "grid-enable"
  )
    await (
      await import("@/lib/split-ladder-store")
    ).assertNotSplitLadderPart(wallet, input.position);
  if (input.command === "grid-exit-preview" || input.command === "grid-exit") {
    // The owner's own session (vault), never the engine's control token.
    if ((await sessionMode()) === "external")
      throw new Error(
        "Fechar e vender exige o cofre do BinPilot; esta sessão usa uma carteira externa.",
      );
    const grant = await sessionGrant();
    assertVaultUnlocked(grant, wallet);
    const settings = await ownerExitSellSettings();
    if (input.command === "grid-exit-preview")
      return json(
        await ownerExitSell().preview(wallet, grant, input.position, settings),
      );
    if (!input.previewToken)
      throw new Error("Abra a prévia do fechamento antes de confirmar.");
    return json(
      await ownerExitSell().run(wallet, grant, input.position, {
        actor: "manual_panel",
        token: input.previewToken,
        settings,
      }),
    );
  }
  if (input.command === "grid-enable-preview")
    return json(
      await previewAutoGridActivation(wallet, input.position, {
        choice: input.activation,
        grant: await sessionGrant(),
        priorityFeeLamports:
          input.priorityFeeLamports ?? DEFAULT_PRIORITY_FEE_LAMPORTS,
      }),
    );
  if (input.command === "grid-enable") {
    if (!input.activation || !input.expected)
      throw new Error("Abra a prévia do Auto Grid antes de ativar.");
    return json(
      await enableAutoGrid(
        wallet,
        await sessionGrant(),
        input.position,
        input.activation,
        input.priorityFeeLamports ?? DEFAULT_PRIORITY_FEE_LAMPORTS,
        input.expected,
        input.symbol ? { symbol: input.symbol } : {},
      ),
    );
  }
  if (input.command === "grid-rebalance-preview")
    return json(await previewRebalanceNow(wallet, input.position));
  if (input.command === "grid-rebalance-now") {
    if (input.previewActive === undefined)
      throw new Error("Abra a prévia do rebalanceamento antes de confirmar.");
    return json(
      await rebalanceNow(wallet, await sessionGrant(), input.position, {
        actor: "manual_panel",
        previewActive: input.previewActive,
      }),
    );
  }
  if (input.command === "grid-settings")
    return json(
      await updateAutoGridSettings(wallet, input.position, input.grid ?? {}),
    );
  if (input.command === "grid-resume")
    return json(
      await resumeAutoGrid(wallet, await sessionGrant(), input.position),
    );
  if (input.command === "grid-end")
    return json(
      await endAutoGrid(wallet, network, input.position, !!input.release),
    );
  if (input.command === "trigger")
    return json(
      await updateRangeFollowerTrigger(
        wallet,
        input.position,
        input.trigger ?? {},
      ),
    );
  return json(
    input.command === "pause"
      ? await pauseRangeFollower(wallet, input.position)
      : await enableRangeFollower(
          wallet,
          await sessionGrant(),
          input.pool,
          input.position,
          input.strategy || "bidask",
          input.priorityFeeLamports ?? DEFAULT_PRIORITY_FEE_LAMPORTS,
          input.limits,
          input.trigger,
        ),
  );
}
