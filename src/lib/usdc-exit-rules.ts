import type { NotificationEvent } from "./notify";
import {
  USDC_MINT,
  operationWorldOf,
  quoteOfPool,
  ruleQuote,
  type Quote,
  type QuotePoolLike,
} from "./quote";
import { isExitActive } from "./rule-state";
import type { Operation, PositionExitRule, RangeFollowRule } from "./types";

export interface UsdcRuleRow {
  kind: "position-exit" | "range-follow";
  pool: string;
  id: string;
  trigger: string;
  enabled: boolean;
  /** A TP/SL on a dollar pool written before the dollar world judged it (no
   * `quote` mark, or a unit other than "usd"): its PnL triggers never evaluate
   * (the PnL is read in SOL, which a dollar position does not have) and its
   * exit is refused by the dollar guard, so it sells nothing. It protects
   * nothing: re-arm it (Configure) or turn it off. */
  legacy?: boolean;
}

type AnyRule = Omit<Partial<PositionExitRule>, "state"> &
  Omit<Partial<RangeFollowRule>, "state"> & {
    id: string;
    pool: string;
    state?: string;
  };

/** A TP/SL written before the dollar world judged it: no dollar mark, or a
 * unit other than "usd". On a dollar position its PnL triggers never evaluate
 * and its exit is refused by the dollar guard (auto-grid-guard.ts
 * assertUsdcExitLink): it protects nothing. Pure. */
export const legacyDollarExit = (rule: {
  quote?: string;
  config?: { unit?: string };
}) => rule.quote !== "USDC" || rule.config?.unit !== "usd";

/** What a card says of a TP/SL that is on but protects nothing: the rule is
 * active and legacy (`legacyDollarExit`) and its position's pool is a dollar
 * one, judged as the position itself is (mints and the token's symbol). */
export const exitProtectsNothing = (
  rule: Parameters<typeof isExitActive>[0] &
    Parameters<typeof legacyDollarExit>[0],
  pool: QuotePoolLike,
) =>
  isExitActive(rule) && legacyDollarExit(rule) && quoteOfPool(pool) === "USDC";

/** "TP 30% / SL 20%", or what else the rule watches. */
const triggerText = (c: PositionExitRule["config"] | undefined) =>
  [
    c?.takeProfitPercent !== undefined && `TP ${c.takeProfitPercent}%`,
    c?.stopLossPercent !== undefined && `SL ${c.stopLossPercent}%`,
  ]
    .filter(Boolean)
    .join(" / ") || "(outros gatilhos)";

export function usdcRuleRows(
  exits: PositionExitRule[],
  follows: RangeFollowRule[],
  operations: Operation[],
): UsdcRuleRow[] {
  const dollarPools = new Set<string>();
  for (const op of operations) {
    const pool = op.input?.pool ?? (op.details?.pool as string | undefined);
    if (pool && operationWorldOf(op) === "USDC") dollarPools.add(pool);
  }
  const isDollar = (rule: AnyRule) =>
    ruleQuote(rule) === "USDC" ||
    rule.mintY === USDC_MINT ||
    dollarPools.has(rule.pool);
  const rows: UsdcRuleRow[] = [];
  for (const rule of exits as AnyRule[]) {
    if (!isDollar(rule)) continue;
    rows.push({
      kind: "position-exit",
      pool: rule.pool,
      id: rule.id,
      trigger: triggerText(rule.config),
      enabled: rule.state !== "disabled" && rule.state !== "completed",
      ...(legacyDollarExit(rule) ? { legacy: true as const } : {}),
    });
  }
  for (const rule of follows as AnyRule[]) {
    if (!isDollar(rule)) continue;
    rows.push({
      kind: "range-follow",
      pool: rule.pool,
      id: rule.id,
      trigger: `acompanhamento ${rule.thresholdPercent ?? "?"}%`,
      enabled: rule.state !== "stopped" && rule.state !== "paused",
    });
  }
  return rows;
}

export function inertDollarExits(
  exits: PositionExitRule[],
  operations: Operation[],
): PositionExitRule[] {
  const pools = new Map<string, Quote>();
  const text = (v: unknown) => typeof v === "string" && v !== "";
  for (const op of operations) {
    const pool = op.input?.pool ?? (op.details?.pool as string | undefined);
    if (!pool || pools.get(pool) === "USDC") continue;
    // Only an operation that says its world (its mark, or the pair it
    // recorded) judges the pool; one that carries neither leaves the rule's
    // own mints to decide.
    const says =
      op.quote === "USDC" ||
      op.input?.quote === "USDC" ||
      (text(op.input?.tokenX) && text(op.input?.tokenY)) ||
      (text(op.details?.tokenX) && text(op.details?.tokenY));
    if (says) pools.set(pool, operationWorldOf(op));
  }
  return exits.filter((rule) => {
    if (!isExitActive(rule) || !legacyDollarExit(rule)) return false;
    const world =
      pools.get(rule.pool) ??
      (rule.mintX && rule.mintY
        ? quoteOfPool({ mintX: rule.mintX, mintY: rule.mintY })
        : undefined);
    return world === "USDC";
  });
}

/** The owner's notice of one such rule: what it is, why it does nothing and
 * how to protect the position again. A one-shot protective notice (in no
 * group the owner can silence); stable words, so the notifier's 24 h dedupe
 * keeps a restart from repeating it. */
export function inertDollarExitNotice(
  rule: PositionExitRule,
): NotificationEvent {
  return {
    type: "automation-paused",
    level: "warning",
    wallet: rule.wallet,
    pool: rule.pool,
    position: rule.position,
    title: "TP/SL antigo não protege esta posição em dólar",
    details: [
      `O TP/SL (${triggerText(rule.config)}) foi armado em SOL, antes do mundo em dólar. Esta posição é lida em US$: ele não dispara, e a saída dele seria recusada.`,
      "Para voltar a proteger: com a venda em USDC ligada nas configurações, salve o TP/SL de novo (ele passa a valer em US$). Até lá, para sair, feche a posição manualmente.",
    ],
    subject: `${rule.position}:dollar-legacy-exit`,
  };
}

/** Once per engine start: tells the owner of every TP/SL that protects
 * nothing (`inertDollarExits`), one notice per rule. Reads the local store
 * only (the operations only when a rule could sit on a dollar pool). Returns
 * the rules told about. */
export async function tellInertDollarExits(d: {
  exits: () => Promise<PositionExitRule[]>;
  operations: () => Promise<Operation[]>;
  notify: (event: NotificationEvent) => void;
  log: (message: string) => void;
}): Promise<PositionExitRule[]> {
  const candidates = (await d.exits()).filter(
    (rule) =>
      isExitActive(rule) &&
      legacyDollarExit(rule) &&
      (!rule.mintY || rule.mintY === USDC_MINT),
  );
  if (!candidates.length) return [];
  const inert = inertDollarExits(candidates, await d.operations());
  for (const rule of inert) d.notify(inertDollarExitNotice(rule));
  if (inert.length)
    d.log(
      `[engine] ${inert.length} TP/SL antigo(s) em posição em dólar não protege(m): ${inert.map((rule) => rule.position).join(", ")}.`,
    );
  return inert;
}
