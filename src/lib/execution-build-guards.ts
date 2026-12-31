import { network } from "./meteora";
import {
  assertAutoGridDualAllows,
  assertDualInputShape,
  pauseDualForExit,
} from "./auto-grid-dual-guard";
import { assertAutoGridDualEnabled } from "./auto-grid-dual-flag";
import { assertAutoGridAllows } from "./auto-grid-guard";
import { runtimeSettings } from "./runtime-config";
import { exitTriggerConfigSchema } from "./position-exit-policy";
import type { OperationInput } from "./types";
import type { BuildOptions } from "./execution";

/** buildOperation's checks of the request before anything is read: the
 * actions it never builds, the Auto Grid (and dual) gates, and the input
 * shapes each mode admits. Normalizes `input.exitTrigger` in place (the
 * caller's own copy of the input). */
export async function assertBuildInput(
  input: OperationInput,
  wallet: string,
  options: BuildOptions,
) {
  // Before anything is read: a burn has its own planner (dust-burn-io.ts),
  // reached only from the manual wallet sweep.
  if (input.action === "burn")
    throw new Error("A queima de poeira só é preparada pela varredura manual.");
  if (input.action === "limit-order" || input.limitOrder)
    throw new Error("A venda na rede só é preparada pelo seu próprio fluxo.");
  // An Auto Grid position: withdraw only, and its range is the grid's own
  // (auto-grid-guard.ts). Every planner passes here.
  await assertAutoGridAllows(input, wallet);
  // An Auto Grid dual position: its range is the dual's own (a manual move
  // or redistribution is refused), and its operations pass only while the
  // dual is switched on and are shaped as the dual writes them.
  await assertAutoGridDualAllows(input, wallet);
  // A ladder's part (split-ladder-*.ts): no reshape, move or added capital
  // from anywhere (panel, bot, typed command).
  if (
    !input.splitLadderPart &&
    (input.action === "reshape" ||
      input.action === "reposition" ||
      input.action === "add")
  )
    await (
      await import("./split-ladder-store")
    ).assertNotSplitLadderPart(wallet, input.position);
  // An exit built by a planner that stores it here (persist) on a dual
  // position pauses the dual at the plan. The owner's reviews (panel, bot)
  // are built with persist false and stored by the command layer: they pause
  // the dual only when sent (reservePositionExecution), so a move of the dual
  // between the review and the send makes the exit fail and be reviewed
  // again, nothing lost. A preview pauses nothing. Never holds the exit.
  if (options.persist !== false)
    await pauseDualForExit({ wallet, input, id: "" }).catch(() => undefined);
  if (input.autoGridDual) {
    assertAutoGridDualEnabled();
    assertDualInputShape(input);
  }
  const decimal = (value: unknown) =>
    typeof value === "string" && /^-?\d{1,40}$/.test(value);
  const targetShape = (target: unknown) => {
    const t = target as Record<string, unknown> | null;
    return (
      typeof t === "object" &&
      t !== null &&
      Number.isSafeInteger(t.anchor) &&
      typeof t.favorX === "boolean" &&
      (["x0", "y0", "deltaX", "deltaY", "totalX", "totalY"] as const).every(
        (key) => decimal(t[key]),
      )
    );
  };
  if (input.splitLadderPart !== undefined) {
    const part = input.splitLadderPart;
    if (
      input.action !== "open" ||
      typeof part !== "object" ||
      part === null ||
      typeof part.ladderId !== "string" ||
      !Number.isSafeInteger(part.part) ||
      part.part < 0 ||
      typeof part.target !== "object" ||
      part.target === null ||
      !Number.isSafeInteger(part.target.anchor) ||
      typeof part.target.favorX !== "boolean" ||
      (part.solSide !== undefined && part.solSide !== "x") ||
      !(["x0", "y0", "deltaX", "deltaY", "totalX", "totalY"] as const).every(
        (key) => decimal(part.target[key]),
      )
    )
      throw new Error("Parte da escada inválida.");
  }
  if (input.nextFloor !== undefined) {
    // A "próximo andar" (next-floor.ts): an opening of its own line, with
    // nothing else riding on it (no ladder, Auto Grid, follower or TP/SL).
    const floor = input.nextFloor;
    if (
      input.action !== "open" ||
      input.splitLadderPart !== undefined ||
      typeof floor !== "object" ||
      floor === null ||
      typeof floor.source !== "string" ||
      floor.source.length < 32 ||
      floor.source.length > 44 ||
      (floor.solSide !== undefined && floor.solSide !== "x") ||
      !targetShape(floor.target)
    )
      throw new Error("Próximo andar inválido.");
  }
  // Room above the price (headroom.ts): an opening of one token, with no
  // follower and no other special opening (an Auto Grid has its own setting).
  if (
    input.headroom !== undefined &&
    (input.headroom !== true ||
      input.action !== "open" ||
      input.followRange ||
      input.autoGrid ||
      input.autoGridDual ||
      input.splitLadderPart !== undefined ||
      input.nextFloor !== undefined)
  )
    throw new Error("Abertura com espaço acima inválida.");
  if (
    input.manualReposition &&
    (input.action !== "reposition" ||
      input.followRuleId ||
      input.followRange ||
      input.exitRuleId ||
      input.exitTrigger ||
      input.zapOut ||
      input.amountX !== undefined ||
      input.amountY !== undefined ||
      input.swapAmount !== undefined ||
      input.inputMint ||
      input.outputMint ||
      input.removeBps !== undefined)
  )
    throw new Error(
      "Movimento manual não pode incluir automação, aporte ou swap.",
    );
  if (input.exitTrigger) {
    if (
      input.action !== "open" ||
      network !== "mainnet-beta" ||
      !runtimeSettings().jupiterApiKey
    )
      throw new Error(
        "TP/SL exige abertura na mainnet e chave Jupiter configurada para a saída em SOL.",
      );
    input.exitTrigger = exitTriggerConfigSchema.parse(input.exitTrigger);
  }
  if (
    (input.rebalanceNowAt !== undefined && input.rebalanceNow !== true) ||
    (input.rebalanceNow !== undefined &&
      (input.rebalanceNow !== true ||
        input.action !== "reshape" ||
        !input.followRuleId))
  )
    throw new Error(
      "Rebalancear agora é exclusivo do rebalanceamento do Auto Grid.",
    );
  if (
    input.belowFloorExit !== undefined &&
    (input.belowFloorExit !== true ||
      input.action !== "reshape" ||
      !input.followRuleId ||
      input.rebalanceNow !== undefined)
  )
    throw new Error(
      "A redistribuição abaixo do piso é exclusiva do rebalanceamento do Auto Grid.",
    );
  if (
    input.finishHalf !== undefined &&
    (input.finishHalf !== true ||
      input.action !== "reshape" ||
      !input.followRuleId ||
      input.rebalanceNow !== undefined ||
      input.belowFloorExit !== undefined)
  )
    throw new Error(
      "Refazer o lado que falta é exclusivo do rebalanceamento do Auto Grid.",
    );
  if (
    input.gridBlock !== undefined &&
    (input.action !== "reshape" ||
      !input.followRuleId ||
      input.rebalanceNow !== undefined ||
      input.belowFloorExit !== undefined ||
      input.finishHalf !== undefined ||
      (input.reshapeMode !== undefined && input.reshapeMode !== "full") ||
      options.reshapeRanges ||
      typeof input.gridBlock.episode !== "string" ||
      !Number.isSafeInteger(input.gridBlock.step) ||
      input.gridBlock.step < 0)
  )
    throw new Error(
      "O bloco de rebalanceamento é exclusivo do Auto Grid em blocos.",
    );
  if (
    input.reshapeBlock !== undefined &&
    (input.action !== "reshape" ||
      input.followRuleId ||
      input.autoGridDual ||
      input.gridBlock !== undefined ||
      input.rebalanceNow !== undefined ||
      input.belowFloorExit !== undefined ||
      input.finishHalf !== undefined ||
      (input.reshapeMode !== undefined && input.reshapeMode !== "full") ||
      options.reshapeRanges ||
      typeof input.reshapeBlock.operation !== "string" ||
      typeof input.reshapeBlock.episode !== "string" ||
      !Number.isSafeInteger(input.reshapeBlock.step) ||
      input.reshapeBlock.step < 0)
  )
    throw new Error(
      "O bloco é exclusivo da redistribuição em blocos com uma rampa só.",
    );
  if (options.reshapeRanges && input.action !== "reshape")
    throw new Error("Seleção de blocos é exclusiva para redistribuição.");
  // "sides" is the Auto Grid rebalance of a range too wide for one
  // transaction of compute: only its own follower asks for it.
  if (
    input.reshapeMode === "sides" &&
    (input.action !== "reshape" || (!input.followRuleId && !input.autoGridDual))
  )
    throw new Error(
      "A redistribuição em duas etapas é exclusiva do rebalanceamento do Auto Grid.",
    );
  if (input.openingMode === "parallel" && input.action !== "open")
    throw new Error("O modo paralelo é exclusivo para novas posições.");
  if (
    input.action === "reshape" &&
    (input.amountX !== undefined ||
      input.amountY !== undefined ||
      input.removeBps !== undefined ||
      input.followRange ||
      input.inputMint ||
      input.outputMint ||
      input.swapAmount)
  )
    throw new Error(
      "Reshape redistribui somente a liquidez da posição, sem aporte ou swap.",
    );
  if (
    input.zapOut &&
    ((input.action !== "close" && input.action !== "claim") ||
      network !== "mainnet-beta" ||
      !runtimeSettings().jupiterApiKey)
  )
    throw new Error(
      input.action === "claim"
        ? "Coletar + vender exige mainnet e chave Jupiter configurada."
        : "Zap Out exige encerramento completo na mainnet e chave Jupiter configurada.",
    );
}
