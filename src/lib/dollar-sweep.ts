/** The dollar world's leftover sweep: what the automatic wallet sweep does for
 * a token of a TOKEN-USDC pool, which the sweep into SOL never touches
 * (wallet-sweep.ts `withDollarTokens`). It runs on the owner's own interval
 * (`autoSweepMinutes`; zero = off) and ONLY while the dollar world's `sell`
 * switch is on, and it sells a leftover INTO USDC, never into SOL:
 * - a SOL-world token is never sold here (only tokens known from dollar pools
 *   alone; a token also known from SOL pools stays with the SOL sweep);
 * - never the token of a live dollar rule (Auto Grid), never one
 *   the owner marked "🔒 Não vender", never one in use by an operation or
 *   rule (the engine's sell-token checks the same again before it plans);
 * - only a balance that sat unchanged in the wallet for a whole interval (it
 *   may belong to an operation that has not recorded its use yet);
 * - each sale is the engine's own sell-token (`to: "usdc"`): its quote, its
 *   impact limit, its floor in US$, the USDC account check, the vault
 *   signature and the receipt. Nothing is built here. A balance with no
 *   known price is judged by that quote: under $0.10 it is dust, not sold
 *   (`sweep`: the floor sell-token applies, after its impact limit, to this
 *   sweep's priceless balances only).
 * Pure decisions first, the service after them. */
import type { NotificationEvent } from "./notify";
import type { SellTokenRequest, SellTokenResult } from "./engine-sell-token";
import { sweepAlwaysProtected } from "./keep-mints";
import { CLAIM_DUST_USDC_ATOMIC } from "./claim-sale";
import { USDC_OUTPUT } from "./sale-output";
import type { TokenWorlds } from "./token-worlds";
import type { SweepHolding } from "./wallet-sweep";

/** The impact limit of one sale: the sweep's. */
export const DOLLAR_SWEEP_MAX_IMPACT_BPS = 300;
/** At most this many tokens a pass. */
export const DOLLAR_SWEEP_MAX_TOKENS = 3;
/** Timer slack: a pass that runs a little early still counts as a whole
 * interval later. */
export const DOLLAR_SWEEP_SLACK_MS = 5_000;
/** A token whose sale failed is asked again after 1, 2, 4… intervals, up to
 * this. */
export const DOLLAR_SWEEP_FAILURE_MAX_MS = 6 * 60 * 60_000;
/** The same failure of a token is told at most once in this window. */
export const DOLLAR_SWEEP_NOTICE_MS = 24 * 60 * 60_000;

/** A balance quoted below this many US$ is dust: not sold (the swap's fees
 * would eat it). The claim sale's threshold, $0.10. */
export const DOLLAR_SWEEP_DUST_USD = Number(CLAIM_DUST_USDC_ATOMIC) / 1e6;

/** What one wallet token is, for this sweep. */
export type DollarLeftoverVerdict =
  | { sell: true }
  | { sell: false; why: string };

/** Whether a wallet holding is a leftover this sweep may sell now. Pure. */
export function dollarLeftover(
  holding: SweepHolding,
  context: {
    worlds: TokenWorlds;
    /** Tokens of live dollar rules. */
    live: ReadonlySet<string>;
    /** The owner's "🔒 Não vender" list (mints). */
    kept: ReadonlySet<string>;
    /** Mint → why an operation or rule holds it. */
    locked: ReadonlyMap<string, string>;
    /** What the wallet held of it the pass before (atomic), when seen. */
    seen?: { amountAtomic: string; at: number };
    now: number;
    intervalMs: number;
    /** The balance's value in US$ when a price is known; unknown never
     * blocks (the engine's own quote and floor decide). */
    valueUsd?: number;
  },
): DollarLeftoverVerdict {
  const { mint } = holding;
  const no = (why: string): DollarLeftoverVerdict => ({ sell: false, why });
  if (sweepAlwaysProtected(mint)) return no("protegido");
  if (!context.worlds.dollar.has(mint)) return no("não é de pool em dólar");
  // A token also known from SOL pools stays with the SOL sweep.
  if (context.worlds.sol.has(mint)) return no("também é de pool em SOL");
  if (context.live.has(mint)) return no("Auto Grid em dólar ativo");
  if (context.kept.has(mint)) return no("🔒 Não vender");
  const held = context.locked.get(mint);
  if (held) return no(`em uso: ${held}`);
  if (holding.frozen) return no("conta congelada");
  if (!/^[1-9]\d*$/.test(holding.amountAtomic)) return no("sem saldo");
  if (
    context.valueUsd !== undefined &&
    context.valueUsd < DOLLAR_SWEEP_DUST_USD
  )
    return no("valor pequeno");
  const { seen } = context;
  // A balance is sold only when it sat unchanged for a whole interval.
  if (
    !seen ||
    seen.amountAtomic !== holding.amountAtomic ||
    context.now - seen.at < context.intervalMs - DOLLAR_SWEEP_SLACK_MS
  )
    return no("aguardando estabilizar");
  return { sell: true };
}

export type DollarSweepDependencies = {
  now: () => number;
  /** The unlocked vault; null while it is locked. */
  vault: () => { wallet: string; grant: string } | null;
  /** The owner's interval (ms; zero or less = off) and "🔒 Não vender" list;
   * null: nobody to answer for it. Throws when the list cannot be read:
   * nothing is sold on a list nobody read. */
  settings: (
    wallet: string,
  ) => Promise<{ intervalMs: number; keepMints: readonly string[] } | null>;
  /** The dollar world's `sell` switch. */
  enabled: () => boolean;
  paused: (wallet: string) => Promise<boolean>;
  available: () => boolean;
  stopping?: () => boolean;
  tokens: (wallet: string) => Promise<{ holdings: SweepHolding[] }>;
  /** The dollar and SOL tokens known from the stored operations and rules. */
  worlds: (wallet: string) => Promise<TokenWorlds>;
  /** Tokens of live dollar rules. */
  live: (wallet: string) => Promise<ReadonlySet<string>>;
  /** Mint → why an operation or rule holds it (throws if unreadable). */
  locked: (wallet: string) => Promise<ReadonlyMap<string, string>>;
  /** Mint → US$ value of the holdings (those with a price). Optional and
   * best effort: a failure or a missing price means "unknown", not dust. */
  values?: (holdings: SweepHolding[]) => Promise<Record<string, number>>;
  /** The engine's sell-token. */
  sell: (request: SellTokenRequest) => Promise<SellTokenResult>;
  symbols?: (mints: string[]) => Promise<Record<string, string>>;
  notify: (event: NotificationEvent) => void;
  audit: (input: {
    wallet: string;
    category: "system";
    level: "info" | "warning";
    message: string;
    data?: Record<string, unknown>;
  }) => Promise<unknown>;
  log: (message: string) => void;
};

export function createDollarSweep(d: DollarSweepDependencies) {
  let busy = false;
  let lastPass: number | undefined;
  /** What each dollar token held at the last look (memory: a restart waits
   * one more interval). */
  const seen = new Map<string, { amountAtomic: string; at: number }>();
  /** Tokens whose sale failed: not asked again before `until`. */
  const failed = new Map<
    string,
    { count: number; until: number; toldAt?: number }
  >();

  async function tick(): Promise<void> {
    if (busy || d.stopping?.()) return;
    if (!d.enabled() || !d.available()) return;
    const vault = d.vault();
    if (!vault) return;
    busy = true;
    try {
      const { wallet } = vault;
      const settings = await d.settings(wallet);
      if (!settings || !(settings.intervalMs > 0)) return;
      const now = d.now();
      if (
        lastPass !== undefined &&
        now - lastPass < settings.intervalMs - DOLLAR_SWEEP_SLACK_MS
      )
        return;
      if (await d.paused(wallet)) return;
      lastPass = now;
      const [{ holdings }, worlds] = await Promise.all([
        d.tokens(wallet),
        d.worlds(wallet),
      ]);
      const dollar = holdings.filter(
        (holding) =>
          worlds.dollar.has(holding.mint) &&
          !sweepAlwaysProtected(holding.mint),
      );
      // The balance seen last time decides this time; this look is what the
      // next pass will compare with.
      const before = new Map(seen);
      for (const holding of dollar) {
        const known = seen.get(holding.mint);
        if (!known || known.amountAtomic !== holding.amountAtomic)
          seen.set(holding.mint, {
            amountAtomic: holding.amountAtomic,
            at: now,
          });
      }
      for (const mint of [...seen.keys()])
        if (!dollar.some((holding) => holding.mint === mint)) seen.delete(mint);
      if (!dollar.length) return;
      const [live, locked] = await Promise.all([
        d.live(wallet),
        d.locked(wallet),
      ]);
      const kept = new Set(settings.keepMints);
      const values: Record<string, number> = await (
        d.values?.(dollar) ?? Promise.resolve({})
      ).catch(() => ({}));
      let sold = 0;
      for (const holding of dollar) {
        if (sold >= DOLLAR_SWEEP_MAX_TOKENS || d.stopping?.()) break;
        const back = failed.get(holding.mint);
        if (back && now < back.until) continue;
        const verdict = dollarLeftover(holding, {
          worlds,
          live,
          kept,
          locked,
          seen: before.get(holding.mint),
          now,
          intervalMs: settings.intervalMs,
          valueUsd: values[holding.mint],
        });
        if (!verdict.sell) continue;
        // The vault and the switch are asked again right before each sale.
        if (!d.enabled() || !d.vault()) return;
        sold++;
        const result = await d.sell({
          mint: holding.mint,
          release: false,
          maxImpactBps: DOLLAR_SWEEP_MAX_IMPACT_BPS,
          to: "usdc",
          // A balance with no known price: dust by its quote is not sold (a
          // known price was judged above, by dollarLeftover).
          ...(values[holding.mint] === undefined
            ? { sweep: true as const }
            : {}),
        });
        await report(wallet, holding, result, now, settings.intervalMs);
      }
    } finally {
      busy = false;
    }
  }

  async function report(
    wallet: string,
    holding: SweepHolding,
    result: SellTokenResult,
    now: number,
    intervalMs: number,
  ) {
    const symbol =
      (await d.symbols?.([holding.mint]).catch(() => undefined))?.[
        holding.mint
      ] ?? `${holding.mint.slice(0, 4)}…${holding.mint.slice(-4)}`;
    if (result.ok) {
      failed.delete(holding.mint);
      seen.delete(holding.mint);
      d.log(`[dollar-sweep] ${symbol} vendido em USDC.`);
      await d
        .audit({
          wallet,
          category: "system",
          level: "info",
          message: `Varredura em dólar: ${symbol} vendido em USDC.`,
          data: { mint: holding.mint, operation: result.operation },
        })
        .catch(() => undefined);
      d.notify({
        type: "wallet-sweep",
        level: "info",
        wallet,
        title: "Varredura em dólar: token vendido em USDC",
        details: [
          `${symbol} vendido em USDC${
            result.usdcReceived !== undefined
              ? `: recebidos $${result.usdcReceived.toFixed(2)}`
              : ""
          }.`,
        ],
        ...(result.signature ? { signature: result.signature } : {}),
        subject: `dollar-sweep:${holding.mint}`,
      });
      return;
    }
    // The sweep or a protective sale holds the quota/engine for a moment, or
    // a sale of this token is still landing: nothing was learned about it.
    if (
      result.pending ||
      /varredura|Outra venda|proteção/i.test(result.message)
    )
      return;
    const previous = failed.get(holding.mint);
    const count = (previous?.count ?? 0) + 1;
    const wait = Math.min(
      DOLLAR_SWEEP_FAILURE_MAX_MS,
      intervalMs * 2 ** (count - 1),
    );
    // Dust by its quote: asked again later (its price may rise), never told.
    if (result.dust) {
      failed.set(holding.mint, { ...previous, count, until: now + wait });
      d.log(`[dollar-sweep] ${symbol} não vendido: ${result.message}`);
      return;
    }
    const told =
      previous?.toldAt !== undefined &&
      now - previous.toldAt < DOLLAR_SWEEP_NOTICE_MS;
    failed.set(holding.mint, {
      count,
      until: now + wait,
      toldAt: told ? previous!.toldAt : now,
    });
    d.log(`[dollar-sweep] ${symbol} não vendido: ${result.message}`);
    if (told) return;
    d.notify({
      type: "wallet-sweep",
      level: "warning",
      wallet,
      title: "Varredura em dólar: token não vendido",
      details: [
        `${symbol} ficou na carteira: ${result.message}`,
        `A venda dele é em USDC (${USDC_OUTPUT.name}); ele não é vendido em SOL. Para vender agora: o comando explícito sell-token --to usdc.`,
      ],
      subject: `dollar-sweep:${holding.mint}:failed`,
    });
  }
  return { tick };
}
export type DollarSweep = ReturnType<typeof createDollarSweep>;
