import { z } from "zod";
import { PublicKey } from "@solana/web3.js";
import { followLimitsSchema } from "./range-follow-budget";
import { followExpanderWidthError } from "./range-follow-policy";
import { followTriggerSchema } from "./range-follow-trigger";
import { exitTriggerConfigSchema } from "./position-exit-policy";
import {
  AUTO_GRID_HYSTERESIS_MAX_BINS,
  AUTO_GRID_REBUILD_MINUTES_MAX,
  AUTO_GRID_REBUILD_PERCENT_MAX,
  AUTO_GRID_REBUILD_PERCENT_MIN,
  AUTO_GRID_WIDTH_MAX,
  AUTO_GRID_WIDTH_FLOOR,
  autoGridTriggerMode,
  autoGridTriggerFitsWidth,
  autoGridTriggerOptions,
  autoGridTriggerValid,
  AUTO_GRID_SHAPES,
} from "./auto-grid-policy";
import { HEADROOM_MAX_PERCENT } from "./headroom";

/** The fields of the Auto Grid settings, before the check that joins them
 * (the trigger's values depend on its mode): a patch picks from here. */
const autoGridSettingsFields = z.object({
  widthPercent: z
    .number()
    .int()
    .min(AUTO_GRID_WIDTH_FLOOR)
    .max(AUTO_GRID_WIDTH_MAX),
  /** What it means depends on `triggerMode` (auto-grid-policy.ts). */
  triggerPercent: z.number().int(),
  /** "price": X% of the price. Absent: the legacy share of the distance to
   * the edge, which the rules opened before the price trigger keep. */
  triggerMode: z.literal("price").optional(),
  rebuildAbovePercent: z
    .number()
    .finite()
    .min(AUTO_GRID_REBUILD_PERCENT_MIN)
    .max(AUTO_GRID_REBUILD_PERCENT_MAX),
  rebuildAboveMinutes: z
    .number()
    .int()
    .min(0)
    .max(AUTO_GRID_REBUILD_MINUTES_MAX),
  noSellBelowCost: z.boolean(),
  accumulate: z.literal(true).optional(),
  /** Histerese (bins; 0 or absent = off): the opposite-direction rebalance
   * after one needs the price this much beyond its trigger. */
  hysteresisBins: z
    .number()
    .int()
    .min(0)
    .max(AUTO_GRID_HYSTERESIS_MAX_BINS)
    .optional(),
  /** Bid-Ask + Spot (50/50); absent = Bid-Ask (auto-grid-policy.ts). */
  shape: z.literal("bidask-spot").optional(),
  /** Room above the price (headroom.ts); absent = none. */
  abovePercent: z.number().int().min(1).max(HEADROOM_MAX_PERCENT).optional(),
});
/** Auto Grid settings as a rule stores them (auto-grid-policy.ts): the
 * trigger has to be a value of its own mode, so a legacy rule (no mode) still
 * validates with its 10..90 and a price one with 1..50, the small ones (1-4%)
 * on a range of any width, never wider than the range. The width
 * itself is checked here only against the hard floor (1%); the minimum for
 * the pool (autoGridWidthMin) and whether the range fits one transaction
 * depend on the bin step: checked when the opening is built
 * (autoGridSettingsProblem). */
export const autoGridSettingsSchema = autoGridSettingsFields
  .refine(autoGridTriggerValid, {
    path: ["triggerPercent"],
    error: (issue) => {
      const mode = autoGridTriggerMode(
        issue.input as { triggerMode?: "price" },
      );
      return `Gatilho inválido ${mode === "price" ? "em preço" : "pela distância até a borda"}: use ${autoGridTriggerOptions(mode).join(", ")}.`;
    },
  })
  .refine(autoGridTriggerFitsWidth, {
    path: ["triggerPercent"],
    error: (issue) => {
      const s = issue.input as { widthPercent: number; triggerPercent: number };
      return `Com a faixa de ${s.widthPercent}%, o gatilho vai de ${AUTO_GRID_WIDTH_FLOOR}% a ${s.widthPercent}% (no máximo a largura da faixa).`;
    },
  });
/** What "Ajustar" may change of a running grid. A new trigger always means
 * the price trigger: `triggerMode: "price"` comes with `triggerPercent`, and
 * a legacy rule only leaves its old meaning this way. */
export const autoGridPatchSchema = autoGridSettingsFields
  .pick({
    triggerPercent: true,
    triggerMode: true,
    rebuildAbovePercent: true,
    rebuildAboveMinutes: true,
    hysteresisBins: true,
  })
  // Ajustar may switch the shape both ways: "bidask" is stored as absent
  // (range-follow updateAutoGridSettings).
  .extend({ shape: z.enum(AUTO_GRID_SHAPES) })
  .partial()
  .strict();
/** "Ativar Auto Grid" on a position that already exists (range-follow
 * enableAutoGrid): what the owner picks. The width is the range's own and the
 * trigger is always the price one, so neither is sent. */
export const autoGridActivationSchema = autoGridSettingsFields
  .pick({
    triggerPercent: true,
    rebuildAbovePercent: true,
    rebuildAboveMinutes: true,
    hysteresisBins: true,
  })
  // Absent or "bidask": Bid-Ask (auto-grid-activation.ts).
  .extend({ shape: z.enum(AUTO_GRID_SHAPES).optional() })
  .strict();
/** The settings of a NEW opening: always the price trigger (the legacy edge
 * mode is only for rules that already exist). */
export const autoGridOpeningSchema = autoGridSettingsSchema.refine(
  (settings) => settings.triggerMode === "price",
  {
    path: ["triggerMode"],
    message:
      "O gatilho do Auto Grid agora é em preço: atualize a página (ou abra o link de novo) e escolha o gatilho.",
  },
);
const address = z.string().refine((s) => {
  try {
    return new PublicKey(s).toBase58() === s;
  } catch {
    return false;
  }
}, "Endereço Solana inválido.");
const amount = z
  .string()
  .regex(/^\d+(\.\d+)?$/, "Quantidade inválida.")
  .max(40);
/** The public shape of an operation request. It deliberately has NO `quote`
 * field: zod drops unknown keys, so a client can never ask for (or fake) the
 * dollar world. Only the server writes `quote: "USDC"`, from the pool's own
 * mints (execution.ts createOperation, auto-grid-guard.ts). */
export const operationSchema = z
  .object({
    action: z.enum([
      "open",
      "add",
      "remove",
      "claim",
      "close",
      "create-pool",
      "swap",
      "reshape",
      "reposition",
    ]),
    pool: address.optional(),
    position: address.optional(),
    strategy: z.enum(["spot", "curve", "bidask", "bidask-spot"]).optional(),
    reshapeMode: z.enum(["full", "blocks"]).optional(),
    manualReposition: z.boolean().optional(),
    minBin: z.number().int().min(-443636).max(443636).optional(),
    maxBin: z.number().int().min(-443636).max(443636).optional(),
    amountX: amount.optional(),
    amountY: amount.optional(),
    removeBps: z.number().int().min(1).max(10000).optional(),
    removeFromBin: z.number().int().min(-443636).max(443636).optional(),
    removeToBin: z.number().int().min(-443636).max(443636).optional(),
    slippageBps: z.number().int().min(1).max(500),
    priorityFeeLamports: z.number().int().min(0).max(1000000),
    tokenX: address.optional(),
    tokenY: address.optional(),
    preset: address.optional(),
    initialPrice: amount.optional(),
    inputMint: address.optional(),
    outputMint: address.optional(),
    swapAmount: amount.optional(),
    followRange: z.boolean().optional(),
    followAnchorBin: z.number().int().min(-443636).max(443636).optional(),
    followLimits: followLimitsSchema.optional(),
    followTrigger: followTriggerSchema.optional(),
    exitTrigger: exitTriggerConfigSchema.optional(),
    zapOut: z.boolean().optional(),
    zapMaxPriceImpactBps: z.number().int().min(0).max(10000).optional(),
    zapMinOutputSol: amount.optional(),
    feesAbove: z.boolean().optional(),
    /** One token alone in a range that goes past the price (headroom.ts). */
    headroom: z.literal(true).optional(),
    /** The owner read the warning of a token whose issuer could switch on a
     * transfer hook (transfer-hook-allowlist.ts): required to open or add. */
    acceptHookRisk: z.literal(true).optional(),
    autoGrid: autoGridOpeningSchema.optional(),
  })
  .refine(
    (input) =>
      input.autoGrid === undefined ||
      (input.action === "open" &&
        input.followRange === true &&
        input.followTrigger === undefined &&
        !input.exitTrigger &&
        !input.feesAbove),
    "O Auto Grid é escolhido na abertura, com o acompanhamento e sem TP/SL ou taxas ao sair por cima.",
  )
  .refine(
    (input) => !input.autoGrid?.noSellBelowCost,
    "A opção de não vender abaixo do custo médio ainda não está disponível.",
  )
  .refine(
    (input) =>
      input.headroom === undefined ||
      (input.action === "open" && !input.followRange && !input.autoGrid),
    "A faixa com espaço acima é escolhida na abertura, sem o acompanhamento.",
  )
  .refine(
    (input) => !input.feesAbove || input.action === "open",
    "Taxas ao sair por cima é escolhida na abertura da posição.",
  )
  .refine(
    (input) =>
      input.followTrigger === undefined ||
      (input.action === "open" && input.followRange === true),
    "O gatilho do acompanhamento é escolhido na abertura com acompanhamento, ou no controle da posição.",
  )
  .refine(
    (input) =>
      input.action === "reposition"
        ? input.manualReposition === true &&
          !!input.pool &&
          !!input.position &&
          !!input.strategy &&
          !input.followRange &&
          !input.exitTrigger &&
          !input.zapOut &&
          input.amountX === undefined &&
          input.amountY === undefined &&
          input.removeBps === undefined &&
          input.inputMint === undefined &&
          input.outputMint === undefined &&
          input.swapAmount === undefined
        : !input.manualReposition,
    "Mover faixa exige uma posição existente e preset, sem aporte, swap ou automação.",
  )
  .refine(
    (input) =>
      (input.removeFromBin === undefined && input.removeToBin === undefined) ||
      (input.action === "remove" &&
        input.removeFromBin !== undefined &&
        input.removeToBin !== undefined &&
        input.removeFromBin <= input.removeToBin &&
        !input.zapOut),
    "A retirada por parte da faixa exige os dois bins, em ordem, e só vale para Retirar.",
  )
  .refine(
    (input) => input.exitTrigger === undefined || input.action === "open",
    "Configure o TP/SL na abertura ou no controle da posição existente.",
  )
  .refine(
    (input) => input.reshapeMode === undefined || input.action === "reshape",
    "O modo de redistribuição é exclusivo do reshape.",
  )
  .refine(
    (input) =>
      !input.zapOut ||
      input.action === "close" ||
      (input.action === "claim" && !!input.pool && !!input.position),
    "Zap Out exige encerramento completo da posição.",
  )
  .refine(
    (input) =>
      input.action !== "reshape" ||
      (!!input.pool &&
        !!input.position &&
        !!input.strategy &&
        !input.followRange &&
        input.amountX === undefined &&
        input.amountY === undefined &&
        input.removeBps === undefined &&
        input.inputMint === undefined &&
        input.outputMint === undefined &&
        input.swapAmount === undefined),
    "Reshape exige posição e preset, sem aporte, swap ou acompanhamento automático.",
  )
  .superRefine((input, context) => {
    // The expander's maximum against the range the opening plans: one not
    // above its width would never widen it (or pause at the first move).
    const width =
      input.followRange &&
      input.minBin !== undefined &&
      input.maxBin !== undefined
        ? input.maxBin - input.minBin + 1
        : undefined;
    const error = followExpanderWidthError(input.followLimits, width);
    if (error) context.addIssue({ code: "custom", message: error });
  });
export function message(error: unknown): string {
  if (error instanceof z.ZodError)
    return error.issues.map((i) => i.message).join(" ");
  if (error instanceof Error) return error.message.slice(0, 1000);
  return "Não foi possível concluir a operação.";
}
