import { z } from "zod";
import { compactUsd, formatNumber } from "./display-format";
import { redactSecrets } from "./http-errors";
import { operationTerminal } from "./operation-state";
import {
  reshapeEpisodeProgress,
  reshapeEpisodeTransitWords,
} from "./reshape-episode-view";
import { episodeHasTransit } from "./block-episode";
import { SOL, USDC } from "./tokens";
import { fmtQuoteAmount } from "./quote";
import { claimSaleRows, isClaimSale } from "./claim-sale";
import {
  KEPT_BY_OWNER,
  keptLine as ownerKeptLine,
  keptName,
  recordedKept,
} from "./kept-tokens";
import { leftUnsold } from "./sale-dust";
import { poolTvl, poolVolume } from "./pool-volume";
import {
  priceMovedFailure,
  priceMovedHead,
  priceMovedOpeningText,
  stepSent,
} from "./opening-reanchor";
import type { Operation, Pool, Position } from "./types";
import {
  accountLink,
  escapeHtml,
  formatSignedSol,
  formatSolAmount,
  gmgnLink,
  quote,
  shortAddress,
  txLink,
} from "./telegram-format-basics";

/** Review card. `lines` are plain text (escaped here), one fact each. The
 * planner's long summary is not shown: it repeats the card in lamports. */
export type Review = {
  title: string;
  emoji?: string;
  /** Omitted for multi-position reviews. */
  pair?: string;
  /** HTML lines (escaped where built) right under the pair: what the pair
   * is by address (linkOpeningIdentity). */
  identity?: string[];
  lines: string[];
};
export const REVIEW_TTL_SECONDS = 90;
/** `footer` (HTML) replaces the "Confirme em" line: a review sent without
 * waiting for a tap (⚡ Modo rápido). */
export function reviewMessage(review: Review, footer?: string) {
  return [
    `<b>${review.emoji ?? "📝"} ${escapeHtml(review.title)}</b>`,
    quote([
      ...(review.pair ? [`🪙 ${escapeHtml(review.pair)}`] : []),
      ...(review.identity ?? []),
      ...review.lines.map(escapeHtml),
    ]),
    footer ?? `⏱ <i>Confirme em ${REVIEW_TTL_SECONDS} s.</i>`,
  ].join("\n");
}
/** The review of an opening that came from a link ("Abrir no Telegram"),
 * not from the token screen the owner reached by pasting the CA: anyone can
 * build such a link, and a ticker is whatever the token's creator chose. So
 * the token's mint and the pool, short in <code>, the pool's TVL and 24 h
 * volume when known, and links to check them (HTML, everything escaped). */
export function linkOpeningIdentity(
  pool: Pick<
    Pool,
    | "address"
    | "x"
    | "tvl"
    | "unindexed"
    | "volume24h"
    | "volume1h"
    | "volumeByWindow"
  >,
) {
  const tvl = poolTvl(pool);
  const volume = poolVolume(pool, "24h");
  return [
    "🔗 Aberto por um link: confira o token e a pool antes de executar.",
    `🧬 Token <code>${escapeHtml(shortAddress(pool.x.mint))}</code> · pool <code>${escapeHtml(shortAddress(pool.address))}</code>`,
    ...(tvl !== undefined || volume !== undefined
      ? [`🏦 TVL ${compactUsd(tvl)} · 📊 24h ${compactUsd(volume)}`]
      : []),
    `🔎 ${gmgnLink(pool.x.mint)} · ${accountLink(pool.x.mint, "Token no Solscan")} · ${accountLink(pool.address, "Pool no Solscan")}`,
  ];
}

/** "1,234.5" from 1, four significant digits below ("0.01234"). */
const tokenUnits = (value: number) =>
  !Number.isFinite(value)
    ? "—"
    : Math.abs(value) >= 1
      ? formatNumber(value, { maximumFractionDigits: 2 })
      : formatNumber(value, { maximumSignificantDigits: 4 });
const solShort = (value: number) =>
  formatSolAmount(value, Math.abs(value) >= 1 ? 2 : 4);
export function claimReviewLines(
  op: Pick<Operation, "input" | "exitPreview"> &
    Partial<Pick<Operation, "quote">>,
  pool: {
    x: { mint: string; symbol: string };
    y: { mint: string; symbol: string };
  },
  position?: Pick<Position, "feeX" | "feeY" | "rewards">,
  symbols: Record<string, string> = {},
  /** What happens to the tokens of a plain claim (they stay, unless the
   * automatic sweep is on: telegram-menu.ts, tokensStayLine). */
  stay = "🪙 Os tokens ficam na carteira",
) {
  const symbolOf = (mint: string, fallback?: string) =>
    mint === SOL
      ? "SOL"
      : mint === pool.x.mint
        ? pool.x.symbol
        : mint === pool.y.mint
          ? pool.y.symbol
          : (symbols[mint] ?? fallback ?? shortAddress(mint));
  const sale = isClaimSale(op);
  const rows = sale ? claimSaleRows(op) : [];
  // A dollar-world claim sale quotes into USDC: the figures are US$.
  const dollar =
    (op as { quote?: string }).quote === "USDC" ||
    op.input.quote === "USDC" ||
    op.exitPreview?.quote === "USDC";
  const amount = (value: number) =>
    dollar ? fmtQuoteAmount("USDC", value) : solShort(value);
  const collected = sale
    ? rows.map((row) => ({ mint: row.mint, amount: row.amount }))
    : [
        { mint: pool.x.mint, amount: position?.feeX ?? "0" },
        { mint: pool.y.mint, amount: position?.feeY ?? "0" },
        ...(position?.rewards ?? []),
      ].filter((row) => Number(row.amount) > 0);
  const fee = (mint: string) => mint === pool.x.mint || mint === pool.y.mint;
  const list = (items: typeof collected) =>
    items
      .map((row) => `${tokenUnits(Number(row.amount))} ${symbolOf(row.mint)}`)
      .join(" + ");
  const fees = collected
    .filter((row) => fee(row.mint))
    .sort(
      (a, b) => Number(b.mint === pool.x.mint) - Number(a.mint === pool.x.mint),
    );
  const rewards = collected.filter((row) => !fee(row.mint));
  const lines = [
    ...(fees.length ? [`🪙 Taxas: ${list(fees)}`] : []),
    ...(rewards.length ? [`🎁 Recompensas: ${list(rewards)}`] : []),
  ];
  if (!sale) return [...lines, stay];
  for (const row of rows) {
    const symbol = symbolOf(row.mint, row.symbol);
    if (row.kind === "sell")
      lines.push(
        `💱 Vende ${symbol} → ~${amount(Number(row.expectedSol))} (mín. ${amount(Number(row.minimumSol)).replace(dollar ? "US$ " : " SOL", "")})`,
      );
    else if (row.kind === "keep")
      lines.push(
        `${row.reason === KEPT_BY_OWNER ? "📌" : "🪙"} ${symbol} fica na carteira (${row.reason})`,
      );
  }
  const total = Number(op.exitPreview?.expectedOutputSol);
  if (Number.isFinite(total)) lines.push(`💰 ≈ ${amount(total)} no total`);
  return lines;
}

/** A user-facing pt-BR error, never a stack, token or URL path. */
export function errorText(error: unknown, secrets: string[] = []) {
  let text =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Não foi possível concluir a operação.";
  for (const secret of secrets)
    if (secret) text = text.split(secret).join("[omitido]");
  return redactSecrets(text).split("\n")[0].slice(0, 300);
}

// Like the panel's API errors: programming faults are not user-facing.
const UNEXPECTED = [
  TypeError,
  ReferenceError,
  RangeError,
  SyntaxError,
  EvalError,
  URIError,
];
/** errorText for the chat: validation issues as text, internals generic. */
export function userErrorText(error: unknown, secrets: string[] = []) {
  if (error instanceof z.ZodError)
    return errorText(error.issues.map((i) => i.message).join(" "), secrets);
  if (error instanceof TypeError && /fetch failed/i.test(error.message))
    return "Não foi possível contatar um provedor externo. Tente novamente.";
  if (
    error instanceof Error &&
    UNEXPECTED.some((type) => error.constructor === type)
  )
    return "Erro interno. Confira os registros do engine.";
  return errorText(error, secrets);
}

/** "partial" is also the in-progress status of a multi-step operation
 * (earlier steps confirmed, later ones pending). It is only final once the
 * operation stopped: cancelled, its recovery paused/stopped, or a step
 * failed/expired with no recovery running. */
export function partialStopped(op: Operation) {
  if (op.cancelledAt) return true;
  // A reshape in blocks: stopped once its blocks are no longer being sent.
  if (op.reshapeEpisode) return op.reshapeEpisode.state !== "running";
  if (op.recovery) return op.recovery.state !== "running";
  return op.steps.some((s) => s.status === "failed" || s.status === "expired");
}
/** Settled for the bot: the op reached a final status and, for a zap out, the
 * conversion finished or paused. */
export function operationSettled(op: Operation) {
  if (op.status === "partial") return partialStopped(op);
  if (!["completed", "failed", "cancelled"].includes(op.status)) return false;
  // A renewal persists "failed" while its recovery re-signs the batch.
  if (!operationTerminal(op)) return false;
  if (op.status === "completed" && op.input.zapOut)
    return (
      op.zapOut?.state === "completed" ||
      op.zapOut?.state === "paused" ||
      // Stopped before a conversion record existed (like the panel's
      // "Zap Out pausado"): nothing more will happen without the panel.
      !!op.cancelledAt ||
      (!!op.recovery && op.recovery.state !== "running")
    );
  return true;
}
export function lastSignature(op: Operation) {
  return (
    [...op.steps].reverse().find((s) => s.signature && s.status === "confirmed")
      ?.signature ??
    // Never a step that was not sent (signed with its batch, or refused in
    // simulation after the signature): there is no transaction behind it.
    [...op.steps].reverse().find(stepSent)?.signature
  );
}
export function progressText(op: Operation) {
  // A reshape in blocks: its blocks, each one an operation of its own.
  if (op.reshapeEpisode) {
    const { done, total } = reshapeEpisodeProgress(op.reshapeEpisode);
    return `⏳ Bloco ${Math.min(total, done + 1)}/${total} · redistribuindo…`;
  }
  if (
    op.input.zapOut &&
    op.status === "completed" &&
    op.zapOut?.state !== "completed"
  )
    return op.input.action === "claim"
      ? `💱 Vendendo para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"}…`
      : `💱 Convertendo para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"}…`;
  const total = op.steps.length;
  const index = op.steps.findIndex((s) => s.status !== "confirmed");
  const step = op.steps[index < 0 ? total - 1 : index];
  const phase =
    step && ["submitted", "unknown", "confirmed"].includes(step.status)
      ? "confirmando…"
      : "enviando…";
  return total > 1
    ? `⏳ Etapa ${index < 0 ? total : index + 1}/${total} · ${phase}`
    : `⏳ ${phase[0].toUpperCase()}${phase.slice(1)}`;
}
/** Net SOL a confirmed operation brought to the wallet, from its verified
 * receipts (native delta plus wrapped SOL); undefined until every confirmed
 * step has one. `children` are a zap out's conversion swaps. */
export function receivedSol(op: Operation, children: Operation[] = []) {
  let total = 0;
  for (const current of [op, ...children]) {
    const confirmed = current.steps.filter(
      (s) => s.status === "confirmed" && s.signature,
    );
    if (!confirmed.length) return undefined;
    for (const step of confirmed) {
      const event = current.events?.find((e) => e.signature === step.signature);
      const native = Number(event?.solDelta);
      if (!event || !Number.isFinite(native)) return undefined;
      total += native;
      for (const token of event.tokens)
        if (token.mint === SOL && token.decimals === 9) {
          const wrapped = Number(token.delta) / 1e9;
          if (!Number.isFinite(wrapped)) return undefined;
          total += wrapped;
        }
    }
  }
  return total;
}
/** "+US$ 3,90" / "−US$ 0,50": a signed dollar amount. */
const usdSigned = (value: number) =>
  `${value > 0 ? "+" : ""}${fmtQuoteAmount("USDC", value)}`;
/** US$ (USDC) a dollar-world operation brought to the wallet, from its
 * verified receipts (the USDC token delta of the withdrawal and of each
 * conversion swap, `children`). SOL is never part of it: in the dollar world
 * SOL is only the network's cost, accounted apart. Undefined until every
 * confirmed step has a receipt. */
export function receivedUsdc(op: Operation, children: Operation[] = []) {
  let total = 0;
  for (const current of [op, ...children]) {
    const confirmed = current.steps.filter(
      (s) => s.status === "confirmed" && s.signature,
    );
    if (!confirmed.length) return undefined;
    for (const step of confirmed) {
      const event = current.events?.find((e) => e.signature === step.signature);
      if (!event) return undefined;
      for (const token of event.tokens)
        if (token.mint === USDC && token.decimals === 6) {
          const delta = Number(token.delta) / 1e6;
          if (!Number.isFinite(delta)) return undefined;
          total += delta;
        }
    }
  }
  return total;
}
/** What a result adds to the operation itself. */
export type ResultExtras = {
  /** Net SOL received (zap out receipts). */
  receivedSol?: number;
  /** A dollar-world sale: the US$ (USDC) received, the withdrawal's and the
   * sales' (SOL is only the network's cost there). */
  receivedUsdc?: number;
  pnl?: { text: string; estimate?: boolean };
  /** Tickers of reward mints ("Coletar + vender": what stays). */
  tickers?: Record<string, string>;
};
export function resultMessage(
  op: Operation,
  label: string,
  network: string,
  elapsedMs: number,
  timedOut = false,
  emoji = "📝",
  extras: ResultExtras = {},
) {
  const head = `<b>${emoji} ${escapeHtml(label)}</b>`;
  const signature = lastSignature(op);
  const solscan = signature ? [`🔗 ${txLink(signature, network)}`] : [];
  const seconds = formatNumber(
    (op.metrics?.workflowMs ?? op.metrics?.totalMs ?? elapsedMs) / 1000,
    { maximumFractionDigits: 1 },
  );
  const card = (lines: string[]) => [head, ...lines, ...solscan].join("\n");
  const pnl = extras.pnl
    ? `PnL ${extras.pnl.estimate ? "≈ " : ""}${escapeHtml(extras.pnl.text)}`
    : undefined;
  if (timedOut && !operationSettled(op))
    return card(["⏳ Ainda em andamento."]);
  // A reshape in blocks (reshape-episode.ts): its plan holds no transaction;
  // what counts is how far its blocks got.
  if (op.reshapeEpisode && !op.cancelledAt && op.status !== "cancelled") {
    const episode = op.reshapeEpisode;
    const { total } = reshapeEpisodeProgress(episode);
    if (episode.state === "done")
      return card([
        `✅ Uma rampa só · ${total} ${total === 1 ? "transação" : "transações"} em ${seconds} s`,
        ...(episodeHasTransit(episode)
          ? [
              `💼 Voltou para a carteira: ${escapeHtml(reshapeEpisodeTransitWords(op))}`,
            ]
          : []),
      ]);
    if (episode.state === "paused")
      return card([
        `⚠️ ${escapeHtml(episode.message ?? "Parada no meio dos blocos.")}`,
      ]);
  }
  // A sale that left its first step says on which one it sold. A token
  // left without a sale (dust) was never sold, on any step.
  const widest = Math.max(
    0,
    ...(op.zapOut?.tokens || [])
      .filter(
        (token) =>
          token.completed && !leftUnsold(token) && (token.step || 0) > 0,
      )
      .map((token) => token.slippageBps || 0),
  );
  const climbed = widest
    ? [`📉 Vendido com tolerância maior: degrau de ${widest / 100}%`]
    : [];
  // What the Zap Out left in the wallet as dust (sale-dust.ts): told, never
  // as sold.
  const dust = (op.zapOut?.tokens || [])
    .filter((token) => leftUnsold(token) && token.dust)
    .map((token) => escapeHtml(keptName(op, token.mint, extras.tickers)));
  const dustLine = dust.length
    ? [
        `🪙 Poeira deixada na carteira: ${dust.join(", ")} (vender custaria mais que o valor)`,
      ]
    : [];
  // Every token to sell was left without a sale: nothing was converted.
  const noneSold =
    !!op.zapOut?.tokens.length && op.zapOut.tokens.every(leftUnsold);
  if (op.status === "completed") {
    const claim = op.input.action === "claim";
    // What a "Coletar + vender" left unsold (dust, no route).
    const kept = isClaimSale(op)
      ? claimSaleRows(op)
          .filter((row) => row.kind === "keep")
          .map((row) => escapeHtml(extras.tickers?.[row.mint] ?? row.symbol))
      : [];
    const keptLine = kept.length
      ? [`🪙 Fica na carteira: ${kept.join(", ")}`]
      : [];
    if (
      claim &&
      op.input.zapOut &&
      op.zapOut?.state === "completed" &&
      (extras.receivedSol !== undefined || extras.receivedUsdc !== undefined)
    )
      return card([
        `✅ ${op.zapOut.tokens.length && !noneSold ? "Coletado e vendido" : "Coletado"} · ${
          extras.receivedUsdc !== undefined
            ? usdSigned(extras.receivedUsdc)
            : formatSignedSol(extras.receivedSol!)
        }`,
        ...keptLine,
        ...dustLine,
      ]);
    // What a Zap Out left in the wallet by the owner's mark: told apart
    // from the SOL received, with its estimated value (never as sold).
    const owned = claim
      ? []
      : recordedKept(op, extras.tickers).map(ownerKeptLine);
    if (
      op.input.zapOut &&
      op.zapOut?.state === "completed" &&
      (extras.receivedSol !== undefined || extras.receivedUsdc !== undefined)
    )
      return card([
        `✅ ${seconds} s · Recebido ${
          extras.receivedUsdc !== undefined
            ? fmtQuoteAmount("USDC", extras.receivedUsdc)
            : formatSolAmount(extras.receivedSol!)
        }${pnl ? ` · ${pnl}` : ""}`,
        ...owned.map(escapeHtml),
        ...(owned.length && pnl
          ? ["PnL estimado: conta o token mantido pelo preço da saída"]
          : []),
        ...dustLine,
        ...climbed,
      ]);
    const lines = [`✅ ${claim ? "Coletado" : "Confirmado"} em ${seconds} s`];
    const conversion = claim ? "Venda" : "Conversão";
    if (op.input.zapOut && op.zapOut) {
      if (op.zapOut.state === "completed")
        lines.push(
          noneSold
            ? `💱 Nada ${claim ? "vendido" : "convertido"} para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"}.`
            : claim
              ? `💱 Venda para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"} concluída.`
              : owned.length && !op.zapOut.tokens.length
                ? "💱 Nada a converter: o token marcado ficou na carteira."
                : `💱 Conversão para ${(op.quote ?? op.input.quote) === "USDC" ? "USDC" : "SOL"} concluída.`,
          ...keptLine,
          ...owned.map(escapeHtml),
          ...dustLine,
          ...climbed,
        );
      else
        lines.push(
          `⚠️ ${conversion} ${op.zapOut.state === "paused" ? "pausada" : "em andamento"}: ${escapeHtml(errorText(op.zapOut.message))}`,
        );
    } else if (op.input.zapOut)
      lines.push(
        `⚠️ ${conversion} pausada: ${escapeHtml(errorText(op.recovery?.message || "confira o painel."))}`,
      );
    if (pnl && op.input.action === "close") lines.push(`📈 ${pnl}`);
    return card(lines);
  }
  if (op.status === "partial") {
    const confirmed = op.steps.filter((s) => s.status === "confirmed").length;
    // The price leaving the tolerance is said in words, not as the
    // program's raw error.
    const reason = priceMovedFailure(op)
      ? `${priceMovedHead(op)} As outras etapas não foram concluídas. Confira a posição.`
      : op.steps.find((s) => s.error)?.error || op.recovery?.message || "";
    return card([
      `⚠️ Parcial: ${confirmed}/${op.steps.length} etapas confirmadas.`,
      ...(reason ? [quote([escapeHtml(errorText(reason))])] : []),
    ]);
  }
  if (op.status === "cancelled") return card(["✖ Cancelada."]);
  const moved = priceMovedOpeningText(op);
  if (moved) return card([`❌ ${escapeHtml(moved)}`]);
  const reason =
    op.steps.find((s) => s.error)?.error ||
    op.recovery?.message ||
    "Falha sem detalhe. Confira o painel.";
  return card([`❌ Falhou: ${escapeHtml(errorText(reason))}`]);
}
