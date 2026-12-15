import type { AuditInput } from "./audit-model";
import { CLAIM_DUST_USDC_ATOMIC } from "./claim-sale";
import { isSweepMint, sweepAlwaysProtected } from "./keep-mints";
import { SOL } from "./tokens";
import { SOL_OUTPUT, USDC_OUTPUT } from "./sale-output";
import type { Operation, OperationInput } from "./types";
import {
  atomicToDecimal,
  sweepFloorOutput,
  sweepFloorSol,
  sweepInterrupted,
  sweepQuotaAllows,
  sweepQuotaText,
  sweepRefusal,
  type SweepHolding,
  type SweepQuoteResult,
  type SweepUsage,
} from "./wallet-sweep";

/** `POST /engine/control/sell-token`: the owner's local, narrow way to sell
 * ONE token of the vault's wallet to SOL right now (or, with `to: "usdc"`, to
 * USDC: the explicit emergency sale of a dollar-world token, which never
 * depends on the `sell` switch: only a local control token reaches this
 * route, so it is the owner's own hand, and a token must never be stuck). It is the sale of the
 * Telegram "🧹 Vender mesmo assim" (one swap of the whole balance, the same
 * Jupiter quote, the sweep's priority fee and minimum, bundle delivery by the
 * same executor), driven by the control token instead of a button.
 *
 * It only takes a mint (and two flags). It never takes a destination or an
 * amount: the input is always mint → SOL, in the vault's own wallet, for the
 * balance read now. Pure decisions and the order of the steps live here; all
 * I/O comes in through `SellTokenDependencies`, so tests run offline. */
export const SELL_TOKEN_ACTOR = "engine_control";
export const SELL_TOKEN_DEFAULT_IMPACT_BPS = 300;
export const SELL_TOKEN_MAX_IMPACT_BPS = 1000;
const USDC_ACCOUNT_MARGIN = 5_000_000;
/** How long the call follows the sale before saying it is still in flight. */
export const SELL_TOKEN_WAIT_MS = 120_000;
const POLL_MS = 2_000;

/** The token of a LIVE dollar-world rule asked to be sold into SOL (the
 * default): the dollar world sells into USDC, only on the explicit `--to usdc`. */
export const SELL_DOLLAR_REFUSAL =
  "Token de uma posição em dólar: a venda é em USDC, nunca em SOL. Use o comando explícito com --to usdc (com --release se o token estiver em 🔒 Não vender). Nada foi vendido.";
/** A token known only from SOL-world pools, asked into USDC. */
export const SELL_SOL_TOKEN_TO_USDC =
  "Esse token é de pool em SOL: este comando não o vende em USDC (tire o --to usdc para vender em SOL). Nada foi vendido.";
export const SELL_WORLD_UNREADABLE =
  "Não foi possível verificar de que mundo (SOL ou dólar) é o token: nada foi vendido.";
export const SELL_LIVE_DOLLAR_NEEDS_RELEASE =
  "Esse token é de um Auto Grid em dólar ainda ativo: para vender mesmo assim em USDC reenvie com --release. Nada foi vendido.";
export const SELL_NO_USDC_ACCOUNT =
  "A carteira não tem conta de USDC e falta SOL para criá-la (aluguel de cerca de 0.002 SOL). Nada foi vendido.";
export type SellTokenRequest = {
  mint: string;
  release: boolean;
  maxImpactBps: number;
  /** What the token is sold into: absent or "sol" = SOL (as ever); "usdc" =
   * the dollar world's explicit emergency sale. Never inferred. */
  to?: "sol" | "usdc";
  /** Asked by the dollar world's automatic sweep (dollar-sweep.ts), never by
   * the route (its body cannot carry it): a sale quoted under the dust floor
   * (SELL_DUST_USDC_ATOMIC) is not made. The owner's own command sells any
   * balance, as ever. */
  sweep?: true;
};
/** A sweep's sale into USDC quoted under this is dust: the network fee (in
 * SOL) is worth more. The claim sale's threshold, US$ 0.10. */
export const SELL_DUST_USDC_ATOMIC = CLAIM_DUST_USDC_ATOMIC;
export type SellTokenResult = {
  ok: boolean;
  operation?: string;
  signature?: string;
  solReceived?: number;
  /** A sale `to: "usdc"`: the US$ (USDC) received. */
  usdcReceived?: number;
  /** The sale may still land: do not send it again. */
  pending?: true;
  /** A sweep's sale refused as dust (nothing was planned). */
  dust?: true;
  message: string;
};
export type SellTokenParsed =
  | { ok: true; request: SellTokenRequest }
  | { ok: false; message: string };

/** The body, strictly: only `mint`, `release` and `maxImpactBps` exist. Any
 * other key (a destination, an amount, another mint) refuses the call. */
export function parseSellTokenBody(raw: unknown): SellTokenParsed {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, message: "Corpo inválido: envie { mint }." };
  const body = raw as Record<string, unknown>;
  const extra = Object.keys(body).filter(
    (key) => !["mint", "release", "maxImpactBps", "to"].includes(key),
  );
  if (extra.length)
    return {
      ok: false,
      message: `Campo não aceito: ${extra.slice(0, 3).join(", ").slice(0, 60)}. Este comando só vende um token para SOL (ou, com to: "usdc", para USDC) na própria carteira.`,
    };
  if (body.to !== undefined && body.to !== "sol" && body.to !== "usdc")
    return { ok: false, message: 'to deve ser "sol" ou "usdc".' };
  if (!isSweepMint(body.mint)) return { ok: false, message: "Mint inválido." };
  if (body.release !== undefined && typeof body.release !== "boolean")
    return { ok: false, message: "release deve ser true ou false." };
  let maxImpactBps = SELL_TOKEN_DEFAULT_IMPACT_BPS;
  if (body.maxImpactBps !== undefined) {
    const value = body.maxImpactBps;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > SELL_TOKEN_MAX_IMPACT_BPS
    )
      return {
        ok: false,
        message: `maxImpactBps deve ser inteiro de 1 a ${SELL_TOKEN_MAX_IMPACT_BPS}.`,
      };
    maxImpactBps = value;
  }
  return {
    ok: true,
    request: {
      mint: body.mint,
      release: body.release === true,
      maxImpactBps,
      ...(body.to !== undefined ? { to: body.to } : {}),
    },
  };
}

export type SellTokenDependencies = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The unlocked vault; null while it is locked. */
  vault: () => { wallet: string; grant: string } | null;
  /** Global pause / kill switch of the automations. */
  paused: (wallet: string) => Promise<boolean>;
  /** Mainnet and a Jupiter key. */
  available: () => boolean;
  stopping?: () => boolean;
  /** The owner's slippage and priority fee (Ajustes); null: unknown. */
  settings: () => Promise<{
    slippageBps: number;
    priorityFeeLamports: number;
  } | null>;
  /** One sweep/sale at a time, shared with the sweeps; undefined: busy. */
  hold: () => (() => void) | undefined;
  holder?: () => string | undefined;
  usage: () => SweepUsage & { protectiveExits: number };
  tokens: (wallet: string) => Promise<{ holdings: SweepHolding[] }>;
  /** Mint → why an operation or rule holds it (throws if unreadable). */
  locked: (wallet: string) => Promise<Map<string, string>>;
  /** The "🔒 Não vender" list (throws if unreadable). */
  keepList: (wallet: string) => Promise<{ mint: string; symbol: string }[]>;
  /** Takes `mint` off the list; false: it was not there. */
  release: (wallet: string, mint: string) => Promise<boolean>;
  /** Puts it back (the sale did not leave). */
  restoreKeep: (wallet: string, mint: string, symbol: string) => Promise<void>;
  /** Mints of the dollar world (token of a USDC position or of a USDC rule,
   * live or keep-listed). Throws if unreadable: then nothing is sold. */
  dollarMints?: (wallet: string) => Promise<ReadonlySet<string>>;
  /** The worlds the wallet's tokens are known from (its stored operations and
   * rules): tokens of dollar-world pools and of SOL-world pools. Throws if
   * unreadable (then nothing is sold, in either direction). */
  tokenWorlds?: (
    wallet: string,
  ) => Promise<{ dollar: ReadonlySet<string>; sol: ReadonlySet<string> }>;
  /** `to: "usdc"` only: the wallet's USDC account (read-only) and its SOL, to
   * know whether the sale must create the account and can pay its rent.
   * null: unreadable (the sale goes on, the swap's simulation decides). */
  outputAccount?: (wallet: string) => Promise<{
    exists: boolean;
    rentLamports: number;
    solLamports: number;
  } | null>;
  /** US$ a USDC sale brought (its receipt). */
  receivedUsdc?: (op: Operation) => number | undefined;
  quote: (
    mint: string,
    amountAtomic: string,
    slippageBps: number,
    priorityFeeLamports: number,
    /** `to: "usdc"` only: the output mint (absent = SOL, as ever). */
    outputMint?: string,
  ) => Promise<SweepQuoteResult>;
  plan: (
    input: OperationInput,
    wallet: string,
    grant: string,
    requestKey: string,
    options: { jupiterOrigin: "sweep"; sweepId: string },
  ) => Promise<Operation>;
  reviewHash: (op: Operation) => string;
  execute: (
    id: string,
    wallet: string,
    grant: string,
    reviewHash: string,
  ) => Promise<Operation>;
  getOperation: (id: string, wallet: string) => Promise<Operation | null>;
  cancel: (id: string, wallet: string) => Promise<unknown>;
  received: (op: Operation) => number | undefined;
  audit: (input: AuditInput) => Promise<unknown>;
  log: (message: string) => void;
  id: () => string;
};

const text = (error: unknown) =>
  (error instanceof Error ? error.message : String(error ?? "")).split("\n")[0];
const isSettled = (op: Operation) =>
  op.status === "completed" ||
  op.status === "failed" ||
  op.status === "cancelled";
const signatureOf = (op: Operation) =>
  [...op.steps].reverse().find((step) => step.signature)?.signature;
/** Planned, nothing ever signed: safe to cancel. */
const neverSigned = (op: Operation) =>
  op.status === "review" && !op.cancelledAt && !signatureOf(op);

export function createSellToken(d: SellTokenDependencies) {
  /** Mints being sold by this command (a second call for it is refused). */
  const inFlight = new Set<string>();

  async function sell(request: SellTokenRequest): Promise<SellTokenResult> {
    const { mint } = request;
    const refuse = (message: string): SellTokenResult => ({
      ok: false,
      message,
    });
    if (sweepAlwaysProtected(mint) || mint === SOL)
      return refuse("Token protegido (SOL, USDC, USDT): não é vendido aqui.");
    if (d.stopping?.()) return refuse("O engine está encerrando.");
    if (!d.available())
      return refuse("Venda indisponível: exige mainnet e a chave Jupiter.");
    const vault = d.vault();
    if (!vault) return refuse("Cofre travado: destrave antes de vender.");
    const { wallet, grant } = vault;
    if (await d.paused(wallet))
      return refuse(
        "Pausa global/kill switch ligado: nada é vendido enquanto estiver ativo.",
      );
    // What the token is sold into, only ever as the caller said it.
    const to = request.to ?? "sol";
    const output = to === "usdc" ? USDC_OUTPUT : SOL_OUTPUT;
    let liveDollar = false;
    if (d.dollarMints) {
      let dollar: ReadonlySet<string>;
      try {
        dollar = await d.dollarMints(wallet);
      } catch {
        return refuse(
          "Não foi possível verificar se o token é de uma posição em dólar: nada foi vendido.",
        );
      }
      liveDollar = dollar.has(mint);
      // A live dollar rule's token is never sold into SOL (the default).
      if (liveDollar && to === "sol") return refuse(SELL_DOLLAR_REFUSAL);
    }
    // The direction is checked against the worlds the token is known from, so
    // a SOL-world token is never sold into USDC by a mistake of the command
    // line. The default sale into SOL is never refused by this check: "venda
    // nunca travada" (a live dollar rule's token is protected above).
    if (d.tokenWorlds && to === "usdc") {
      let worlds: Awaited<ReturnType<NonNullable<typeof d.tokenWorlds>>>;
      try {
        worlds = await d.tokenWorlds(wallet);
      } catch {
        return refuse(SELL_WORLD_UNREADABLE);
      }
      const dollarKnown = worlds.dollar.has(mint) || liveDollar;
      if (worlds.sol.has(mint) && !dollarKnown)
        return refuse(SELL_SOL_TOKEN_TO_USDC);
    }
    // A live Auto Grid of the dollar world: its token leaves only
    // by an explicit release, as the 🔒 list demands in the SOL world.
    if (to === "usdc" && liveDollar && !request.release)
      return refuse(SELL_LIVE_DOLLAR_NEEDS_RELEASE);
    if (inFlight.has(mint))
      return refuse("Já há uma venda deste token em andamento neste comando.");
    // Taken before any await below: a second call finds it busy.
    inFlight.add(mint);
    const hold = d.hold();
    if (!hold) {
      inFlight.delete(mint);
      return refuse(
        d.holder?.() === "auto"
          ? "A varredura automática está vendendo agora. Tente em instantes."
          : "Outra venda manual já está em andamento. Tente em instantes.",
      );
    }
    let released: { symbol: string } | undefined;
    let planned: Operation | undefined;
    let restored = false;
    const record = (
      message: string,
      level: AuditInput["level"],
      data: Record<string, unknown>,
    ) => {
      d.log(
        `[engine_control] sell-token ${mint}: ${message}${data.signature ? ` (assinatura ${data.signature})` : ""}`,
      );
      return d
        .audit({
          wallet,
          category: "system",
          level,
          message: `engine_control: venda de token · ${message}`,
          data: { actor: SELL_TOKEN_ACTOR, mint, ...data },
        })
        .catch(() => undefined);
    };
    try {
      if ((d.usage().protectiveExits ?? 0) > 0)
        return refuse(
          "Há uma saída de proteção vendendo agora. Tente de novo quando ela terminar.",
        );
      if (!sweepQuotaAllows(d.usage()))
        return refuse(sweepQuotaText(d.usage(), 2));
      const settings = await d.settings();
      if (!settings)
        return refuse(
          "Ajustes (tolerância e taxa de prioridade) indisponíveis: nada foi vendido.",
        );
      const [{ holdings }, locked, keep] = await Promise.all([
        d.tokens(wallet),
        d.locked(wallet),
        d.keepList(wallet),
      ]);
      const marked = keep.find((token) => token.mint === mint);
      if (marked && !request.release)
        return refuse(
          `${marked.symbol} está em 🔒 Não vender. Reenvie com release: true para liberar e vender.`,
        );
      const holding = holdings.find((row) => row.mint === mint);
      if (!holding || !/^[1-9]\d*$/.test(holding.amountAtomic))
        return refuse("Esse token não está na carteira.");
      const using = locked.get(mint);
      if (using) return refuse(`Token em uso (${using}): não vendido agora.`);
      if (holding.frozen)
        return refuse(
          "A conta desse token está congelada: não dá para vender.",
        );
      // The dollar world's account for the proceeds: created by the swap
      // itself if missing, which costs rent in SOL (checked, never assumed).
      if (to === "usdc" && d.outputAccount) {
        const account = await d.outputAccount(wallet).catch(() => null);
        if (
          account &&
          !account.exists &&
          account.solLamports < account.rentLamports + USDC_ACCOUNT_MARGIN
        )
          return refuse(SELL_NO_USDC_ACCOUNT);
      }
      const quote =
        to === "usdc"
          ? await d.quote(
              mint,
              holding.amountAtomic,
              settings.slippageBps,
              settings.priorityFeeLamports,
              USDC_OUTPUT.mint,
            )
          : await d.quote(
              mint,
              holding.amountAtomic,
              settings.slippageBps,
              settings.priorityFeeLamports,
            );
      if (!quote.ok)
        return refuse(`Sem cotação agora (${quote.kind}): ${quote.reason}`);
      const impactBps = Math.round(quote.priceImpactPercent * 100);
      if (!Number.isFinite(quote.priceImpactPercent))
        return refuse("Impacto de preço indisponível: nada foi vendido.");
      if (impactBps > request.maxImpactBps)
        return refuse(
          `Impacto de preço ${quote.priceImpactPercent}% acima do limite de ${request.maxImpactBps / 100}%: nada foi vendido.`,
        );
      // The dollar sweep sells a balance whose price it does not know: the
      // quote is what tells dust apart, as the SOL sweep's floor does. After
      // the impact limit: a token whose liquidity vanished is refused (and
      // told) for its impact, never taken for dust.
      if (
        request.sweep &&
        to === "usdc" &&
        (!/^\d+$/.test(quote.expectedOutputAtomic) ||
          BigInt(quote.expectedOutputAtomic) < SELL_DUST_USDC_ATOMIC)
      )
        return {
          ok: false,
          dust: true,
          message: `Valor pequeno demais: a cotação paga menos de US$ ${(Number(SELL_DUST_USDC_ATOMIC) / 1e6).toFixed(2)} e a taxa de rede vale mais. Nada foi vendido.`,
        };
      // The last gates, with no await between them and the release.
      if (d.stopping?.()) return refuse("O engine está encerrando.");
      const current = d.vault();
      if (!current || current.wallet !== wallet)
        return refuse("Cofre travado: destrave antes de vender.");
      if (marked) {
        const done = await d.release(wallet, mint);
        if (done) released = { symbol: marked.symbol };
      }
      const id = d.id();
      const op = await d.plan(
        {
          // The dollar world marks its sale (and only it).
          ...(to === "usdc" ? { quote: "USDC" as const } : {}),
          action: "swap",
          inputMint: mint,
          outputMint: output.mint,
          // Exactly the balance read now, never an amount the caller sent.
          swapAmount: atomicToDecimal(holding.amountAtomic, holding.decimals),
          slippageBps: settings.slippageBps,
          priorityFeeLamports: settings.priorityFeeLamports,
          zapMaxPriceImpactBps: request.maxImpactBps,
          zapMinOutputSol:
            to === "usdc"
              ? sweepFloorOutput(
                  quote.expectedOutputAtomic,
                  settings.slippageBps,
                  output.decimals,
                )
              : sweepFloorSol(quote.expectedOutputAtomic, settings.slippageBps),
        },
        wallet,
        grant,
        `engine-control-${id}`,
        { jupiterOrigin: "sweep", sweepId: `engine-control-${id}` },
      );
      planned = op;
      await record("plano criado", "info", {
        operation: op.id,
        amountAtomic: holding.amountAtomic,
        expectedOutputAtomic: quote.expectedOutputAtomic,
        minimumOutputAtomic: quote.minimumOutputAtomic,
        priceImpactPercent: quote.priceImpactPercent,
        slippageBps: settings.slippageBps,
        priorityFeeLamports: settings.priorityFeeLamports,
        maxImpactBps: request.maxImpactBps,
        releasedKeep: !!released,
        ...(to === "usdc" ? { to } : {}),
      });
      let settled = await d.execute(op.id, wallet, grant, d.reviewHash(op));
      const started = d.now();
      while (!isSettled(settled) && d.now() - started < SELL_TOKEN_WAIT_MS) {
        await d.sleep(POLL_MS);
        settled =
          (await d.getOperation(op.id, wallet).catch(() => null)) ?? settled;
      }
      const signature = signatureOf(settled);
      if (!isSettled(settled)) {
        released = undefined; // may still land: the mark is not restored
        await record("ainda em andamento", "warning", {
          operation: op.id,
          signature,
        });
        return {
          ok: false,
          pending: true,
          operation: op.id,
          ...(signature ? { signature } : {}),
          message:
            "A venda ainda está em andamento. Não reenvie: acompanhe em Operações.",
        };
      }
      if (settled.status !== "completed") {
        const reason =
          settled.steps.find((step) => step.error)?.error ||
          settled.recovery?.message ||
          settled.status;
        // A sale that left a signature may have landed: never restored.
        if (signature) released = undefined;
        await record("venda falhou", "warning", {
          operation: op.id,
          signature,
          reason: text(reason),
        });
        return {
          ok: false,
          operation: op.id,
          ...(signature ? { signature } : {}),
          message: `A venda falhou: ${sweepRefusal(text(reason)) ?? text(reason)}`,
        };
      }
      // The receipt is read by the reconciliation: a short wait for it.
      let receivedOp = settled;
      const read = (o: Operation) =>
        to === "usdc" ? d.receivedUsdc?.(o) : d.received(o);
      let got = read(receivedOp);
      for (let i = 0; got === undefined && i < 4; i++) {
        await d.sleep(POLL_MS);
        receivedOp =
          (await d.getOperation(op.id, wallet).catch(() => null)) ?? receivedOp;
        got = read(receivedOp);
      }
      released = undefined;
      await record("vendido", "info", {
        operation: op.id,
        signature,
        ...(to === "usdc" ? { usdcReceived: got } : { solReceived: got }),
        amountAtomic: holding.amountAtomic,
      });
      return {
        ok: true,
        operation: op.id,
        ...(signature ? { signature } : {}),
        ...(got !== undefined
          ? to === "usdc"
            ? { usdcReceived: got }
            : { solReceived: got }
          : {}),
        message:
          got !== undefined
            ? `Vendido: recebidos ${got} ${output.name}.`
            : "Vendido (recibo ainda não lido).",
      };
    } catch (error) {
      const message = text(error);
      let landed = false;
      if (planned) {
        // A swap planned but not sent must not stay executable; one whose
        // signature may have left is only reported.
        await d.cancel(planned.id, wallet).catch(() => undefined);
        const after = await d
          .getOperation(planned.id, wallet)
          .catch(() => undefined);
        if (
          after === undefined ||
          (after && !neverSigned(after) && !isSettled(after))
        )
          landed = true;
        else if (after && signatureOf(after)) landed = true;
      }
      if (released && !landed)
        await d
          .restoreKeep(wallet, mint, released.symbol)
          .then(() => {
            restored = true;
            released = undefined;
          })
          .catch((error) =>
            d.log(
              `[engine_control] sell-token: não foi possível recolocar ${mint} em 🔒: ${text(error)}`,
            ),
          );
      const why = sweepInterrupted(error) ?? sweepRefusal(message) ?? message;
      await record(`recusada: ${why}`, "warning", {
        ...(planned ? { operation: planned.id } : {}),
        keepRestored: restored,
      });
      return {
        ok: false,
        ...(planned ? { operation: planned.id } : {}),
        ...(landed ? { pending: true as const } : {}),
        message: landed
          ? `Falha com a venda possivelmente em andamento (${why}). Não reenvie: confira em Operações.`
          : `Nada foi vendido: ${why}`,
      };
    } finally {
      hold();
      inFlight.delete(mint);
    }
  }
  return { sell };
}

/** The control route: parse the body, then sell. `make` builds the sale with
 * the engine's real dependencies once, at the first call. */
let shared: ReturnType<typeof createSellToken> | undefined;
export async function handleSellToken(
  raw: unknown,
  make: () => Promise<ReturnType<typeof createSellToken>>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = parseSellTokenBody(raw);
  if (!parsed.ok)
    return { status: 400, body: { ok: false, message: parsed.message } };
  shared ??= await make();
  const result = await shared.sell(parsed.request);
  return {
    status: result.ok ? 200 : result.pending ? 202 : 409,
    body: { ...result, operation: result.operation },
  };
}
