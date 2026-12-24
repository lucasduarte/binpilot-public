import { countOf } from "./plural";
import { formatNumber } from "./display-format";
import {
  escapeHtml,
  formatSolAmount,
  quote,
  shortAddress,
} from "./telegram-format";
import type { BurnCandidate } from "./dust-burn";
import type {
  TelegramSweepBurnRow,
  TelegramSweepJob,
  TelegramSweepRow,
} from "./telegram-store";
import {
  atomicToDecimal,
  SWEEP_DUST_LAMPORTS,
  SWEEP_KEPT_TEXT,
  SWEEP_MAX_DRIFT_BPS,
  type SweepEntry,
  type SweepStatus,
} from "./wallet-sweep";

/** "🧹 Vender tudo para SOL": pure texts of the review and of the result
 * (the bot's house style, see telegram-format.ts). */

export const SWEEP_TITLE = "Vender tudo para SOL";
export const SWEEP_EMOJI = "🧹";
/** Rows that are not sold shown one by one; the rest is summed up (a wallet
 * full of dust must still fit one message). */
export const SWEEP_REVIEW_OTHER_ROWS = 12;

const ICON: Record<SweepStatus, string> = {
  sell: "✅",
  impact: "⚠️",
  "no-route": "🚫",
  "in-use": "🔒",
  protected: "🛡",
  kept: "📌",
  "not-quoted": "⏭",
  dust: "▫️",
};
/** Short names for the summary of what was left out. */
export const SWEEP_IGNORED_LABEL: Record<
  Exclude<SweepStatus, "sell">,
  string
> = {
  dust: "poeira",
  protected: "protegido",
  kept: "marcado para não vender",
  "no-route": "sem rota",
  impact: "impacto acima do limite",
  "in-use": "em uso",
  "not-quoted": "fora desta varredura",
};
const lamportsSol = (lamports: string | undefined) =>
  lamports !== undefined && /^\d+$/.test(lamports)
    ? Number(lamports) / 1e9
    : undefined;
export const sweepTokenLabel = (
  mint: string,
  symbols: Readonly<Record<string, string | undefined>>,
) => (symbols[mint] || shortAddress(mint)).slice(0, 16);
/** "1,234,567.89": a readable token quantity (display only). */
export function sweepAmountText(amountAtomic: string, decimals: number) {
  const value = Number(atomicToDecimal(amountAtomic, decimals));
  if (!Number.isFinite(value)) return "—";
  return formatNumber(
    value,
    value >= 1 ? { maximumFractionDigits: 2 } : { maximumSignificantDigits: 3 },
  );
}
const percentText = (value: number) =>
  `${formatNumber(Math.abs(value), { maximumFractionDigits: 2 })}%`;
const valueText = (entry: SweepEntry) => {
  const sol = lamportsSol(entry.valueLamports);
  if (sol === undefined) return undefined;
  return BigInt(entry.valueLamports!) < SWEEP_DUST_LAMPORTS
    ? "<0.001 SOL"
    : `~${formatSolAmount(sol)}`;
};
/** What will be done with one token, in the review's words. */
function fate(entry: SweepEntry) {
  switch (entry.status) {
    case "sell":
      return `vender${Number.isFinite(entry.priceImpactPercent) ? ` (impacto ${percentText(entry.priceImpactPercent!)})` : ""}`;
    case "protected":
      return "mantido (protegido)";
    case "kept":
      return SWEEP_KEPT_TEXT;
    case "dust":
      return "poeira, ignorado";
    case "no-route":
      return `sem rota${entry.reason === "conta congelada" ? " (conta congelada)" : ""}, não vendido`;
    case "impact":
      return `não vendido: impacto ${Number.isFinite(entry.priceImpactPercent) ? `${percentText(entry.priceImpactPercent!)} ` : ""}acima do limite`;
    case "in-use":
      return `em uso${entry.reason ? ` (${entry.reason})` : ""}, não vendido`;
    case "not-quoted":
      return `fora desta varredura${entry.reason ? ` (${entry.reason})` : ""}`;
  }
}
/** One plain line per token (the review card escapes them). */
export function sweepReviewLines(input: {
  entries: SweepEntry[];
  symbols: Readonly<Record<string, string | undefined>>;
  totalLamports: bigint;
  slippageBps: number;
  maxPriceImpactBps: number;
  priorityFeeLamports: number;
  /** Mint → the stopped operation that may have left it in the wallet
   * ("Zap Out pausado", "reposição pausada"…). */
  leftovers?: ReadonlyMap<string, string>;
  /** Balances outside the wallet's associated accounts (not swept). */
  otherAccounts?: number;
}) {
  const line = (entry: SweepEntry) =>
    [
      `${ICON[entry.status]} ${sweepTokenLabel(entry.mint, input.symbols)}`,
      sweepAmountText(entry.amountAtomic, entry.decimals),
      valueText(entry),
      `${fate(entry)}${entry.status === "sell" && input.leftovers?.has(entry.mint) ? ` · sobra de ${input.leftovers.get(entry.mint)}` : ""}`,
    ]
      .filter(Boolean)
      .join(" · ");
  const sell = input.entries.filter((entry) => entry.status === "sell");
  const others = input.entries.filter((entry) => entry.status !== "sell");
  const shown = others.slice(0, SWEEP_REVIEW_OTHER_ROWS);
  const hidden = others.slice(SWEEP_REVIEW_OTHER_ROWS);
  const hiddenCounts = new Map<string, number>();
  for (const entry of hidden) {
    const label =
      SWEEP_IGNORED_LABEL[entry.status as keyof typeof SWEEP_IGNORED_LABEL];
    hiddenCounts.set(label, (hiddenCounts.get(label) ?? 0) + 1);
  }
  return [
    ...sell.map(line),
    ...shown.map(line),
    ...(hidden.length
      ? [
          `… e mais ${countOf(hidden.length, "não vendido", "não vendidos")}: ${[...hiddenCounts].map(([label, count]) => `${label} ${count}`).join(" · ")}`,
        ]
      : []),
    `💰 Total estimado ~${formatSolAmount(Number(input.totalLamports) / 1e9)} · ${sell.length} ${sell.length === 1 ? "token" : "tokens"} a vender`,
    `🎚 Tolerância de preço ${percentText(input.slippageBps / 100)} · impacto máx. ${percentText(input.maxPriceImpactBps / 100)}`,
    `📉 Não vende se a cotação cair mais de ${SWEEP_MAX_DRIFT_BPS / 100}% desde esta revisão`,
    `⛽ Taxa de prioridade ${formatSolAmount(input.priorityFeeLamports / 1e9, 6)} por transação`,
    "▶ Um swap por token, em sequência",
    ...(input.otherAccounts
      ? [
          `ℹ️ ${countOf(input.otherAccounts, "saldo em conta auxiliar fica", "saldos em contas auxiliares ficam")} fora da varredura`,
        ]
      : []),
  ];
}
export const SWEEP_FORCE_TITLE = "Vender mesmo assim";
/** The review of one token the automatic sweep's value lock held: what the
 * price source says it is worth beside what this sale brings, and that no
 * price-impact limit applies (plain lines; the review card escapes them). */
export function sweepForceLines(input: {
  label: string;
  mint: string;
  amountAtomic: string;
  decimals: number;
  expectedLamports: string;
  minimumLamports: string;
  /** The price source's estimate; absent: unknown. */
  estimateLamports?: string;
  priceImpactPercent: number;
  slippageBps: number;
  priorityFeeLamports: number;
}) {
  const expected = Number(input.expectedLamports) / 1e9;
  const estimate = lamportsSol(input.estimateLamports);
  return [
    `🪙 ${input.label} · ${sweepAmountText(input.amountAtomic, input.decimals)} (todo o saldo da carteira)`,
    `🔗 ${input.mint}`,
    estimate !== undefined
      ? `💰 Valor estimado ~${formatSolAmount(estimate)} · esta venda recebe ~${formatSolAmount(expected)}${estimate > 0 ? ` (${percentText((expected / estimate) * 100)} do estimado)` : ""}`
      : `💰 Esta venda recebe ~${formatSolAmount(expected)} (sem valor estimado para comparar)`,
    `📉 Mínimo da cotação ${formatSolAmount(Number(input.minimumLamports) / 1e9)}${Number.isFinite(input.priceImpactPercent) ? ` · impacto ${percentText(input.priceImpactPercent)}` : " · impacto não informado"}`,
    "⚠️ Sem limite de impacto de preço: você aceita o preço desta rota",
    `🎚 Tolerância de preço ${percentText(input.slippageBps / 100)} · não vende se a cotação cair mais de ${SWEEP_MAX_DRIFT_BPS / 100}% desde esta revisão`,
    `⛽ Taxa de prioridade ${formatSolAmount(input.priorityFeeLamports / 1e9, 6)}`,
  ];
}
/** What the review left out, by reason, for the result message. */
export function sweepIgnored(entries: SweepEntry[]) {
  const ignored: Record<string, number> = {};
  for (const entry of entries) {
    if (entry.status === "sell") continue;
    const label = SWEEP_IGNORED_LABEL[entry.status];
    ignored[label] = (ignored[label] ?? 0) + 1;
  }
  return ignored;
}
const ROW_ICON: Record<TelegramSweepRow["state"], string> = {
  waiting: "▫️",
  running: "⏳",
  done: "✅",
  failed: "❌",
  skipped: "⏭",
};

// ---- burn dust and recover the rent (dust-burn.ts) --------------------------
export const BURN_EMOJI = "🔥";
export const BURN_TITLE = "Queimar poeira e recuperar o rent";
export const BURN_CONFIRM_TITLE = "Confirmar queima";
/** A dust token of the review and whether the owner marked it (never
 * marked by default). */
export type SweepBurnChoice = BurnCandidate & {
  label: string;
  marked: boolean;
};
const dustValueText = (lamports: string) => {
  const sol = lamportsSol(lamports);
  return sol === undefined ? "valor não lido" : `~${formatSolAmount(sol, 6)}`;
};
export const rentText = (lamports: number | undefined) =>
  lamports === undefined
    ? "rent não lido"
    : `rent +${formatSolAmount(lamports / 1e9, 5)}`;
const rentTotal = (rows: readonly { rentLamports?: number }[]) =>
  rows.reduce((sum, row) => sum + (row.rentLamports ?? 0), 0);
/** The symbol with the short mint: two tokens may carry the same symbol,
 * and what is burned is a mint. */
export const burnTokenText = (choice: { label: string; mint: string }) =>
  choice.label === shortAddress(choice.mint)
    ? choice.label
    : `${choice.label} (${shortAddress(choice.mint)})`;
const choiceLine = (choice: SweepBurnChoice, burning = false) =>
  [
    `${choice.marked ? BURN_EMOJI : "☐"} ${burnTokenText(choice)}`,
    `${burning ? "queima " : ""}${sweepAmountText(choice.amountAtomic, choice.decimals)}`,
    `${dustValueText(choice.valueLamports)} (${choice.valueSource === "quote" ? "pela cotação" : "pelo preço"})`,
    rentText(choice.rentLamports),
  ].join(" · ");
export const burnMarked = (choices: readonly SweepBurnChoice[]) =>
  choices.filter((choice) => choice.marked);
/** The button of the sweep's review that opens the dust list. */
export const burnOpenLabel = (choices: readonly SweepBurnChoice[]) =>
  `${BURN_EMOJI} Queimar poeira (${burnMarked(choices).length}/${choices.length} marcados)`;
/** One toggle per dust token (two per row in the keyboard). */
export const burnToggleLabel = (choice: SweepBurnChoice) =>
  `${choice.marked ? BURN_EMOJI : "☐"} ${choice.label}`;
/** What the sweep's review says once something is marked. */
export const burnReviewLine = (choices: readonly SweepBurnChoice[]) => {
  const marked = burnMarked(choices);
  return marked.length
    ? `${BURN_EMOJI} A queimar (irreversível, com confirmação à parte): ${marked.map((choice) => choice.label).join(", ")}`
    : undefined;
};
/** Dust the review does not offer to burn because nothing says what it is
 * worth now: said in one line, or it would only be missing from the list. */
export const burnUnpricedLine = (count: number) =>
  count > 0
    ? `${BURN_EMOJI} ${count} ${count === 1 ? "token de poeira ficou" : "tokens de poeira ficaram"} fora da queima: sem preço recente nem cotação.`
    : undefined;
export const BURN_WARNING =
  "⚠️ Queimar é irreversível: o token é destruído e a conta fechada. Nada é queimado sem você marcar e confirmar.";
/** The dust list: every token with what would be burned (quantity and
 * estimated value) and the rent its account returns. */
export function burnSelectText(
  choices: readonly SweepBurnChoice[],
  later: number,
) {
  const marked = burnMarked(choices);
  return [
    `<b>${BURN_EMOJI} ${BURN_TITLE}</b>`,
    quote(
      [
        ...choices.map((choice) => choiceLine(choice)),
        ...(later
          ? [`… e mais ${later} de poeira ficam para outra revisão`]
          : []),
      ].map(escapeHtml),
    ),
    BURN_WARNING,
    marked.length
      ? `${BURN_EMOJI} Marcados: ${marked.length} · rent a recuperar ~${formatSolAmount(rentTotal(marked) / 1e9, 5)}`
      : "Toque em um token para marcar. Nenhum está marcado.",
  ].join("\n");
}
/** The final confirmation: the list of what will be burned, again. */
export function burnConfirmText(input: {
  choices: readonly SweepBurnChoice[];
  /** Tokens the same sweep sells first, and their estimated total. */
  selling: number;
  sellingLamports: bigint;
  ttlSeconds: number;
}) {
  const marked = burnMarked(input.choices);
  return [
    `<b>${BURN_EMOJI} ${BURN_CONFIRM_TITLE}</b>`,
    quote(
      [
        ...marked.map((choice) => choiceLine(choice, true)),
        `💰 Rent a recuperar ~${formatSolAmount(rentTotal(marked) / 1e9, 5)} · ${marked.length} ${marked.length === 1 ? "conta fechada" : "contas fechadas"}`,
        ...(input.selling
          ? [
              `${SWEEP_EMOJI} Antes, vende ${input.selling} ${input.selling === 1 ? "token" : "tokens"} (~${formatSolAmount(Number(input.sellingLamports) / 1e9)}), como na revisão`,
            ]
          : []),
      ].map(escapeHtml),
    ),
    "⚠️ Irreversível: os tokens acima são destruídos e as contas fechadas. Queima o saldo que estiver na conta na hora; o valor é conferido de novo e nada é queimado se o token deixou de ser poeira, está em uso, protegido ou marcado para não vender.",
    `⏱ <i>Confirme em ${input.ttlSeconds} s.</i>`,
  ].join("\n");
}
const BURN_ROW_ICON: Record<TelegramSweepBurnRow["state"], string> = {
  ...ROW_ICON,
  done: BURN_EMOJI,
};
export const sweepBurned = (job: Pick<TelegramSweepJob, "burn">) => {
  const rows = job.burn?.rows ?? [];
  const done = rows.filter((row) => row.state === "done");
  return {
    rows: rows.length,
    done: done.length,
    rentLamports: done.reduce(
      (sum, row) => sum + (row.rentRecoveredLamports ?? 0),
      0,
    ),
  };
};
export const sweepReceived = (job: Pick<TelegramSweepJob, "rows">) => {
  const rows = job.rows.filter(
    (row) => row.state === "done" && row.receivedSol !== undefined,
  );
  return {
    sol: rows.reduce((sum, row) => sum + row.receivedSol!, 0),
    // A sale whose receipt is not read yet is not in the total.
    partial: job.rows.some(
      (row) => row.state === "done" && row.receivedSol === undefined,
    ),
  };
};
/** Progress while it runs; once `final`, the result: what was sold (SOL
 * received), what failed and why, what was left out, and the total. */
export function sweepProgressText(
  job: Pick<TelegramSweepJob, "rows" | "ignored" | "label" | "burn">,
  options: { final?: boolean; notes?: string[] } = {},
) {
  const burnRows = job.burn?.rows ?? [];
  const burned = sweepBurned(job);
  const ended = (row: { state: string }) =>
    ["done", "failed", "skipped"].includes(row.state);
  const finished =
    job.rows.filter(ended).length + burnRows.filter(ended).length;
  const total = job.rows.length + burnRows.length;
  const sold = job.rows.filter((row) => row.state === "done").length;
  const received = sweepReceived(job);
  const ignored = Object.entries(job.ignored).filter(([, count]) => count > 0);
  return [
    `<b>${SWEEP_EMOJI} ${escapeHtml(job.label)}</b> · ${finished}/${total}`,
    ...(job.rows.length
      ? [
          quote(
            job.rows.map(
              (row) =>
                `${ROW_ICON[row.state]} ${escapeHtml(row.label)}${row.detail ? ` · ${escapeHtml(row.detail)}` : ""}`,
            ),
          ),
        ]
      : []),
    ...(burnRows.length
      ? [
          quote(
            burnRows.map(
              (row) =>
                `${BURN_ROW_ICON[row.state]} ${escapeHtml(row.label)} · ${escapeHtml(row.detail ?? "a queimar")}`,
            ),
          ),
        ]
      : []),
    ...(options.final
      ? [
          quote([
            job.rows.length
              ? `💰 Recebido ${received.partial ? "≥ " : ""}<code>${formatSolAmount(received.sol)}</code> · ${sold}/${job.rows.length} ${job.rows.length === 1 ? "token vendido" : "tokens vendidos"}`
              : "",
            burnRows.length
              ? `${BURN_EMOJI} Queimados ${burned.done}/${burned.rows} · rent recuperado <code>${formatSolAmount(burned.rentLamports / 1e9, 5)}</code>`
              : "",
            ignored.length
              ? `⏭ Ignorados: ${ignored.map(([label, count]) => `${escapeHtml(label)} ${count}`).join(" · ")}`
              : "",
          ]),
        ]
      : []),
    ...(options.notes ?? []).map(escapeHtml),
  ].join("\n");
}
