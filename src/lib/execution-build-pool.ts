import { PublicKey } from "@solana/web3.js";
import { RefusalError } from "./refusal";
import { hookRiskGate } from "./transfer-hook-allowlist";
import { assertPoolHookProfiles } from "./transfer-hook-allowance";
import DLMM from "./sdk";
import {
  rpc,
  opt,
  poolClient,
  poolInfo,
  withResolvedSymbols,
  assertPoolTokensSupported,
} from "./meteora";
import { takeExitPreviewRead } from "./exit-preview";
import { binPrice } from "./math";
import { transferTaxDetails, tokenTransferTax } from "./token-transfer-tax";
import { dualOpensWithoutQuote } from "./auto-grid-dual-guard";
import {
  assertQuoteDecimals,
  assertUsdcAdmission,
  assertUsdcFollowerLink,
  assertUsdcExitLink,
  assertUsdcInputAllowed,
  isPlainDollarOpen,
  assertUsdcOpenLimits,
  inputQuote,
} from "./auto-grid-guard";
import { assertStoredQuoteMatches, quoteOfPool } from "./quote";
import type { OperationInput, Operation, ExitPreview } from "./types";
import { required } from "./execution-common";
import { observePoolBins } from "./pool-bin-motion";
import { reshapePool } from "./reshape-prefetch";

/** buildOperation's read of the pool every action but "create-pool" builds
 * on: the client (reused from a TP/SL preview when it has one), the token
 * checks of a new deposit, the details of the pool and its world (SOL or
 * USDC) with that world's checks. Marks `input.quote` for USDC (the
 * caller's own copy of the input). */
export async function readBuildPool(
  input: OperationInput,
  wallet: string,
  exitPreview: ExitPreview | undefined,
  c: ReturnType<typeof rpc>,
) {
  const address = required(input.pool, "Pool");
  // Reposition builders reuse this client (no second DLMM.create); like
  // reshape they never wrap SOL. A TP/SL Zap Out reuses its preview's read.
  const previewRead =
    input.action === "close" || (input.action === "claim" && input.zapOut)
      ? takeExitPreviewRead(exitPreview, address, input.position)
      : undefined;
  const pool =
    input.action === "reshape" &&
    input.position &&
    !input.gridBlock &&
    !input.reshapeBlock &&
    (!input.reshapeMode || input.reshapeMode === "full") &&
    !input.followRange
      ? await reshapePool(
          c,
          new PublicKey(address),
          new PublicKey(input.position),
          new PublicKey(wallet),
          opt,
        )
      : input.action === "reshape" || input.action === "reposition"
        ? await DLMM.create(c, new PublicKey(address), {
            ...opt,
            skipSolWrappingOperation: true,
          })
        : (previewRead?.client ?? (await poolClient(address)));
  // A move of a position that already carries a token of the owner's
  // transfer-hook allowlist (reshape, reposition, the follower's and the
  // Auto Grid's moves, "Rebalancear agora"): the pinned profile is judged
  // on the mints this client just read (no RPC of its own), every time. A
  // changed profile is a typed refusal the follower turns into one pause.
  // Exits (remove, close, claim, Zap Out, sales) never come through here.
  if (input.action === "reshape" || input.action === "reposition")
    assertPoolHookProfiles(pool);
  // Tickers are cosmetic: automations and moves (whose client is reused
  // below) never wait for them (cached only). New deposits validate the
  // mints the client already read (Token-2022 badge lookup only);
  // withdrawals and SOL-only moves need no check.
  const cachedTickers = !!(
    input.exitRuleId ||
    input.followRuleId ||
    input.action === "reshape" ||
    input.action === "reposition"
  );
  const [info, supported] = await Promise.all([
    poolInfo(address, pool).then((value) =>
      cachedTickers ? value : withResolvedSymbols(value),
    ),
    ["open", "add", "reshape"].includes(input.action)
      ? assertPoolTokensSupported(c, pool)
      : undefined,
  ]);
  // A token of the owner's transfer-hook allowlist (its issuer could switch
  // on a hook): a NEW deposit is built only with the owner's acknowledgement
  // (the panel's "Entendi o risco", the Telegram review, --accept-hook-risk).
  // A reshape moves a position that already carries it; exits never come
  // here, so a sale or a withdrawal is never held by this.
  const hookRiskSymbols = [info.x, info.y]
    .filter((token) => supported?.hookRiskMints.includes(token.mint))
    .map((token) => token.symbol || token.mint.slice(0, 5));
  const hookRefusal = hookRiskGate(input, hookRiskSymbols);
  if (hookRefusal) throw new RefusalError("limit", hookRefusal);
  if (input.followRange || input.action === "open" || input.action === "add") {
    // Metadata reads may take time. Refresh the SDK itself before anchoring
    // the followed opening, so the range and strategy use one fresh snapshot.
    await pool.refetchStates();
    const epoch = pool.clock?.epoch
      ? BigInt(pool.clock.epoch.toString())
      : undefined;
    info.x.transferTax = tokenTransferTax(pool.tokenX.mint, epoch);
    info.y.transferTax = tokenTransferTax(pool.tokenY.mint, epoch);
    info.activeId = pool.lbPair.activeId;
    info.price = binPrice(
      info.activeId,
      info.binStep,
      info.x.decimals,
      info.y.decimals,
    );
  }
  observePoolBins(
    c,
    address,
    pool.lbPair,
    Number(pool.clock?.slot?.toString()),
  );
  const details: Operation["details"] = {
    pool: address,
    name: info.name,
    price: info.price,
    activeId: pool.lbPair.activeId,
    tokenX: info.x.mint,
    tokenY: info.y.mint,
    symbolX: info.x.symbol,
    symbolY: info.y.symbol,
    binStep: info.binStep,
    baseFeePercent: info.fee,
    poolTvlUsd: info.tvl,
    ...transferTaxDetails(info.x, info.y),
    ...(hookRiskSymbols.length
      ? { tokenHookRisks: hookRiskSymbols.join(", ") }
      : {}),
  };
  // The pool's own mints decide the world (never the input's say-so, and
  // NEVER the token's price: a grid opened at $0.50 is still a dollar
  // grid at $0.99). SOL pools and pools of no world: nothing below runs
  // (today's behaviour); a stored `quote` that the pool contradicts is
  // refused. The price band applies only to the admission of a NEW opening.
  const poolShape = {
    x: { mint: info.x.mint, symbol: info.x.symbol },
    y: { mint: info.y.mint },
    price: info.price,
  };
  const worldQuote = quoteOfPool(poolShape);
  // (An input without a mark is the normal way in: the server writes it.)
  if (input.quote !== undefined)
    assertStoredQuoteMatches(input.quote, worldQuote, "a operação");
  // The pair the input declared (if any) must be the pool's: a USDC pair
  // on a SOL pool, or the reverse, is a mix of the two worlds.
  const declared = inputQuote(input);
  if (
    declared !== undefined &&
    declared !== worldQuote &&
    (declared === "USDC" || worldQuote === "USDC")
  )
    assertStoredQuoteMatches(declared, worldQuote, "o par de tokens");
  if (worldQuote === "USDC") {
    assertUsdcInputAllowed(input);
    await assertUsdcFollowerLink(input, wallet);
    await assertUsdcExitLink(input, wallet);
    assertUsdcAdmission(input, poolShape);
    assertQuoteDecimals("USDC", info.y.decimals);
    // USDC counts as $1 (its peg): the amount IS the dollar value, no
    // price is read. Amounts are read with the pool's own decimals below,
    // which the assert above pinned to 6.
    if (
      (input.action === "open" || input.action === "add") &&
      // A dual of a single token with no USDC: no dollars to judge.
      !dualOpensWithoutQuote(input)
    )
      await assertUsdcOpenLimits(input.amountY, wallet, undefined, undefined, {
        action: input.action,
        // A plain position's token side, at the price read above.
        ...(isPlainDollarOpen(input)
          ? { token: { amountX: input.amountX, price: info.price } }
          : {}),
      });
    input.quote = "USDC";
  }
  return { address, previewRead, pool, info, details, worldQuote };
}
