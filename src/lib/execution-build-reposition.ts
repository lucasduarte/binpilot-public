import { viewRange } from "./grid-mirror";
import { followStrategy } from "./auto-grid-policy";
import { RefusalError } from "./refusal";
import { network, assertPoolTokensSupported } from "./meteora";
import { get, operationsForPositions } from "./store";
import { binPrice } from "./math";
import { buildFollowRebalance, buildManualRebalance } from "./follow-rebalance";
import { assertDualLink } from "./auto-grid-dual-guard";
import { buildDualMove } from "./auto-grid-dual-move";
import { dualStrategyOf } from "./auto-grid-dual-policy";
import type { RangeFollowRule } from "./types";
import type { BuildContext } from "./execution";
import { required } from "./execution-common";
import { claimedFeeDetails } from "./claimed-fees";

/** buildOperation's "reposition": the owner's manual move, the dual's move
 * or the follower's, with their transactions, details and summary (and, for
 * the follower, what the move was built for). */
export async function buildRepositionAction(build: BuildContext) {
  const {
    input,
    wallet,
    options,
    c,
    address,
    pool,
    info,
    details,
    worldQuote,
  } = build;
  if (input.manualReposition) {
    const pending = (
      await operationsForPositions(wallet, [
        required(input.position, "Posição"),
      ])
    ).filter(
      (op) =>
        op.network === network &&
        op.input.position === input.position &&
        op.status !== "completed" &&
        op.steps.some((s) => s.signature),
    );
    for (const op of pending) {
      if (!op.cancelledAt && op.status !== "cancelled")
        throw new RefusalError(
          "pending",
          "Conclua ou cancele a operação pendente desta posição antes de mover a faixa.",
        );
      const { assertPositionExitAttemptsResolved } = await import(
        "./position-exit-resolution"
      );
      await assertPositionExitAttemptsResolved(op);
    }
    const built = await buildManualRebalance(
      {
        wallet,
        pool: address,
        position: required(input.position, "Posição"),
        strategy: required(input.strategy, "Preset"),
      },
      { client: pool, slippageBps: input.slippageBps },
    );
    input.minBin = built.range.minBin;
    input.maxBin = built.range.maxBin;
    build.transactions = built.transactions;
    Object.assign(details, built.range, {
      maxActiveBinSlippage: built.maxActiveBinSlippage,
      manualReposition: true,
      position: input.position,
      previousMinBin: built.previousMinBin,
      previousMaxBin: built.previousMaxBin,
      activeId: built.active,
      strategy: input.strategy,
      bins: built.range.maxBin - built.range.minBin + 1,
      rentEstimateSol: built.rentEstimateSol,
      claimsEarnings: built.claimsEarnings,
      minPrice: binPrice(
        built.range.minBin,
        info.binStep,
        info.x.decimals,
        info.y.decimals,
      ),
      maxPrice: binPrice(
        built.range.maxBin,
        info.binStep,
        info.x.decimals,
        info.y.decimals,
      ),
    });
    build.summary = `Mover ${info.name} para abaixo do preço atual, mantendo a posição e somente SOL.${built.claimsEarnings ? " Taxas e recompensas acumuladas são coletadas para a carteira na mesma transação." : ""}`;
  } else if (input.autoGridDual) {
    // The dual's own move: the whole band redrawn around the price, with
    // what the position holds, in one transaction (auto-grid-dual-move.ts).
    const dual = input.autoGridDual;
    if (dual.kind !== "move")
      throw new Error("Operação do Auto Grid dual inválida.");
    const rule = await assertDualLink(
      input,
      wallet,
      address,
      options.refreshOf,
    );
    await assertPoolTokensSupported(c, pool);
    const built = await buildDualMove(rule, dual.direction, {
      client: pool,
      slippageBps: input.slippageBps,
    });
    input.minBin = built.range.minBin;
    input.maxBin = built.range.maxBin;
    input.strategy = dualStrategyOf(rule.settings.shape);
    build.transactions = built.transactions;
    Object.assign(details, built.range, {
      maxActiveBinSlippage: built.maxActiveBinSlippage,
      rentEstimateSol: built.rentEstimateSol,
      position: rule.position,
      activeId: built.active,
      strategy: input.strategy,
      bins: built.range.maxBin - built.range.minBin + 1,
      autoGridDual: true,
      dualRuleId: rule.id,
      dualDirection: dual.direction,
      claimsEarnings: built.claimsEarnings,
      ...(built.claimedFees
        ? claimedFeeDetails(built.claimedFees, {
            x: info.x.decimals,
            y: info.y.decimals,
          })
        : {}),
      previousMinBin: built.previousMinBin,
      previousMaxBin: built.previousMaxBin,
      minPrice: binPrice(
        built.range.minBin,
        info.binStep,
        info.x.decimals,
        info.y.decimals,
      ),
      maxPrice: binPrice(
        built.range.maxBin,
        info.binStep,
        info.x.decimals,
        info.y.decimals,
      ),
    });
    build.summary = `Auto Grid dual ${info.name}: mover a faixa ${dual.direction === "up" ? "para cima" : "para baixo"}, em volta do preço atual, com o que a posição tem (${info.x.symbol} e ${info.y.symbol}), sem swap e sem aporte adicional.${built.claimsEarnings ? " Taxas acumuladas são coletadas para a carteira na mesma transação." : ""}`;
  } else {
    const rule = await get<RangeFollowRule>(
      "range-follow",
      required(input.followRuleId, "Acompanhamento"),
      wallet,
    );
    if (
      !rule ||
      rule.state !== "watching" ||
      rule.position !== input.position ||
      rule.pool !== address
    )
      throw new Error("Acompanhamento inativo ou posição diferente.");
    const built = await buildFollowRebalance(rule, {
      client: pool,
      slippageBps: input.slippageBps,
    });
    input.minBin = built.range.minBin;
    input.maxBin = built.range.maxBin;
    input.strategy = followStrategy(rule);
    build.transactions = built.transactions;
    // In the rule's view (mirrored for a SOL-TOKEN Auto Grid: grid-mirror.ts):
    // what the follower compares with its own reads.
    build.followMoveBuilt = {
      activeId: built.view.active,
      maxActiveBinSlippage: built.maxActiveBinSlippage,
      previousMaxBin: viewRange(rule, {
        minBin: built.previousMinBin,
        maxBin: built.previousMaxBin,
      }).maxBin,
    };
    Object.assign(details, built.range, {
      maxActiveBinSlippage: built.maxActiveBinSlippage,
      // An expansion (modo expander) also pays the rent of the wider
      // position account: reserved by the daily budget like the rest.
      rentEstimateSol: built.expand
        ? built.rentEstimateSol + (built.positionRentSol ?? 0)
        : built.rentEstimateSol,
      // Its parts, for the follower's budget notice.
      binArrayCount: built.binArrayCount,
      bitmapExtensionCostSol: built.bitmapExtensionCostSol,
      position: rule.position,
      activeId: built.active,
      strategy: followStrategy(rule),
      bins: built.expand
        ? built.range.maxBin - built.range.minBin + 1
        : rule.width,
      followRuleId: rule.id,
      claimsEarnings: built.claimsEarnings,
      ...(built.claimedFees
        ? claimedFeeDetails(built.claimedFees, {
            x: info.x.decimals,
            y: info.y.decimals,
          })
        : {}),
      ...(built.expand
        ? {
            expand: true,
            previousMinBin: built.previousMinBin,
            previousMaxBin: built.previousMaxBin,
            positionRentSol: built.positionRentSol ?? 0,
          }
        : {}),
    });
    build.summary = built.expand
      ? `Acompanhar ${info.name} (modo expander): alargar a faixa até perto do preço, mantendo o piso, somente em ${worldQuote === "USDC" ? "USDC" : "SOL"}, sem swap e sem aporte adicional.${built.claimsEarnings ? " Taxas acumuladas são coletadas para a carteira na mesma transação." : ""}`
      : `Acompanhar ${info.name}: mover a faixa somente em ${worldQuote === "USDC" ? "USDC" : "SOL"}, sem swap e sem aporte adicional.${built.claimsEarnings ? " Taxas acumuladas são coletadas para a carteira na mesma transação." : ""}`;
  }
}
