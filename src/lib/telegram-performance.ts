import { formatNumber, signOf } from "./display-format";
import {
  performanceBreakdown,
  type BreakdownBucket,
  type BreakdownGroup,
} from "./performance-breakdown";
import { performanceStats } from "./portfolio-performance";
import { formatLocalTime, formatSignedSol } from "./telegram-format-basics";
import type { WalletClosedPosition } from "./types";

const usd = (value: number) => {
  const abs = Math.abs(value);
  const text = formatNumber(abs, {
    maximumFractionDigits: abs >= 100 ? 0 : 2,
  });
  return `${signOf(value, text)}$${text}`;
};
const percent = (value?: number) =>
  value === undefined
    ? "—"
    : `${formatNumber(value, { maximumFractionDigits: 1 })}%`;

const ICONS: Partial<Record<BreakdownGroup["key"], [string, string]>> = {
  held: ["⏱", "Tempo aberta"],
  hour: ["🕐", "Hora do fechamento"],
  weekday: ["📅", "Dia da semana"],
  baseFee: ["💸", "Taxa base"],
  binStep: ["📐", "Bin step"],
  shape: ["🧩", "Formato"],
};

/** "3–7d +$424 (6) · 6–24h −$94 (10)": the best and the worst bucket that
 * have closes; one bucket only when a single one has them. */
function extremes(group: BreakdownGroup) {
  const used = group.buckets.filter((b) => b.closes > 0);
  if (!used.length) return undefined;
  const label = (b: BreakdownBucket) =>
    `${group.key === "hour" ? `${b.label}h` : b.label} ${usd(b.pnl)} (${b.closes})`;
  const best = used.reduce((a, b) => (b.pnl > a.pnl ? b : a));
  const worst = used.reduce((a, b) => (b.pnl < a.pnl ? b : a));
  return best === worst ? label(best) : `${label(best)} · ${label(worst)}`;
}

export function performanceMessage(
  positions: WalletClosedPosition[],
  options: {
    partial?: boolean;
    now?: number;
    /** When the history was read: it is kept for 10 min. */
    readAt?: number;
    /** position address -> its shape, when the bot knows its operations. */
    openings?: Parameters<typeof performanceBreakdown>[4];
  } = {},
): string {
  const stats = performanceStats(positions, "usd");
  if (!stats.closes)
    return "<b>📊 Resultado · 90 dias</b>\nNenhuma posição fechada com resultado nos últimos 90 dias.";
  // The same closes in SOL, only when every one of them has its SOL result.
  const inSol = performanceStats(positions, "sol");
  const data = performanceBreakdown(
    positions,
    "usd",
    "SOL",
    options.now ?? Date.now(),
    options.openings,
  );
  const lines = [
    `<b>📊 Resultado · 90 dias</b>${options.partial ? " (parcial)" : ""}`,
    `PnL das fechadas <b>${usd(stats.net)}</b>${inSol.closes === stats.closes ? ` · <b>${formatSignedSol(inSol.net)}</b>` : ""} · ${stats.closes} fechamentos`,
    `Acerto ${percent(stats.winRate)} (${stats.wins}W · ${stats.losses}L) · fator de lucro ${
      stats.profitFactor === undefined
        ? "—"
        : stats.profitFactor > 99
          ? ">99"
          : formatNumber(stats.profitFactor, { maximumFractionDigits: 2 })
    }`,
    `Pior queda ${usd(data.drawdown)}${
      data.topTenShare !== undefined
        ? ` · 10 melhores = ${percent(data.topTenShare)} do lucro`
        : ""
    }`,
    "",
    ...data.periods.map((p) =>
      p.closes
        ? `${p.days} d: ${usd(p.pnl)} · ${p.closes} fech. · acerto ${percent(p.winRate)}`
        : `${p.days} d: sem fechamentos`,
    ),
  ];
  const result = data.groups.find((g) => g.key === "result");
  const big = result?.buckets[0];
  if (big?.closes)
    lines.push(
      "",
      `⚠️ ${big.closes} ${big.closes === 1 ? "posição perdeu" : "posições perderam"} mais de $50: ${usd(big.pnl)} no total`,
    );
  const where = data.groups
    .map((group) => {
      const icon = ICONS[group.key];
      const text = icon && group.covered !== 0 ? extremes(group) : undefined;
      return text ? `${icon![0]} ${icon![1]}: ${text}` : undefined;
    })
    .filter((line): line is string => !!line);
  if (where.length)
    lines.push("", "<b>Melhor · pior de cada quebra</b>", ...where);
  lines.push(
    "",
    "<i>Em USD, horas de Brasília. O detalhe completo está na aba Desempenho do painel." +
      (options.readAt !== undefined
        ? ` Lido ${formatLocalTime(options.readAt)}.`
        : "") +
      "</i>",
  );
  return lines.join("\n");
}
