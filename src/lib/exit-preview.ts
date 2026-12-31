import { RefusalError, UNQUOTED_SALE } from "./refusal";
import Decimal from "decimal.js";
import { PublicKey } from "@solana/web3.js";
import { poolClient, poolInfo, withResolvedSymbols } from "./meteora";
import {
  DEFAULT_ZAP_IMPACT_BPS,
  enforceExitQuote,
  quoteExitToken,
} from "./jupiter";
import { estimatedTipLamports } from "./transaction-delivery";
import { SOL } from "./tokens";
import { saleOutputOf, type SaleOutput } from "./sale-output";
import { quoteOfPool, type Quote } from "./quote";
import { assertUsdcInputAllowed } from "./auto-grid-guard";
import {
  CLAIM_DUST_LAMPORTS,
  CLAIM_DUST_REASON,
  CLAIM_DUST_USDC_ATOMIC,
} from "./claim-sale";
import { KEPT_BY_OWNER, keptMints } from "./kept-tokens";
import { toAtomic } from "./math";
import type {
  ExitPreview,
  Operation,
  OperationInput,
  PositionExitRule,
} from "./types";
import { get, list, replace, replacePair } from "./store";
import { rpc } from "./meteora";
import { positionExitId } from "./position-exit-access";
import { assertPositionExitAttemptsResolved } from "./position-exit-resolution";
import { expiryEntry, proveExpired } from "./transaction-rpc";
import { assertReviewHasMinimum, zapOutReviewable } from "./approved-sale";
import { logSwallowed } from "./diagnostic-log";

// Compatible atomic exits use zero-initialized temporary token accounts and
// the Meteora Zap amount patcher. Other exits use finalized receipt deltas.

const atomic = (value: string) => {
  if (!/^\d+$/.test(value))
    throw new Error("Quantidade atômica inválida na saída.");
  return BigInt(value);
};
const sol = (value: bigint) => new Decimal(value.toString()).div(1e9).toFixed();
/** An amount in the sale's output unit (SOL: `sol`, as ever; USDC: millionths
 * to US$). The `*Sol` fields of a preview hold this unit. */
const inOutput = (out: SaleOutput, value: bigint) =>
  out.decimals === 9
    ? sol(value)
    : new Decimal(value.toString())
        .div(new Decimal(10).pow(out.decimals))
        .toFixed();
const nonnegative = (value: bigint) => (value < 0n ? 0n : value);

/** The quote did not arrive (network, timeout, rate limit, provider error),
 * as opposed to arriving outside the limits or without a route. */
export function quoteUnavailable(error: unknown) {
  if (!(error instanceof Error)) return true;
  return (
    ["TypeError", "AbortError", "TimeoutError", "SyntaxError"].includes(
      error.name,
    ) ||
    error.message.startsWith("Limite de consultas da Jupiter") ||
    /\(HTTP 5\d\d\)/.test(error.message)
  );
}

export type ExitBalance = {
  mint: string;
  symbol: string;
  amountAtomic: string;
  decimals: number;
};
export async function buildExitPreview(
  input: OperationInput,
  wallet: string,
  balances: ExitBalance[],
  withdrawalTransactions: number,
  quote = quoteExitToken,
  /** Claim only: a sale quoted below this, or without a route within the
   * limits, is collected and kept in the wallet ("kept"), never sold. */
  options: {
    /** In the output's atomic units (lamports, or millionths of USDC). */
    keepBelowLamports?: bigint;
    /** The world the exit is quoted in; absent: the input's own mark, else
     * SOL (every SOL-world exit, unchanged). */
    quote?: Quote;
  } = {},
): Promise<ExitPreview> {
  // What the tokens are sold into: SOL, or USDC in the dollar world.
  const out = saleOutputOf(options.quote ?? input.quote);
  const dollar = out.quote === "USDC";
  // Worst case before the plan exists: a dynamic Jito tip may reach its cap.
  const tip = estimatedTipLamports();
  const maxImpact = input.zapMaxPriceImpactBps ?? DEFAULT_ZAP_IMPACT_BPS;
  /** Written on the plan: withdrawn or collected, never quoted or sold. */
  const keep = keptMints({ input });
  const merged = new Map<string, ExitBalance>();
  for (const row of balances) {
    const previous = merged.get(row.mint);
    if (previous && previous.decimals !== row.decimals)
      throw new Error("Precisão divergente na saída.");
    merged.set(row.mint, {
      ...row,
      amountAtomic: (
        atomic(previous?.amountAtomic || "0") + atomic(row.amountAtomic)
      ).toString(),
    });
  }
  const tokens = await Promise.all(
    [...merged.values()]
      .filter((row) => atomic(row.amountAtomic) > 0n)
      .map(async (row): Promise<ExitPreview["tokens"][number]> => {
        if (row.mint === out.mint)
          return {
            ...row,
            status: "native",
            expectedOutputSol: inOutput(out, atomic(row.amountAtomic)),
            minimumOutputSol: inOutput(out, atomic(row.amountAtomic)),
          };
        if (keep.has(row.mint))
          return {
            ...row,
            status: "kept",
            keptByOwner: true,
            reason: KEPT_BY_OWNER,
          };
        // (A SOL reward of a dollar pool stays in the wallet: SOL is never
        // converted into USDC, and the sale sizing skips it too.)
        if (dollar && row.mint === SOL)
          return {
            ...row,
            status: "kept",
            reason: "SOL não é vendido em USDC",
          };
        try {
          const result = dollar
            ? await quote(
                row.mint,
                row.amountAtomic,
                input.slippageBps,
                input.priorityFeeLamports,
                "preview",
                out.mint,
              )
            : await quote(
                row.mint,
                row.amountAtomic,
                input.slippageBps,
                input.priorityFeeLamports,
              );
          enforceExitQuote(
            { outputMint: out.mint, zapMaxPriceImpactBps: maxImpact },
            result,
            {
              source: "preview",
              mint: row.mint,
              amountAtomic: row.amountAtomic,
              expectedOutputAtomic: result.expectedOutputAtomic,
              slippageBps: input.slippageBps,
              rule: input.exitRuleId,
              position: input.position,
            },
          );
          if (
            options.keepBelowLamports !== undefined &&
            atomic(result.expectedOutputAtomic) < options.keepBelowLamports
          )
            return {
              ...row,
              status: "kept",
              expectedOutputSol: inOutput(
                out,
                atomic(result.expectedOutputAtomic),
              ),
              priceImpactPercent: result.priceImpactPercent,
              reason: CLAIM_DUST_REASON,
            };
          return {
            ...row,
            status: "ready",
            expectedOutputSol: inOutput(
              out,
              atomic(result.expectedOutputAtomic),
            ),
            minimumOutputSol: inOutput(out, atomic(result.minimumOutputAtomic)),
            priceImpactPercent: result.priceImpactPercent,
          };
        } catch (error) {
          logSwallowed("exit-preview:buildExitPreview", error);
          return {
            ...row,
            status:
              options.keepBelowLamports !== undefined ? "kept" : "blocked",
            reason:
              error instanceof Error ? error.message : "Cotação indisponível.",
            ...(quoteUnavailable(error) ? { unavailable: true } : {}),
          };
        }
      }),
  );
  const swapCount = tokens.filter((t) => t.status === "ready").length;
  const fees =
    BigInt(withdrawalTransactions) *
      BigInt(5000 + input.priorityFeeLamports + tip) +
    BigInt(swapCount) * BigInt(5000 + input.priorityFeeLamports);
  const sum = (field: "expectedOutputSol" | "minimumOutputSol") =>
    tokens
      .filter((token) => token.status !== "kept")
      .reduce(
        (value, token) =>
          value + BigInt(toAtomic(token[field] || "0", out.decimals)),
        0n,
      );
  // SOL pays the network in both worlds: in the dollar world that fee is NOT
  // netted from an output paid in US$ (it is shown apart, in SOL).
  const netted = dollar ? 0n : fees;
  const blockedTokens = tokens.filter((t) => t.status === "blocked").length;
  return {
    wallet,
    pool: input.pool!,
    position: input.position!,
    quotedAt: new Date(Date.now()).toISOString(),
    status: blockedTokens
      ? tokens.some((t) => t.status !== "blocked")
        ? "partial"
        : "blocked"
      : "ready",
    nativeSol: inOutput(
      out,
      tokens
        .filter((t) => t.status === "native")
        .reduce((value, token) => value + atomic(token.amountAtomic), 0n),
    ),
    expectedOutputSol: inOutput(
      out,
      nonnegative(sum("expectedOutputSol") - netted),
    ),
    minimumOutputSol: inOutput(
      out,
      nonnegative(sum("minimumOutputSol") - netted),
    ),
    estimatedNetworkFeeSol: sol(fees),
    blockedTokens,
    tokens,
    ...(dollar ? { quote: "USDC" as const } : {}),
  };
}

// Reads chain-owned quantities. The browser cannot supply token amounts or quotes.
export async function previewPositionExit(
  input: OperationInput,
  wallet: string,
): Promise<ExitPreview> {
  // A claim ("Coletar + vender") collects only fees and rewards.
  const claim = input.action === "claim";
  if ((input.action !== "close" && !claim) || !input.pool || !input.position)
    throw new Error("Escolha uma posição para calcular a saída.");
  const client = await poolClient(input.pool);
  const position = await client.getPosition(new PublicKey(input.position));
  const d = position.positionData;
  if (d.owner.toBase58() !== wallet)
    throw new Error("A posição pertence a outra carteira.");
  const ownsFees =
    d.feeOwner.equals(PublicKey.default) || d.feeOwner.toBase58() === wallet;
  // The world of the pool, by its mints (as the build reads it): the dollar
  // world sells into USDC, everything else into SOL, as ever.
  let world: Quote = quoteOfPool({
    mintX: client.tokenX.publicKey.toBase58(),
    mintY: client.tokenY.publicKey.toBase58(),
  });
  if (world === "USDC") {
    const cachedTickers = !!(input.exitRuleId || input.followRuleId);
    const info = await poolInfo(input.pool, client)
      .then((value) => (cachedTickers ? value : withResolvedSymbols(value)))
      .catch(() => undefined);
    if (info)
      world = quoteOfPool({
        x: { mint: info.x.mint, symbol: info.x.symbol },
        y: { mint: info.y.mint },
      });
  }
  // The dollar world's own door, before any quote is spent on it: a sale of
  // its token needs the `sell` switch (or the owner's emergency mark).
  if (world === "USDC") assertUsdcInputAllowed(input);
  const balances: ExitBalance[] = [
    {
      mint: client.tokenX.publicKey.toBase58(),
      symbol: client.tokenX.publicKey.toBase58().slice(0, 5),
      decimals: client.tokenX.mint.decimals,
      amountAtomic: (
        (claim ? 0n : atomic(d.totalXAmount)) +
        (ownsFees ? atomic(d.feeX.toString()) : 0n)
      ).toString(),
    },
    {
      mint: client.tokenY.publicKey.toBase58(),
      symbol: client.tokenY.publicKey.equals(new PublicKey(SOL))
        ? "SOL"
        : world === "USDC"
          ? "USDC"
          : client.tokenY.publicKey.toBase58().slice(0, 5),
      decimals: client.tokenY.mint.decimals,
      amountAtomic: (
        (claim ? 0n : atomic(d.totalYAmount)) +
        (ownsFees ? atomic(d.feeY.toString()) : 0n)
      ).toString(),
    },
    ...client.rewards.flatMap((reward, index) =>
      reward
        ? [
            {
              mint: reward.publicKey.toBase58(),
              symbol: reward.publicKey.toBase58().slice(0, 5),
              decimals: reward.mint.decimals,
              amountAtomic: (index === 0
                ? d.rewardOne
                : d.rewardTwo
              ).toString(),
            },
          ]
        : [],
    ),
  ];
  if (claim && balances.every((row) => atomic(row.amountAtomic) === 0n))
    throw new Error("Sem taxas para coletar.");
  // Conservative quote before constructing withdrawal instructions. attachExitProtection
  // recalculates against the actual packed transaction count before approval.
  const preview = await buildExitPreview(
    input,
    wallet,
    balances,
    claim
      ? 1 + client.rewards.filter(Boolean).length
      : 2 * Math.ceil((d.upperBinId - d.lowerBinId + 1) / 70) + 4,
    quoteExitToken,
    claim
      ? {
          // Never sell what does not pay for its own swap.
          keepBelowLamports:
            world === "USDC"
              ? // The dollar world's threshold is in USD (the swap's own
                // fee is SOL and is paid apart).
                CLAIM_DUST_USDC_ATOMIC
              : [
                  CLAIM_DUST_LAMPORTS,
                  BigInt(5000 + input.priorityFeeLamports),
                ].reduce((a, b) => (a > b ? a : b)),
          ...(world === "USDC" ? { quote: world } : {}),
        }
      : world === "USDC"
        ? { quote: world }
        : {},
  );
  if (claim) preview.scope = "claim";
  Object.defineProperty(preview, PREVIEW_READ, {
    value: {
      client,
      position,
      pool: input.pool,
      address: input.position,
      at: Date.now(),
    } satisfies PreviewRead,
    enumerable: false,
    configurable: true,
  });
  return preview;
}
// The chain read behind a preview, handed once to the build that follows it
// in this process (TP/SL Zap Out: no second DLMM.create/getPosition). It is
// non-enumerable, so it never reaches JSON, clones or the store.
const PREVIEW_READ = Symbol("exit-preview-read");
const PREVIEW_READ_MAX_AGE_MS = 15000;
type PreviewRead = {
  client: Awaited<ReturnType<typeof poolClient>>;
  position: Awaited<
    ReturnType<Awaited<ReturnType<typeof poolClient>>["getPosition"]>
  >;
  pool: string;
  address: string;
  at: number;
};
export function takeExitPreviewRead(
  preview: ExitPreview | undefined,
  pool: string,
  position: string | undefined,
) {
  const holder = preview as { [PREVIEW_READ]?: PreviewRead } | undefined;
  const read = holder?.[PREVIEW_READ];
  if (!read) return undefined;
  delete holder![PREVIEW_READ];
  const age = Date.now() - read.at;
  return read.pool === pool &&
    read.address === position &&
    age >= 0 &&
    age <= PREVIEW_READ_MAX_AGE_MS
    ? read
    : undefined;
}

export function attachExitProtection(
  op: Operation,
  preview: ExitPreview,
): Operation {
  if (
    !op.input.zapOut ||
    (op.input.action !== "close" && op.input.action !== "claim") ||
    // A claim sells only its fees/rewards: never a liquidity exit's preview.
    (op.input.action === "claim") !== (preview.scope === "claim") ||
    preview.wallet !== op.wallet ||
    preview.pool !== op.input.pool ||
    preview.position !== op.input.position ||
    !Number.isFinite(Date.parse(preview.quotedAt)) ||
    Date.now() - Date.parse(preview.quotedAt) > 30000 ||
    Date.parse(preview.quotedAt) > Date.now() + 1000
  )
    throw new Error(
      "Prévia de saída expirada ou incompatível. Calcule novamente.",
    );
  // The preview was quoted in one world's output (SOL or USDC) and the plan
  // is of one world: the two must agree, or the figures would be mixed.
  const out = saleOutputOf(op.quote ?? op.input.quote);
  if (out.quote !== (preview.quote ?? "SOL"))
    throw new Error(
      "Prévia de saída em outra moeda que a da posição. Calcule novamente.",
    );
  const dollar = out.quote === "USDC";
  /** The network fee estimate, always SOL (lamports). */
  const networkFee = (sales: number) =>
    BigInt(preview.scope === "remaining" ? 0 : op.steps.length) *
      BigInt(
        5000 + op.input.priorityFeeLamports + (op.delivery?.tipLamports || 0),
      ) +
    BigInt(op.details.atomicZap ? 0 : sales) *
      BigInt(5000 + op.input.priorityFeeLamports);
  /** What is netted from the output: the SOL fee in the SOL world, nothing
   * in the dollar world (an output paid in US$ is not reduced by a SOL fee). */
  const reserve = (sales: number) => (dollar ? 0n : networkFee(sales));
  const minimumOf = (tokens: ExitPreview["tokens"]) =>
    tokens.reduce(
      (n, token) => n + BigInt(toAtomic(token.minimumOutputSol!, out.decimals)),
      0n,
    );
  const native = BigInt(toAtomic(preview.nativeSol, out.decimals));
  const ready = preview.tokens.filter((t) => t.status === "ready");
  // A claim whose sales would not even pay its collection back keeps them
  // (each would only pause below its share of the floor): collected, unsold.
  const keepSales =
    op.input.action === "claim" &&
    native + minimumOf(ready) < reserve(ready.length);
  const swaps = keepSales ? [] : ready;
  const feeReserve = reserve(swaps.length);
  const quotedMinimum = minimumOf(swaps);
  const available = nonnegative(native + quotedMinimum - feeReserve);
  const minimum =
    op.input.zapMinOutputSol === undefined
      ? available
      : BigInt(toAtomic(op.input.zapMinOutputSol, out.decimals));
  if (minimum > available)
    throw new Error(
      `O mínimo em ${out.name} solicitado supera a saída líquida cotada.`,
    );
  const neededFromSwaps = nonnegative(minimum + feeReserve - native);
  op.input.zapMaxPriceImpactBps ??= DEFAULT_ZAP_IMPACT_BPS;
  op.input.zapMinOutputSol = inOutput(out, minimum);
  if (
    op.details.atomicZap &&
    (op.steps.length !== 1 ||
      BigInt(String(op.details.atomicMinimumLamports || "0")) <
        minimum + feeReserve)
  )
    throw new Error("A proteção atômica não cobre o mínimo aprovado.");
  op.exitPreview = structuredClone(preview);
  if (keepSales)
    for (const token of op.exitPreview.tokens)
      if (token.status === "ready") {
        token.status = "kept";
        token.reason = CLAIM_DUST_REASON;
        delete token.minimumOutputSol;
      }
  if (op.input.action === "claim")
    // The plan's resolved tickers (the preview only knows mint prefixes).
    for (const token of op.exitPreview.tokens) {
      const symbol =
        token.mint === op.details.tokenX
          ? op.details.symbolX
          : token.mint === op.details.tokenY
            ? op.details.symbolY
            : undefined;
      if (typeof symbol === "string" && symbol) token.symbol = symbol;
    }
  op.exitPreview.estimatedNetworkFeeSol = sol(networkFee(swaps.length));
  op.exitPreview.expectedOutputSol = inOutput(
    out,
    nonnegative(
      native +
        swaps.reduce(
          (total, token) =>
            total + BigInt(toAtomic(token.expectedOutputSol!, out.decimals)),
          0n,
        ) -
        feeReserve,
    ),
  );
  op.exitPreview.minimumOutputSol = inOutput(out, available);
  for (const token of op.exitPreview.tokens) {
    if (token.status !== "ready") continue;
    const weight = BigInt(toAtomic(token.minimumOutputSol!, out.decimals));
    token.approvedMinimumOutputLamports = quotedMinimum
      ? (
          (neededFromSwaps * weight + quotedMinimum - 1n) /
          quotedMinimum
        ).toString()
      : "0";
  }
  return op;
}

export function assertExitProtection(op: Operation): void {
  if (
    (op.input.action !== "close" && op.input.action !== "claim") ||
    !op.input.zapOut
  )
    return;
  const preview = op.exitPreview;
  const maxImpact = op.input.zapMaxPriceImpactBps;
  if (
    !preview ||
    (op.input.action === "claim") !== (preview.scope === "claim") ||
    preview.wallet !== op.wallet ||
    preview.pool !== op.input.pool ||
    preview.position !== op.input.position ||
    !Number.isInteger(maxImpact) ||
    maxImpact! < 0 ||
    maxImpact! > 10000 ||
    op.input.zapMinOutputSol === undefined ||
    !/^\d+(\.\d+)?$/.test(op.input.zapMinOutputSol)
  )
    throw new Error(
      `Revise o Zap Out para aprovar o impacto máximo e o mínimo em ${saleOutputOf(op.quote ?? op.input.quote).name} antes de executar.`,
    );
}

type RemainingExitDependencies = {
  get: typeof get<Operation>;
  list: typeof list<Operation>;
  replace: typeof replace<Operation>;
  reconcile: (op: Operation, broadcast: boolean) => Promise<Operation>;
  connection: () => Pick<
    ReturnType<typeof rpc>,
    | "getSignatureStatuses"
    | "getBlockHeight"
    | "getEpochInfo"
    | "getFirstAvailableBlock"
    | "getMinimumLedgerSlot"
  >;
  quote: typeof quoteExitToken;
  recoveryActive: (id: string) => boolean;
  getRule?: typeof get<PositionExitRule>;
  transfer?: typeof replacePair<Operation, PositionExitRule>;
  resolveExitAttempts?: (op: Operation) => Promise<void>;
};

type RemainingExitLimits = Pick<
  OperationInput,
  "zapMaxPriceImpactBps" | "zapMinOutputSol"
> & {
  takeManualControl?: boolean;
};
/** A review of the remaining conversions, not stored yet: `commit` stores
 * it only if the operation (and its conversions) are still as reviewed. */
export type RemainingExitPlan = {
  review: Operation;
  commit: () => Promise<Operation>;
};
// Explicit review is the only way to raise exit limits or recover old ZapOut
// records. Sold amounts come from finalized receipts of *all* prior children,
// never from current wallet balances and never from old (possibly wrong) sizes.
export async function prepareRemainingExitPreview(
  id: string,
  wallet: string,
  limits: RemainingExitLimits,
  dependencies?: RemainingExitDependencies,
): Promise<Operation> {
  return (await planRemainingExit(id, wallet, limits, dependencies)).commit();
}
/** The same review, built and checked but stored only by its `commit`:
 * until then the operation stays exactly as it was. */
export async function planRemainingExit(
  id: string,
  wallet: string,
  limits: RemainingExitLimits,
  dependencies?: RemainingExitDependencies,
): Promise<RemainingExitPlan> {
  const d: RemainingExitDependencies = dependencies || {
    get,
    list,
    replace,
    connection: rpc,
    quote: quoteExitToken,
    reconcile: (await import("./execution")).reconcile,
    recoveryActive: (await import("./operation-recovery")).isRecoveryActive,
    getRule: get,
    transfer: replacePair,
    resolveExitAttempts: assertPositionExitAttemptsResolved,
  };
  let op = await d.get("operation", id, wallet);
  if (
    !op ||
    op.cancelledAt ||
    op.input.action !== "close" ||
    !op.input.zapOut ||
    op.status !== "completed"
  )
    throw new Error(
      "Conclua a retirada antes de revisar as conversões restantes.",
    );
  if (d.recoveryActive(id) || op.recovery?.state === "running")
    throw new Error("Pause a execução antes de revisar o Zap Out.");
  op = await d.reconcile(op, false);
  // Tokens of this withdrawal still in a temporary account of an isolated
  // sale (sale-isolated.ts) are not in the wallet's own account yet: a new
  // conversion would find nothing to sell there, and its record would be
  // lost with the review. They are given back first.
  if ((await import("./sale-isolated-state")).hasIsolatedOpen(op))
    throw new Error(
      "Os tokens desta retirada ainda estão numa conta temporária da venda de proteção. Eles voltam sozinhos para a conta normal da carteira (com o cofre desbloqueado); a revisão das conversões fica disponível depois disso.",
    );
  if (op.input.exitRuleId) {
    if (!limits.takeManualControl)
      throw new Error(
        "Confirme Assumir conversão manual para revisar os limites desta saída TP/SL.",
      );
    const rule = await d.getRule?.(
      "position-exit",
      op.input.exitRuleId,
      wallet,
    );
    if (
      !rule ||
      !d.transfer ||
      op.input.exitRuleId !== rule.id ||
      rule.id !== positionExitId(op.network, wallet, op.input.position!) ||
      rule.wallet !== wallet ||
      rule.network !== op.network ||
      rule.pool !== op.input.pool ||
      rule.position !== op.input.position ||
      rule.pendingOperation !== op.id ||
      !["paused", "disabled"].includes(rule.state)
    )
      throw new Error(
        "Pause o TP/SL vinculado antes de assumir a conversão manual.",
      );
    const source = structuredClone(op);
    const manual = structuredClone(op);
    delete manual.input.exitRuleId;
    manual.details.manualPositionExitRule = rule.id;
    manual.details.manualPositionExitAt = new Date().toISOString();
    const disabled: PositionExitRule = {
      ...rule,
      state: "disabled",
      pauseKind: undefined,
      pendingOperation: undefined,
      updatedAt: new Date().toISOString(),
      message:
        "Conversão transferida para revisão manual no histórico. TP/SL desativado.",
    };
    // The recursive path builds only a review. Do not persist the detached
    // operation until the paused rule and original operation both pass CAS.
    return planRemainingExit(id, wallet, limits, {
      ...d,
      get: (kind, requestedId, requestedWallet) =>
        requestedId === id && requestedWallet === wallet
          ? Promise.resolve(structuredClone(manual))
          : d.get(kind, requestedId, requestedWallet),
      reconcile: (candidate, broadcast) =>
        candidate.id === id
          ? Promise.resolve(candidate)
          : d.reconcile(candidate, broadcast),
      replace: async (kind, requestedId, requestedWallet, before, after) => {
        if (
          kind !== "operation" ||
          requestedId !== id ||
          requestedWallet !== wallet ||
          JSON.stringify(before) !== JSON.stringify(manual)
        )
          return false;
        return d.transfer!(
          { kind: "operation", id, wallet, before: source, after },
          {
            kind: "position-exit",
            id: rule.id,
            wallet,
            before: rule,
            after: disabled,
          },
        );
      },
    });
  }
  const strict = !!op.details.manualPositionExitRule;
  if (strict) {
    if (!d.resolveExitAttempts)
      throw new Error("Falta comprovação das tentativas anteriores da saída.");
    await d.resolveExitAttempts(op);
  }
  // What the owner marked not to sell is not a remaining conversion: the
  // amounts to sell leave it out, and its record is carried over as it is.
  const { zapOutAmounts, zapOutKept } = await import("./zap-out");
  const original = zapOutAmounts(op);
  const kept = op.zapOut?.kept ?? zapOutKept(op) ?? [];
  if (!original)
    throw new Error(
      "Recibos da retirada ainda indisponíveis. Atualize o histórico e tente novamente.",
    );
  const connection = d.connection();
  const parentStatuses = await connection.getSignatureStatuses(
    op.steps.map((step) => step.signature!),
    { searchTransactionHistory: true },
  );
  if (
    parentStatuses.value.some(
      (status) =>
        !status || status.err || status.confirmationStatus !== "finalized",
    )
  )
    throw new Error(
      "A retirada ainda pode mudar. Aguarde a finalização antes de revisar o Zap Out.",
    );
  const children = (await d.list("operation", wallet)).filter(
    (child) =>
      child.details.zapParentId === id || child.id.startsWith(`${id}:zap:`),
  );
  if (
    strict &&
    op.zapOut?.tokens.some(
      (token) =>
        token.operationId &&
        !children.some((child) => child.id === token.operationId),
    )
  )
    throw new Error(
      "Registro de uma conversão anterior ausente. Recupere o histórico antes de revisar.",
    );
  // What this exit's tokens were sold into (SOL, or USDC in the dollar world).
  const out = saleOutputOf(op.quote ?? op.input.quote);
  const sold = new Map<string, bigint>();
  // What the sale itself already decided of each token (zap-out-outcomes):
  // ended with nothing to sell (no longer in the wallet, dust left there),
  // or cut down to what the wallet held. The receipts alone do not say it:
  // read only by them, a review brought those tokens back with the whole
  // amount, and sold whatever the wallet held of them by then (another
  // position's, a later purchase).
  const records = new Map(
    (op.zapOut?.tokens ?? []).map((token) => [token.mint, token]),
  );
  /** Sold by sales built after a token was cut down (`outside`). */
  const soldSinceCut = new Map<string, bigint>();
  const sequences = new Map<string, number>();
  const knownSignatures = new Set(
    [...op.steps, ...(op.previousAttempts || [])]
      .map((step) => step.signature)
      .filter(Boolean),
  );
  for (const child of children) {
    const observed = strict ? await d.reconcile(child, false) : child;
    const mint = child.input.inputMint;
    if (
      !mint ||
      child.input.outputMint !== out.mint ||
      child.wallet !== wallet ||
      (strict &&
        (child.network !== op.network || child.details.zapParentId !== id)) ||
      !original.some((token) => token.mint === mint)
    )
      throw new Error(
        "Conversão antiga incompatível com esta retirada. Confira o histórico.",
      );
    const suffix = Number(child.id.slice(child.id.lastIndexOf(":") + 1));
    if (Number.isSafeInteger(suffix) && suffix >= 0)
      sequences.set(mint, Math.max(sequences.get(mint) || 0, suffix));
    if (strict) await d.resolveExitAttempts!(observed);
    const sent = [
      ...observed.steps,
      ...(strict ? observed.previousAttempts || [] : []),
    ].filter(
      (step, index, steps) =>
        !!step.signature &&
        steps.findIndex((other) => other.signature === step.signature) ===
          index,
    );
    if (strict)
      for (const step of sent) {
        if (knownSignatures.has(step.signature))
          throw new Error(
            "Assinatura repetida entre operações. Confira os recibos antes de revisar.",
          );
        knownSignatures.add(step.signature);
      }
    if (!sent.length) continue;
    // The one expiry proof: an absence counts as "not sold" only from a node
    // at the finalized bank whose history reaches the sale's build.
    const verdicts = await proveExpired(connection, sent.map(expiryEntry));
    const successes: string[] = [];
    for (let index = 0; index < sent.length; index++) {
      const verdict = verdicts[index];
      const status = verdict === "expired" ? null : verdict;
      if (
        !status &&
        (sent[index].status === "confirmed" ||
          child.verified ||
          child.events?.some(
            (event) => event.signature === sent[index].signature,
          ))
      )
        throw new Error(
          "O RPC não localizou uma venda já observada. Use um RPC com histórico antes de revisar.",
        );
      if (!verdict || (status && status.confirmationStatus !== "finalized"))
        throw new Error(
          "Uma conversão anterior ainda pode confirmar. Aguarde antes de revisar o Zap Out.",
        );
      if (status && !status.err) successes.push(sent[index].signature!);
    }
    if (!successes.length) continue;
    // The creation and the closing of an isolated sale's temporary account
    // move the token between the wallet's own accounts: they sell nothing.
    if (
      child.details.isolatedSale === "fund" ||
      child.details.isolatedSale === "close"
    )
      continue;
    const receipts = strict ? observed : await d.reconcile(child, false);
    for (const signature of new Set(successes)) {
      const event = receipts.events?.find((row) => row.signature === signature);
      if (!event)
        throw new Error(
          "O recibo de uma venda anterior ainda está indisponível. Aguarde antes de revisar.",
        );
      let eventSold = 0n;
      for (const token of event.tokens.filter((row) => row.mint === mint)) {
        if (
          !/^-?\d+$/.test(token.delta) ||
          original.find((row) => row.mint === mint)?.decimals !== token.decimals
        )
          throw new Error(
            "Recibo de venda inválido. Confira o histórico antes de revisar.",
          );
        const delta = BigInt(token.delta);
        if (delta < 0n) eventSold -= delta;
      }
      if (eventSold <= 0n)
        throw new Error(
          "O recibo anterior não comprova a quantidade vendida. Confira o histórico antes de revisar.",
        );
      sold.set(mint, (sold.get(mint) || 0n) + eventSold);
      const cut = records.get(mint)?.outside?.at;
      if (cut && Date.parse(child.createdAt) >= Date.parse(cut))
        soldSinceCut.set(mint, (soldSinceCut.get(mint) || 0n) + eventSold);
    }
  }
  const balances = original.flatMap((token) => {
    const record = records.get(token.mint);
    let remaining =
      BigInt(toAtomic(token.amount, token.decimals)) -
      (sold.get(token.mint) || 0n);
    if (strict && remaining < 0n)
      throw new Error(
        "As vendas anteriores superam os tokens desta retirada. Confira os recibos antes de revisar.",
      );
    // Ended by the sale with nothing sold (dust, no longer in the wallet):
    // not a remaining conversion (its record is carried over below, as the
    // kept tokens' is). Only those: a token SOLD stays counted by its
    // receipts, so what a withdrawal finalized with more than the sale was
    // sized from is still offered here (zap-out-provisional.ts sends the
    // owner to this review for it).
    if (record?.completed && (record.dust || record.outside)) return [];
    // Cut down to what the wallet held: that, less what was sold since.
    if (record?.outside) {
      const held =
        BigInt(toAtomic(record.outside.held, token.decimals)) -
        (soldSinceCut.get(token.mint) || 0n);
      if (held < remaining) remaining = held;
    }
    return remaining > 0n
      ? [
          {
            mint: token.mint,
            symbol: token.mint.slice(0, 5),
            decimals: token.decimals,
            amountAtomic: remaining.toString(),
          },
        ]
      : [];
  });
  if (!balances.length)
    throw new Error("Todos os tokens desta retirada já foram convertidos.");
  const before = structuredClone(op);
  const updated: Operation = structuredClone(op);
  updated.input.zapMaxPriceImpactBps =
    limits.zapMaxPriceImpactBps ?? DEFAULT_ZAP_IMPACT_BPS;
  updated.input.zapMinOutputSol = limits.zapMinOutputSol;
  const preview = await buildExitPreview(
    updated.input,
    wallet,
    balances,
    0,
    d.quote,
  );
  preview.scope = "remaining";
  // A token without a quote now (Jupiter unavailable, no route, impact over
  // the limit) would be stored with no minimum of its own, and a later
  // resume would sell it at any price. Nothing is stored (the operation, or
  // a TP/SL handed over): the operation keeps the minimum approved before.
  const unquoted = preview.tokens.filter((token) => token.status === "blocked");
  if (unquoted.length)
    throw new RefusalError(
      "unquoted",
      `Sem cotação agora para ${unquoted.length === 1 ? "um token" : `${unquoted.length} tokens`} desta saída${unquoted[0].reason ? ` (${unquoted[0].reason.replace(/\.$/, "")})` : ""}. Nada foi alterado: o mínimo aprovado antes continua valendo. Tente de novo.`,
    );
  attachExitProtection(updated, preview);
  // Nor one quoted with no minimum to hold the sale to.
  if (
    updated.exitPreview!.tokens.some(
      (token) =>
        token.status !== "native" &&
        (token.status !== "ready" ||
          !/^[1-9]\d*$/.test(token.approvedMinimumOutputLamports ?? "")),
    )
  )
    throw new RefusalError("unquoted", UNQUOTED_SALE);
  updated.zapOut = {
    version: 2,
    state: "swapping",
    message:
      "Conversões restantes revisadas. Confirme os novos limites para executar.",
    tokens: balances.map((balance) => {
      const old = op!.zapOut?.tokens.find(
        (token) => token.mint === balance.mint,
      );
      const approved = updated.exitPreview!.tokens.find(
        (token) => token.mint === balance.mint,
      )!;
      return {
        mint: balance.mint,
        amount: new Decimal(balance.amountAtomic)
          .div(new Decimal(10).pow(balance.decimals))
          .toFixed(),
        decimals: balance.decimals,
        // The record of an isolated sale that ended stays with the token:
        // it is what forbids a second creation of the same account.
        ...(old?.isolated ? { isolated: old.isolated } : {}),
        // And that the sale was cut down to what the wallet held: the next
        // review reads it again.
        ...(old?.outside ? { outside: old.outside } : {}),
        attempts: 0,
        attemptSequence: Math.max(
          sequences.get(balance.mint) || 0,
          old?.attemptSequence || 0,
          old?.attempts || 0,
        ),
        minimumOutputSol: inOutput(
          out,
          BigInt(approved.approvedMinimumOutputLamports || "0"),
        ),
        paused: approved.status === "blocked",
        pauseReason: approved.reason,
      };
    }),
    ...(kept.length ? { kept } : {}),
  };
  // The tokens the sale ended with nothing sold (no longer in the wallet,
  // dust) stay on the record, ended, as they are beside the others while a
  // sale runs: dropped, the next review would count them as remaining
  // again. (One that was sold is read from its receipts every time.)
  for (const token of op.zapOut?.tokens ?? [])
    if (
      token.completed &&
      (token.dust || token.outside) &&
      !updated.zapOut.tokens.some((row) => row.mint === token.mint)
    )
      updated.zapOut.tokens.push(structuredClone(token));
  updated.recovery = {
    state: "stopped",
    renewals: op.recovery?.renewals || 0,
    message: "Revise e confirme as conversões restantes.",
  };
  /** Signatures of this withdrawal's conversions the review accounted for. */
  const signatures = (rows: Operation[]) =>
    rows
      .flatMap((child) => [...child.steps, ...(child.previousAttempts || [])])
      .map((step) => step.signature)
      .filter(Boolean)
      .sort()
      .join();
  const reviewed = signatures(children);
  return {
    review: updated,
    commit: async () => {
      const changed = new Error(
        "O Zap Out mudou durante a revisão. Atualize e tente novamente.",
      );
      // A conversion signed since the review (or a new one) is a sale this
      // review did not subtract.
      const now = (await d.list("operation", wallet)).filter(
        (child) =>
          child.details.zapParentId === id || child.id.startsWith(`${id}:zap:`),
      );
      if (now.length !== children.length || signatures(now) !== reviewed)
        throw changed;
      if (
        d.recoveryActive(id) ||
        !(await d.replace("operation", id, wallet, before, updated))
      )
        throw changed;
      return updated;
    },
  };
}

/** The bot's "💱 Revisar conversões" of a manual Zap Out whose conversion
 * stopped: the panel's review of the remaining tokens, keeping the impact
 * limit (and the accepted drop) approved before; the SOL minimum becomes the
 * one quoted now. Nothing is sold and nothing is stored here: the operation
 * stays exactly as it was (its minimum, its way to resume) until the owner
 * confirms, which is the returned `commit`. */
export async function reviewZapOutAtCurrentPrice(
  id: string,
  wallet: string,
  io: {
    get: typeof get<Operation>;
    plan: typeof planRemainingExit;
  } = { get, plan: planRemainingExit },
): Promise<RemainingExitPlan> {
  const source = await io.get("operation", id, wallet);
  if (!source) throw new Error("Operação não encontrada.");
  if (source.input.exitRuleId)
    throw new Error(
      "Confirme Assumir conversão manual para revisar esta saída TP/SL.",
    );
  if (!zapOutReviewable(source))
    throw new Error("Este Zap Out não tem conversão parada para revisar.");
  const plan = await io.plan(id, wallet, {
    zapMaxPriceImpactBps: source.input.zapMaxPriceImpactBps,
  });
  assertReviewHasMinimum(plan.review);
  return plan;
}
