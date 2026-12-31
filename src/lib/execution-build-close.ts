import { PublicKey } from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import BN from "bn.js";
import Decimal from "decimal.js";
import { network } from "./meteora";
import {
  atomicExitFailedBefore,
  atomicZapIneligibility,
} from "./atomic-zap-fallback";
import { keepsMint } from "./kept-tokens";
import { keepSymbol } from "./keep-mints";
import { get, operationsForPositions } from "./store";
import { binPrice } from "./math";
import { autoGridTransitWarning } from "./auto-grid-policy";
import { saleOutputOf } from "./sale-output";
import type { RangeFollowRule } from "./types";
import type { BuildContext } from "./execution";
import { required } from "./execution-common";

/** The bins a "remove" withdraws from: the whole position, or the part the
 * owner picked (removeFromBin/removeToBin), which must lie inside it. A
 * close always takes the whole range. */
export function removeRange(
  input: { action: string; removeFromBin?: number; removeToBin?: number },
  range: { lowerBinId: number; upperBinId: number },
  /** The pool's active bin and the position's bins now: a part the price
   * moved into since the owner picked it (it would hand over both tokens),
   * or one that holds nothing, is refused. */
  now: {
    activeId?: number;
    bins?: readonly {
      binId: number;
      positionXAmount: string;
      positionYAmount: string;
    }[];
  } = {},
): [number, number] {
  const { removeFromBin: from, removeToBin: to } = input;
  if (input.action !== "remove" || (from === undefined && to === undefined))
    return [range.lowerBinId, range.upperBinId];
  if (
    from === undefined ||
    to === undefined ||
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from > to ||
    from < range.lowerBinId ||
    to > range.upperBinId
  )
    throw new Error(
      `A parte escolhida (bins ${from}–${to}) não está dentro da posição (bins ${range.lowerBinId}–${range.upperBinId}). Nada foi feito.`,
    );
  const whole = from === range.lowerBinId && to === range.upperBinId;
  if (
    !whole &&
    now.activeId !== undefined &&
    now.activeId >= from &&
    now.activeId <= to
  )
    throw new Error(
      `O preço mudou e agora está dentro da parte escolhida (bin ${now.activeId}): ela entregaria os dois tokens. Escolha a parte de novo. Nada foi feito.`,
    );
  const inside = now.bins?.filter((b) => b.binId >= from && b.binId <= to);
  if (
    now.bins?.length &&
    inside!.every(
      (b) =>
        new Decimal(b.positionXAmount || 0).isZero() &&
        new Decimal(b.positionYAmount || 0).isZero(),
    )
  )
    throw new Error(
      `Os bins ${from}–${to} desta posição estão vazios: não há o que retirar ali. Nada foi feito.`,
    );
  return [from, to];
}

/** buildOperation's "remove", "close" and "claim" (Zap Out and "Coletar +
 * vender" included): the withdrawal, its details and summary, the PnL card's
 * bin distribution of a close and the request of an atomic Zap Out. */
export async function buildCloseAction(build: BuildContext) {
  const {
    input,
    wallet,
    exitPreview,
    options,
    user,
    previewRead,
    pool,
    info,
    details,
    worldQuote,
  } = build;
  const position =
    previewRead?.position ??
    (await pool.getPosition(
      new PublicKey(required(input.position, "Posição")),
    ));
  if (!position.positionData.owner.equals(user))
    throw new Error("Essa posição não pertence à carteira conectada.");
  details.feeOwner = position.positionData.feeOwner.equals(PublicKey.default)
    ? user.toBase58()
    : position.positionData.feeOwner.toBase58();
  if (input.action === "close") {
    const d = position.positionData;
    Object.assign(details, {
      minBin: d.lowerBinId,
      maxBin: d.upperBinId,
      bins: d.upperBinId - d.lowerBinId + 1,
      minPrice: binPrice(
        d.lowerBinId,
        info.binStep,
        info.x.decimals,
        info.y.decimals,
      ),
      maxPrice: binPrice(
        d.upperBinId,
        info.binStep,
        info.x.decimals,
        info.y.decimals,
      ),
    });
    // Group contiguous bins for the export without storing token amounts.
    const size = Math.max(1, Math.ceil((d.upperBinId - d.lowerBinId + 1) / 70));
    const groups = new Map<
      number,
      { minBin: number; maxBin: number; amount: Decimal }
    >();
    for (const bin of d.positionBinData) {
      const index = Math.floor((bin.binId - d.lowerBinId) / size);
      const group = groups.get(index) || {
        minBin: d.lowerBinId + index * size,
        maxBin: Math.min(d.upperBinId, d.lowerBinId + (index + 1) * size - 1),
        amount: new Decimal(0),
      };
      group.amount = group.amount.plus(bin.positionLiquidity);
      groups.set(index, group);
    }
    const total = Decimal.sum(0, ...[...groups.values()].map((g) => g.amount));
    build.pnlCardSnapshot = {
      distribution: [...groups.values()].map((g) => ({
        minBin: g.minBin,
        maxBin: g.maxBin,
        weight: total.gt(0) ? g.amount.div(total).toNumber() : 0,
      })),
    };
  }
  if (input.action === "claim")
    build.transactions = await pool.claimAllRewardsByPosition({
      owner: user,
      position,
    });
  else if (input.action === "remove" || input.action === "close") {
    const d = position.positionData;
    if (
      new Decimal(d.totalXAmount).isZero() &&
      new Decimal(d.totalYAmount).isZero()
    ) {
      if (input.action !== "close")
        throw new Error("A posição não possui liquidez.");
      const claims =
        !d.feeX.isZero() ||
        !d.feeY.isZero() ||
        !d.rewardOne.isZero() ||
        !d.rewardTwo.isZero();
      if (claims)
        build.transactions.push(
          ...(await pool.claimAllRewardsByPosition({
            owner: user,
            position,
          })),
        );
      build.transactions.push(
        await pool.closePosition({ owner: user, position }),
      );
      // Nothing is withdrawn or collected by this plan: the account is
      // closed and its rent returns (the program refuses to close a
      // position that holds liquidity). Said on the plan itself, for
      // whoever must only ever close an empty position
      // (opening-aftermath.ts).
      if (!claims) details.emptyPositionClose = true;
    } else {
      const [fromBinId, toBinId] = removeRange(input, d, {
        activeId: pool.lbPair?.activeId,
        bins: d.positionBinData,
      });
      if (input.action === "remove" && pool.lbPair)
        details.activeId = pool.lbPair.activeId;
      build.transactions = await pool.removeLiquidity({
        user,
        position: position.publicKey,
        fromBinId,
        toBinId,
        bps: new BN(
          input.action === "close" ? 10000 : input.removeBps || 10000,
        ),
        shouldClaimAndClose: input.action === "close",
      });
      if (input.action === "remove" && input.removeFromBin !== undefined)
        Object.assign(details, {
          removeFromBin: fromBinId,
          removeToBin: toBinId,
        });
    }
  }
  details.position = position.publicKey.toBase58();
  // A claim sale is always sequential: claim, then receipt-sized swaps.
  if (input.zapOut && input.action === "close") {
    const d = position.positionData;
    const solIsX = pool.tokenX.publicKey.equals(NATIVE_MINT);
    const solIsY = pool.tokenY.publicKey.equals(NATIVE_MINT);
    const amountX = new BN(d.totalXAmount).add(d.feeX);
    const amountY = new BN(d.totalYAmount).add(d.feeY);
    const amount = solIsX ? amountY : amountX;
    const active = pool.lbPair.activeId;
    // A new plan after an atomic revert of this position goes by steps. So
    // does the one after a TP/SL's atomic exit that its rule gave up
    // because the quote lapsed unlanded (position-exit-retry
    // rebuildLapsedExit): steps are renewed, an atomic quote is not.
    const atomicReverted = (
      await operationsForPositions(wallet, [position.publicKey.toBase58()])
    ).some((op) => atomicExitFailedBefore(op, network));
    const ineligible = atomicZapIneligibility({
      previewReady: exitPreview?.status === "ready",
      hasSolPair: solIsX !== solIsY,
      bins: d.upperBinId - d.lowerBinId + 1,
      hasRewards: !d.rewardOne.isZero() || !d.rewardTwo.isZero(),
      ownsFees: details.feeOwner === wallet,
      standardTokens: [pool.tokenX, pool.tokenY].every(
        (token) =>
          token.owner.equals(TOKEN_PROGRAM_ID) ||
          token.owner.equals(TOKEN_2022_PROGRAM_ID),
      ),
      hasTokensToSwap: !amount.isZero(),
      inRange: d.lowerBinId <= active && active <= d.upperBinId,
      atomicReverted,
      // A marked token of this pool sends the exit by steps: only
      // there a token is withdrawn and left unsold (zap-out.ts).
      keepsToken: [pool.tokenX, pool.tokenY].some((token) =>
        keepsMint({ input }, token.publicKey.toBase58()),
      ),
    });
    if (ineligible) Object.assign(details, ineligible);
    else
      build.atomicRequest = {
        inputMint: solIsX ? pool.tokenY.publicKey : pool.tokenX.publicKey,
        inputTokenProgram: solIsX ? pool.tokenY.owner : pool.tokenX.owner,
        amountAtomic: amount.toString(),
        nativeAmountAtomic: (solIsX ? amountX : amountY).toString(),
        // The Meteora route sells through this same pool (its pair
        // with SOL is checked again by the route).
        pool,
      };
  }
  build.summary =
    input.action === "claim"
      ? input.zapOut
        ? `Coletar + vender em ${info.name}: coletar taxas e recompensas e vender os tokens coletados para ${saleOutputOf(worldQuote).name} pela Jupiter. Outros saldos não são vendidos.`
        : `Coletar taxas e recompensas de ${info.name}.`
      : input.action === "close"
        ? input.zapOut
          ? `Zap Out de ${info.name}: retirar toda a liquidez, coletar taxas/recompensas e converter os tokens recebidos para ${saleOutputOf(worldQuote).name} pela Jupiter. Tolerância de preço ${input.slippageBps / 100}% e taxa de prioridade de até ${input.priorityFeeLamports} lamports por swap. Outros saldos não serão vendidos.`
          : details.emptyPositionClose === true
            ? `Fechar a posição vazia de ${info.name}: nada é retirado e o rent da conta volta para a carteira.`
            : `Retirar liquidez, coletar e fechar ${info.name}. Os tokens recebidos permanecem na carteira.`
        : input.removeFromBin !== undefined
          ? `Retirar ${(input.removeBps || 10000) / 100}% da liquidez dos bins ${details.removeFromBin}–${details.removeToBin} de ${info.name} (o resto da faixa fica como está).`
          : `Retirar ${(input.removeBps || 10000) / 100}% da liquidez de ${info.name}.`;
  // The owner's mark as written on this plan: said in the reviewed
  // summary (which the review hash covers).
  if (input.zapOut && (input.action === "close" || input.action === "claim")) {
    const kept = [info.x, info.y]
      .filter((token) => keepsMint({ input }, token.mint))
      .map((token) => keepSymbol(token.symbol, token.mint));
    if (kept.length)
      build.summary += ` ${kept.join(" e ")} ${kept.length === 1 ? "fica" : "ficam"} na carteira: você marcou para não vender.`;
  }
  // A wide Auto Grid left in the middle of a rebalance in blocks: what
  // its earlier blocks handed to the wallet stays there, said in the
  // reviewed summary (never a refusal).
  if (input.action === "close" || input.action === "remove") {
    const gridRule = await get<RangeFollowRule>(
      "range-follow",
      `${wallet}:${input.position}`,
      wallet,
    ).catch(() => null);
    const transit = gridRule?.endedAt
      ? undefined
      : autoGridTransitWarning(gridRule ?? {}, "close", info.x.symbol);
    if (transit) build.summary += ` ${transit}`;
    // The close of an Auto Grid position says so: the panel's closed
    // list keeps it with the Auto Grid once the rule is archived and
    // purged (panel-summary closedKinds), a grid switched on over a
    // position that already existed included (its opening was plain).
    // "Fechar e vender" ends the rule first: its caller says it.
    if (
      input.action === "close" &&
      (options.autoGrid || (gridRule?.grid && !gridRule.endedAt))
    )
      details.autoGrid = true;
  }
}
