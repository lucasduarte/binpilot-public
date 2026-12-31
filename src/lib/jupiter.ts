import { randomUUID } from "node:crypto";
import Decimal from "decimal.js";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { tokenInfo, rpc, network } from "./meteora";
import { toAtomic } from "./math";
import { put } from "./store";
import type { OperationInput, Operation } from "./types";
import { runtimeSettings, serverEnv } from "./runtime-config";
import { messageFee } from "./transaction-codec";
import { SOL } from "./tokens";
import { outputFloorDecimals, saleOutputOfMint } from "./sale-output";
import { USDC_MINT } from "./quote";
import { SWAP_ENGINE_VERSION } from "./execution-metrics";
import { assertJupiterSwapTransaction, swapLimits } from "./jupiter-swap-guard";
import { jupiterFetch, type JupiterOrigin } from "./jupiter-budget";
import { quoteHistory, logSwallowed } from "./diagnostic-log";
import { noteSimulationRefusal } from "./operation-log";
import { JUPITER_NO_SWAP_PREFIX, simulationRefusal } from "./protective-sale";

/** Where a quote is being judged, for the quote history. */
export type QuoteContext = {
  source: string;
  mint?: string;
  amountAtomic?: string;
  expectedOutputAtomic?: string;
  slippageBps?: number;
  operation?: string;
  /** TP/SL or range-follow rule the quote was asked for. */
  rule?: string;
  position?: string;
  ms?: number;
};

export const DEFAULT_ZAP_IMPACT_BPS = 300;
/** A quote refused by the exit limits: which limit, and what the quote
 * expected to pay (atomic units of the output), when the caller knew it. */
export class ExitQuoteRefused extends Error {
  constructor(
    message: string,
    readonly limit: "impact" | "floor",
    readonly expectedOutputAtomic?: string,
  ) {
    super(message);
  }
}
/** Jupiter's minimum is its word too: it must be the quote's own output less
 * the approved slippage, as the swap program computes it, never a lower
 * figure. The transaction's guard only ties the route to this minimum, so a
 * faulty or tampered answer with a normal output and a tiny minimum would be
 * signed with almost no minimum at all, wherever the sale has no floor of
 * its own (the protective ladder, a plain swap). One atomic unit is left for
 * rounding: on live orders the minimum is exactly
 * floor(out × (10000 − slippage) / 10000). The atomic exit
 * refuses it too (validateAtomicQuote). */
export function minimumUnderSlippage(
  outAmount: string,
  minimumOutputAtomic: string,
  slippageBps: number,
) {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10000)
    return true;
  return (
    BigInt(minimumOutputAtomic) <
    (BigInt(outAmount) * BigInt(10000 - slippageBps)) / 10000n - 1n
  );
}
/** The quote's guaranteed minimum is under the approved SOL minimum. */
export function belowExitFloor(
  input: Pick<OperationInput, "outputMint" | "zapMinOutputSol" | "quote">,
  minimumOutputAtomic: string,
) {
  if (input.zapMinOutputSol === undefined) return false;
  // The floor is in the output's own unit: SOL (9 decimals, as ever) or USDC
  // (6, the dollar world). Any other output has no floor unit: refused.
  const decimals = outputFloorDecimals(input.outputMint, input.quote);
  return (
    decimals === undefined ||
    BigInt(minimumOutputAtomic) <
      BigInt(toAtomic(input.zapMinOutputSol, decimals))
  );
}
export function enforceExitQuote(
  input: Pick<
    OperationInput,
    "outputMint" | "zapMaxPriceImpactBps" | "zapMinOutputSol" | "quote"
  >,
  quote: { priceImpactPercent?: number; minimumOutputAtomic: string },
  context?: QuoteContext,
) {
  const verdict = (refusal?: {
    limit: "impact" | "floor";
    reason: string;
    over?: string | number;
  }) => {
    if (!context) return;
    quoteHistory().record("quote", {
      ...context,
      outputMint: input.outputMint,
      minimumOutputAtomic: quote.minimumOutputAtomic,
      priceImpactPercent: quote.priceImpactPercent,
      maxPriceImpactBps: input.zapMaxPriceImpactBps,
      floorSol: input.zapMinOutputSol,
      verdict: refusal ? "refused" : "accepted",
      ...refusal,
    });
  };
  const refuse = (
    limit: "impact" | "floor",
    reason: string,
    over?: string | number,
  ): never => {
    verdict({ limit, reason, over });
    throw new ExitQuoteRefused(reason, limit, context?.expectedOutputAtomic);
  };
  if (input.zapMaxPriceImpactBps !== undefined) {
    if (!Number.isFinite(quote.priceImpactPercent))
      refuse("impact", "Impacto de preço indisponível; conversão pausada.");
    const impactBps = Math.abs(quote.priceImpactPercent!) * 100;
    if (impactBps > input.zapMaxPriceImpactBps)
      refuse(
        "impact",
        `Impacto de preço acima do limite aprovado (${input.zapMaxPriceImpactBps / 100}%).`,
        // How far past the limit, in basis points.
        Math.round(impactBps - input.zapMaxPriceImpactBps),
      );
  }
  if (input.zapMinOutputSol !== undefined) {
    const output = saleOutputOfMint(input.outputMint);
    const decimals = outputFloorDecimals(input.outputMint, input.quote);
    if (!output || decimals === undefined)
      refuse("floor", "O mínimo de saída aprovado exige SOL.");
    const floor = BigInt(toAtomic(input.zapMinOutputSol, decimals!));
    const minimum = BigInt(quote.minimumOutputAtomic);
    if (minimum < floor)
      refuse(
        "floor",
        `Saída mínima em ${output!.name} abaixo do piso aprovado.`,
        // Atomic units of the output missing to reach the floor.
        (floor - minimum).toString(),
      );
  }
  verdict();
}

export function jupiterOrderQuery(
  inputMint: string,
  outputMint: string,
  amount: string,
  slippageBps: number,
  priorityFeeLamports: number,
  taker?: string,
) {
  return new URLSearchParams({
    inputMint,
    outputMint,
    amount,
    ...(taker ? { taker } : {}),
    slippageBps: String(slippageBps),
    excludeRouters: "jupiterz,dflow,okx",
    priorityFeeLamports: String(priorityFeeLamports),
    // /order rejects an explicit zero Jito tip. Omit the optional field instead
    // of introducing a new charge or disabling the approved fee ceiling.
    broadcastFeeType: "maxCap",
  });
}

/** A quote Jupiter did not give (rate limit, no route, refused parameters):
 * it never reaches a verdict, and still explains why a sale did not happen. */
function quoteFailed(
  source: string,
  status: number,
  mint: string,
  amountAtomic: string,
  slippageBps: number,
  operation?: string,
) {
  quoteHistory().record("quote-failed", {
    source,
    status,
    mint,
    amountAtomic,
    slippageBps,
    operation,
  });
}
/** The order Jupiter answered. A gateway error page (HTML) or a truncated
 * body is a provider failure, reported with its HTTP status, never a parse
 * error to be read as something about the market. */
async function readOrder(response: Response) {
  try {
    return await response.json();
  } catch {
    if (!response.ok) rejectJupiterOrder(response.status, null);
    throw new Error(`Resposta inválida da Jupiter (HTTP ${response.status}).`);
  }
}
function rejectJupiterOrder(status: number, order: unknown): never {
  if (status === 401 || status === 403)
    throw new Error(
      "Jupiter recusou a chave da API. Confira as configurações.",
    );
  if (status === 429)
    throw new Error(
      "Limite de consultas da Jupiter atingido. Aguarde e retome o Zap Out.",
    );
  const issues = (
    order as { error?: { issues?: { path?: unknown[] }[] } } | null
  )?.error?.issues;
  const fields = Array.isArray(issues)
    ? [
        ...new Set(
          issues.flatMap((issue) =>
            Array.isArray(issue.path)
              ? issue.path.filter(
                  (name): name is string =>
                    typeof name === "string" &&
                    [
                      "amount",
                      "slippageBps",
                      "priorityFeeLamports",
                      "jitoTipLamports",
                      "inputMint",
                      "outputMint",
                      "taker",
                    ].includes(name),
                )
              : [],
          ),
        ),
      ]
    : [];
  throw new Error(
    fields.length
      ? `Jupiter recusou os parâmetros da cotação (${fields.join(", ")}).`
      : `Rota de saída indisponível na Jupiter (HTTP ${status}).`,
  );
}

export const SIZE_IMPACT_PROBE_THRESHOLD_PERCENT = 1;
export function sizeImpactPercent(
  full: { inAmount: string; outAmount: string },
  probe: { inAmount: string; outAmount: string },
) {
  const [inFull, outFull, inProbe, outProbe] = [
    full.inAmount,
    full.outAmount,
    probe.inAmount,
    probe.outAmount,
  ].map((value) => BigInt(value));
  if (inFull <= 0n || inProbe <= 0n || outProbe <= 0n) return undefined;
  // 1 - (outFull / inFull) / (outProbe / inProbe), in 1e-6 percent units.
  const ratio = (outFull * inProbe * 100_000_000n) / (outProbe * inFull);
  const impact = Number(100_000_000n - ratio) / 1_000_000;
  return impact > 0 ? impact : 0;
}
async function probeOrder(
  inputMint: string,
  outputMint: string,
  amount: string,
  slippageBps: number,
  priorityFeeLamports: number,
  key: string,
  origin: JupiterOrigin,
) {
  const probeAmount = BigInt(amount) / 100n;
  if (probeAmount <= 0n) return undefined;
  try {
    const response = await jupiterFetch(
      `${serverEnv().JUPITER_API_URL}/swap/v2/order?${jupiterOrderQuery(inputMint, outputMint, String(probeAmount), slippageBps, priorityFeeLamports)}`,
      { headers: { "x-api-key": key }, signal: AbortSignal.timeout(10000) },
      { origin },
    );
    const order = await response.json().catch(() => null);
    if (
      !response.ok ||
      order.inputMint !== inputMint ||
      order.outputMint !== outputMint ||
      String(order.inAmount) !== String(probeAmount) ||
      !/^\d+$/.test(String(order.outAmount))
    )
      return undefined;
    return {
      inAmount: String(order.inAmount),
      outAmount: String(order.outAmount),
    };
  } catch (error) {
    logSwallowed("jupiter:probeOrder", error);
    return undefined;
  }
}
export async function effectivePriceImpact(
  reported: number,
  full: {
    inputMint: string;
    outputMint: string;
    inAmount: string;
    outAmount: string;
  },
  slippageBps: number,
  priorityFeeLamports: number,
  key: string,
  origin: JupiterOrigin = "preview",
) {
  if (
    !Number.isFinite(reported) ||
    Math.abs(reported) <= SIZE_IMPACT_PROBE_THRESHOLD_PERCENT
  )
    return { percent: reported };
  const probe = await probeOrder(
    full.inputMint,
    full.outputMint,
    full.inAmount,
    slippageBps,
    priorityFeeLamports,
    key,
    origin,
  );
  const size = probe ? sizeImpactPercent(full, probe) : undefined;
  return size === undefined
    ? { percent: reported }
    : { percent: size, reported, source: "size" as const };
}

export async function quoteExitToken(
  mint: string,
  amountAtomic: string,
  slippageBps: number,
  priorityFeeLamports: number,
  /** Who is asking, for the quota accounting (the wallet sweep's review). */
  origin: JupiterOrigin = "preview",
  /** What the token is sold into: SOL (every SOL-world sale, the default) or
   * USDC (the dollar world, sale-output.ts). */
  outputMint: string = SOL,
) {
  const key = runtimeSettings().jupiterApiKey;
  if (!key) throw new Error("Configure a chave Jupiter para calcular a saída.");
  const output = saleOutputOfMint(outputMint);
  if (!output) throw new Error("Rota de saída indisponível para este destino.");
  const query = jupiterOrderQuery(
    mint,
    outputMint,
    amountAtomic,
    slippageBps,
    priorityFeeLamports,
  );
  const response = await jupiterFetch(
    `${serverEnv().JUPITER_API_URL}/swap/v2/order?${query}`,
    {
      headers: { "x-api-key": key },
      signal: AbortSignal.timeout(15000),
    },
    { origin },
  );
  const order = await readOrder(response);
  if (!response.ok) {
    quoteFailed(origin, response.status, mint, amountAtomic, slippageBps);
    rejectJupiterOrder(response.status, order);
  }
  if (
    order.inputMint !== mint ||
    order.outputMint !== outputMint ||
    String(order.inAmount) !== amountAtomic ||
    !/^\d+$/.test(String(order.outAmount)) ||
    !/^\d+$/.test(String(order.otherAmountThreshold)) ||
    !Number.isInteger(Number(order.slippageBps)) ||
    Number(order.slippageBps) < 0 ||
    Number(order.slippageBps) > slippageBps
  )
    throw new Error(`Rota de saída para ${output.name} indisponível.`);
  const reportedImpact = Number(
    order.priceImpact ?? Number(order.priceImpactPct) * 100,
  );
  if (
    !Number.isFinite(reportedImpact) ||
    BigInt(order.otherAmountThreshold) <= 0n ||
    BigInt(order.otherAmountThreshold) > BigInt(order.outAmount) ||
    minimumUnderSlippage(
      String(order.outAmount),
      String(order.otherAmountThreshold),
      slippageBps,
    )
  )
    throw new Error("Cotação de saída incompleta.");
  const impact = await effectivePriceImpact(
    reportedImpact,
    {
      inputMint: mint,
      outputMint,
      inAmount: amountAtomic,
      outAmount: String(order.outAmount),
    },
    slippageBps,
    priorityFeeLamports,
    key,
    origin,
  );
  return {
    expectedOutputAtomic: String(order.outAmount),
    minimumOutputAtomic: String(order.otherAmountThreshold),
    priceImpactPercent: impact.percent,
    ...(impact.reported !== undefined
      ? { reportedPriceImpactPercent: impact.reported }
      : {}),
  };
}
/** What selling `amountAtomic` of a token for SOL quotes right now: exactly
 * one request (no size probe), for measures that read the output only and
 * judge no limit (the realizable PnL of the TP/SL monitor, the exit cost
 * shown when a rule is reviewed). Throws when the quote does not arrive or
 * is not for this sale. */
export async function quoteSaleOutput(
  mint: string,
  amountAtomic: string,
  slippageBps: number,
  priorityFeeLamports: number,
  options: {
    origin: JupiterOrigin;
    source: string;
    operation?: string;
    timeoutMs?: number;
    /** What the token is sold into (default SOL; USDC in the dollar world). */
    outputMint?: string;
  },
) {
  const key = runtimeSettings().jupiterApiKey;
  if (!key) throw new Error("Configure a chave Jupiter para calcular a saída.");
  const outputMint = options.outputMint ?? SOL;
  const output = saleOutputOfMint(outputMint);
  if (!output) throw new Error("Rota de saída indisponível para este destino.");
  const query = jupiterOrderQuery(
    mint,
    outputMint,
    amountAtomic,
    slippageBps,
    priorityFeeLamports,
  );
  const response = await jupiterFetch(
    `${serverEnv().JUPITER_API_URL}/swap/v2/order?${query}`,
    {
      headers: { "x-api-key": key },
      signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
    },
    { origin: options.origin, operation: options.operation },
  );
  const order = await readOrder(response);
  if (!response.ok) {
    quoteFailed(
      options.source,
      response.status,
      mint,
      amountAtomic,
      slippageBps,
      options.operation,
    );
    rejectJupiterOrder(response.status, order);
  }
  if (
    order?.inputMint !== mint ||
    order.outputMint !== outputMint ||
    String(order.inAmount) !== amountAtomic ||
    !/^\d+$/.test(String(order.outAmount))
  )
    throw new Error(`Rota de saída para ${output.name} indisponível.`);
  const impact = Number(
    order.priceImpact ?? Number(order.priceImpactPct) * 100,
  );
  return {
    expectedOutputAtomic: String(order.outAmount),
    ...(Number.isFinite(impact) ? { priceImpactPercent: impact } : {}),
  };
}
/** Blocks added to our own expiry bound of a swap (see quoteSwap). */
export const EXPIRY_HEIGHT_MARGIN = 32;
export async function quoteSwap(
  input: OperationInput,
  wallet: string,
  operationId?: string,
  options: { persist?: boolean; origin?: JupiterOrigin } = {},
): Promise<Operation> {
  const started = performance.now();
  if (network !== "mainnet-beta")
    throw new Error("Jupiter está disponível somente na mainnet.");
  const key = runtimeSettings().jupiterApiKey;
  if (!key)
    throw new Error(
      "Configure a chave Jupiter nas configurações do terminal para habilitar swaps.",
    );
  if (
    !input.inputMint ||
    !input.outputMint ||
    !input.swapAmount ||
    input.inputMint === input.outputMint
  )
    throw new Error("Informe dois mints diferentes e a quantidade do swap.");
  // The dollar world's sale (sale-output.ts): marked on the input by the
  // server (never by a client: the public schema has no `quote`) and it can
  // only be a sale INTO USDC. A SOL-world swap carries no mark.
  if (input.quote !== undefined && input.outputMint !== USDC_MINT)
    throw new Error("Venda em dólar só pode ter o USDC como destino.");
  // The token SOLD (into SOL or USDC) gets the sale's check: a listed hook
  // token whose issuer changed its profile still leaves (meteora.ts). What is
  // bought always gets the deposit checks.
  const [from, to] = await Promise.all([
    tokenInfo(
      input.inputMint,
      saleOutputOfMint(input.outputMint) ? "sale" : "deposit",
    ),
    tokenInfo(input.outputMint),
  ]);
  const amount = toAtomic(input.swapAmount, from.decimals);
  if (amount === "0") throw new Error("Informe uma quantidade maior que zero.");
  if (input.priorityFeeLamports > serverEnv().MAX_PRIORITY_FEE_LAMPORTS)
    throw new Error("Priority fee acima do limite configurado.");
  const query = jupiterOrderQuery(
    input.inputMint,
    input.outputMint,
    amount,
    input.slippageBps,
    input.priorityFeeLamports,
    wallet,
  );
  const quoteStarted = performance.now();
  const origin: JupiterOrigin =
    options.origin ?? (operationId?.includes(":zap:") ? "exit" : "swap");
  const response = await jupiterFetch(
    `${serverEnv().JUPITER_API_URL}/swap/v2/order?${query}`,
    {
      headers: { "x-api-key": key },
      signal: AbortSignal.timeout(20000),
    },
    { origin, operation: operationId },
  );
  const order = await readOrder(response);
  const quoteMs = performance.now() - quoteStarted;
  if (!response.ok) {
    quoteFailed(
      origin,
      response.status,
      input.inputMint,
      amount,
      input.slippageBps,
      operationId,
    );
    rejectJupiterOrder(response.status, order);
  }
  if (!order.transaction)
    throw new Error(
      order.errorMessage
        ? `${JUPITER_NO_SWAP_PREFIX}${String(order.errorMessage).slice(0, 200)}`
        : "Não há uma rota executável para este swap.",
    );
  // Restrict this first integration to on-chain Metis: no deferred RFQ signatures.
  if (order.router !== "metis")
    throw new Error("A cotação não respeitou a seleção de rota Metis.");
  if (
    order.inputMint !== input.inputMint ||
    order.outputMint !== input.outputMint ||
    String(order.inAmount) !== amount ||
    !Number.isSafeInteger(Number(order.slippageBps)) ||
    Number(order.slippageBps) < 0 ||
    Number(order.slippageBps) > input.slippageBps
  )
    throw new Error(
      "A cotação diverge dos ativos, quantidade ou slippage solicitados.",
    );
  if (
    !Number.isSafeInteger(Number(order.prioritizationFeeLamports || 0)) ||
    Number(order.prioritizationFeeLamports || 0) < 0 ||
    Number(order.prioritizationFeeLamports || 0) > input.priorityFeeLamports
  )
    throw new Error("A cotação excede o limite de priority fee.");
  if (!order.requestId || !order.otherAmountThreshold)
    throw new Error("A cotação não informou a referência e o mínimo recebido.");
  if (
    !/^\d+$/.test(String(order.otherAmountThreshold)) ||
    !/^\d+$/.test(String(order.outAmount))
  )
    throw new Error("A cotação não informou quantidades atômicas válidas.");
  if (
    minimumUnderSlippage(
      String(order.outAmount),
      String(order.otherAmountThreshold),
      input.slippageBps,
    )
  )
    throw new Error(
      "A cotação trouxe um mínimo recebido abaixo do slippage aprovado.",
    );
  const reportedImpact = Number(
    order.priceImpact ?? Number(order.priceImpactPct) * 100,
  );
  const quoteContext: QuoteContext = {
    source: origin,
    mint: input.inputMint,
    amountAtomic: amount,
    expectedOutputAtomic: String(order.outAmount),
    slippageBps: input.slippageBps,
    operation: operationId,
    ms: Math.round(quoteMs),
  };
  // The approved minimum is judged on this quote alone: checked before the
  // impact probe, a refusal by it costs one request to Jupiter, not two. A
  // protective exit keeps its order of checks (its ladder reads the reason).
  if (
    origin !== "protective-exit" &&
    belowExitFloor(input, String(order.otherAmountThreshold))
  )
    enforceExitQuote(
      {
        outputMint: input.outputMint,
        zapMinOutputSol: input.zapMinOutputSol,
        quote: input.quote,
      },
      {
        priceImpactPercent: reportedImpact,
        minimumOutputAtomic: String(order.otherAmountThreshold),
      },
      quoteContext,
    );
  const impact = await effectivePriceImpact(
    reportedImpact,
    {
      inputMint: input.inputMint,
      outputMint: input.outputMint,
      inAmount: amount,
      outAmount: String(order.outAmount),
    },
    input.slippageBps,
    input.priorityFeeLamports,
    key,
    origin,
  );
  enforceExitQuote(
    input,
    {
      priceImpactPercent: impact.percent,
      minimumOutputAtomic: String(order.otherAmountThreshold),
    },
    quoteContext,
  );
  const tx = VersionedTransaction.deserialize(
    Buffer.from(order.transaction, "base64"),
  );
  if (!tx.message.staticAccountKeys[0].equals(new PublicKey(wallet)))
    throw new Error("A cotação não usa a carteira conectada como pagadora.");
  const c = rpc();
  // What the review approves, in atomic units; stored in the details so the
  // signing paths check the same route arguments again.
  const approved = {
    inAmountAtomic: amount,
    minimumOutputAtomic: String(order.otherAmountThreshold),
    feeBps: Number(order.feeBps || 0),
  };
  // Before simulation and long before any signature (also for Zap Out and
  // TP/SL children): only the allowlisted instructions of a swap, with route
  // arguments within this quote.
  await assertJupiterSwapTransaction(
    order.transaction,
    swapLimits(input, wallet, approved),
    c,
  );
  const simulationStarted = performance.now();
  const sim = await c.simulateTransaction(tx, {
    sigVerify: false,
    commitment: "confirmed",
  });
  const simulationMs = performance.now() - simulationStarted;
  if (sim.value.err) {
    noteSimulationRefusal("swap-build", sim.value, { slot: sim.context?.slot });
    throw new Error(
      // With the program's own words: the error code alone does not say
      // which program refused, nor why.
      `O swap não passou na simulação: ${simulationRefusal(sim.value.err, sim.value.logs)}`,
    );
  }
  const height = await c.getBlockHeight();
  const quotedHeight = Number(order.lastValidBlockHeight);
  if (!Number.isSafeInteger(quotedHeight))
    throw new Error("A cotação não informou a validade do blockhash.");
  if (quotedHeight <= height)
    throw new Error("Cotação expirada. Tente novamente.");
  // The expiry proof (a second sale may follow it) never trusts Jupiter's
  // figure alone. Our simulation just accepted this blockhash, so it was
  // produced at or below the simulating bank and lapses at most 150 blocks
  // later; the margin covers a load-balanced RPC answering the height from
  // a node behind that bank. Later is safe: it only delays a retry.
  const validHeight = Math.max(
    quotedHeight,
    height + 150 + EXPIRY_HEIGHT_MARGIN,
  );
  const op: Operation = {
    id: operationId || randomUUID(),
    wallet,
    network,
    // Only the dollar world writes it: SOL swaps stay byte-identical.
    ...(input.quote === "USDC" ? { quote: "USDC" as const } : {}),
    input,
    metrics: {
      schemaVersion: 1,
      engineVersion: SWAP_ENGINE_VERSION,
      quoteMs,
      buildMs: performance.now() - started,
    },
    status: "review",
    summary: `Swap de ${input.swapAmount} unidades do token de entrada. Revise os mints e o mínimo recebido na carteira.`,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 45000).toISOString(),
    details: {
      inputMint: input.inputMint,
      outputMint: input.outputMint,
      inAmount: input.swapAmount,
      // Plain decimals (toFixed): toString writes an amount under 1e-6 in
      // exponential notation ("9.54e-7"), which toAtomic refuses.
      outAmount: new Decimal(order.outAmount)
        .div(new Decimal(10).pow(to.decimals))
        .toFixed(),
      minimumOutput: new Decimal(order.otherAmountThreshold)
        .div(new Decimal(10).pow(to.decimals))
        .toFixed(),
      priceImpactPercent: Number.isFinite(impact.percent) ? impact.percent : 0,
      ...(impact.reported !== undefined
        ? { reportedPriceImpactPercent: impact.reported }
        : {}),
      router: order.router,
      requestId: order.requestId,
      ...approved,
    },
    steps: [
      {
        index: 0,
        label: "Swap Jupiter",
        buildContextSlot: sim.context.slot,
        transaction: order.transaction,
        blockhash: tx.message.recentBlockhash,
        lastValidBlockHeight: validHeight,
        sendUntilBlockHeight: quotedHeight,
        status: "ready",
        simulation: "passed",
        feeLamports: await messageFee(c, tx.message),
        metrics: {
          provider: "jupiter-execute",
          bytes: tx.serialize().length,
          unitsConsumed: sim.value.unitsConsumed,
          simulationSlot: sim.context.slot,
          simulationMs,
        },
        balanceChanges: [],
      },
    ],
  };
  if (options.persist !== false) await put("operation", op.id, wallet, op);
  return op;
}
