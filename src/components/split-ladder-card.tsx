"use client";
import { uiText } from "@/lib/i18n";
import { Ladder } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "@/lib/terminal-api";
import { binPrice } from "@/lib/math";
import { cardPrice, cardSol } from "@/lib/card-format";
import { ageKind, ageSpan, ageText, type ReadState } from "@/lib/data-age";
import { useNow } from "./use-now";
import { LADDERS_STALE_MS } from "./use-split-ladders";
import {
  ladderBin,
  ladderEdgePrice,
  ladderPriceSpan,
  splitLadderNextBin,
  splitLadderNextPart,
  splitLadderShapeText,
  splitLadderWaitingLamports,
  type SplitLadderPart,
  type SplitLadderRule,
} from "@/lib/split-ladder-model";
import type { Position } from "@/lib/types";

const STATE_TEXT: Record<SplitLadderPart["state"], string> = {
  waiting: "Esperando",
  opening: "Abrindo…",
  open: "Aberta",
  closing: "Fechando…",
  closed: "Fechada",
};

const sol = (lamports: bigint | string | number) =>
  (Number(BigInt(lamports)) / 1e9).toLocaleString("en-US", {
    maximumFractionDigits: 4,
  });

function statusText(rule: SplitLadderRule, since?: number, now = 0) {
  const ago =
    since !== undefined && now - since >= 60_000
      ? ` · há ${ageSpan(now - since)}`
      : "";
  if (rule.ending) return `Encerrando: as partes estão fechando${ago}`;
  if (rule.rebuilding) return `Remontando abaixo do preço${ago}`;
  if (rule.state === "paused") return "Pausada";
  return "Ativa";
}

export function SplitLadderCard({
  rule,
  positions,
  hidden,
  renderPart,
  onChanged,
  focus,
  since,
  read,
}: {
  rule: SplitLadderRule;
  /** The wallet's open positions (the ladder's open parts among them). */
  positions: Position[];
  hidden: boolean;
  renderPart: (position: Position) => ReactNode;
  /** The ladder changed (a part opened, paused, ending): read it again. */
  onChanged: () => void;
  /** A position to show ("Ver posição" of an alert): when it is one of the
   * parts, that part's tab opens, once per new value. */
  focus?: string;
  /** When what it is doing now was sent (ms). */
  since?: number;
  /** The read of the ladders: said only when old with nobody answering. */
  read?: ReadState;
}) {
  const now = useNow();
  const stuck = !!read && ageKind(read, now, LADDERS_STALE_MS) === "stuck";
  const [tab, setTab] = useState(0);
  const focused = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (focus === focused.current) return;
    const part = focus
      ? rule.parts.find((p) => p.position === focus)
      : undefined;
    if (focus && !part) return;
    focused.current = focus;
    if (part) setTab(part.index + 1);
  }, [focus, rule.parts]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const byAddress = new Map(positions.map((p) => [p.address, p]));
  const held = rule.parts
    .filter((p) => p.state === "open" && p.position)
    .map((p) => byAddress.get(p.position!))
    .filter((p): p is Position => !!p);
  // Just opened: the ladder knows it before the positions are read again.
  const unread = rule.parts.filter(
    (p) => p.state === "open" && !(p.position && byAddress.has(p.position)),
  );
  const stateText = (p: SplitLadderPart) =>
    unread.includes(p) ? "Aberta · lendo a posição…" : STATE_TEXT[p.state];
  const sample = held[0];
  const active = sample?.pool.activeId;
  const price = sample
    ? (bin: number) =>
        binPrice(
          bin,
          sample.pool.binStep,
          sample.pool.x.decimals,
          sample.pool.y.decimals,
        )
    : undefined;
  // The token's price in SOL (mirrored in a SOL-TOKEN pool: ladderBin).
  const priceText = (bin: number) =>
    price
      ? cardPrice(ladderEdgePrice(rule, bin, price))
      : `bin ${ladderBin(rule, bin)}`;
  const spanText = (part: { minBin: number; maxBin: number }) => {
    if (!price) return `bins ${part.minBin} a ${part.maxBin}`;
    const [low, high] = ladderPriceSpan(rule, part, price);
    return `${cardPrice(low)} – ${cardPrice(high)}`;
  };
  const name = sample?.pool.name ?? `${rule.pool.slice(0, 6)}…`;
  // The SOL shown is the part's whole slice; with the price already inside
  // it the engine deposits only the bins still below the price ("até").
  const nextPart = splitLadderNextPart(
    rule,
    active === undefined ? undefined : Number(active),
  );
  const next = nextPart && {
    ...nextPart,
    lamports: BigInt(nextPart.part.lamports),
  };
  const upTo = next?.cut ? "até " : "";
  const offer =
    rule.state === "active"
      ? splitLadderNextBin(
          rule,
          active === undefined ? undefined : Number(active),
        )
      : undefined;
  const waiting = splitLadderWaitingLamports(rule);
  const value = held.reduce((sum, p) => sum + (p.valueSol ?? 0), 0);
  const pnl =
    held.length && held.every((p) => p.pnl?.sol !== undefined)
      ? held.reduce((sum, p) => sum + p.pnl!.sol!, 0)
      : undefined;
  const mask = (text: string) => (hidden ? "•••" : text);

  async function run(
    key: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    setBusy(key);
    setMessage(null);
    try {
      const answer = await api<{ ok?: boolean; message?: string }>(
        "split-ladder",
        { ...body, ladderId: rule.id },
      );
      setMessage({ ok: answer.ok !== false, text: answer.message ?? "Feito." });
    } catch (error) {
      setMessage({
        ok: false,
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(null);
      setConfirmEnd(false);
      onChanged();
    }
  }

  const part = tab > 0 ? rule.parts[tab - 1] : undefined;
  const partPosition = part?.position
    ? byAddress.get(part.position)
    : undefined;
  return (
    <section
      className="position-card split-ladder-card"
      data-testid="split-ladder-card"
    >
      <header className="split-ladder-head">
        <div>
          <strong className="with-icon">
            <Ladder size={16} aria-hidden="true" />
            {uiText("Escada")} {name}
          </strong>
          <small className="muted">
            {uiText(splitLadderShapeText(rule.settings.shape))} ·{" "}
            {uiText(rule.parts.length)} {uiText("partes ·")}{" "}
            {uiText(rule.settings.widthPercent)}
            {uiText("% abaixo ·")}{" "}
            {uiText(mask(`${rule.settings.totalSol} SOL`))}
          </small>
        </div>
        <span className="split-ladder-status">
          {uiText(statusText(rule, since, now))}
        </span>
      </header>
      {stuck && (
        <p className="data-age is-stuck" role="status">
          {uiText(ageText({ read: read!, now, staleMs: LADDERS_STALE_MS }))}
        </p>
      )}
      <div
        className="segmented split-ladder-tabs"
        role="tablist"
        aria-label={uiText("Abas da escada")}
      >
        <button
          role="tab"
          aria-selected={tab === 0}
          className={tab === 0 ? "active" : ""}
          onClick={() => setTab(0)}
        >
          {uiText("Geral")}
        </button>
        {rule.parts.map((p) => (
          <button
            key={p.index}
            role="tab"
            aria-selected={tab === p.index + 1}
            className={tab === p.index + 1 ? "active" : ""}
            onClick={() => setTab(p.index + 1)}
          >
            {uiText("P")}
            {uiText(p.index + 1)}
            {p.state === "open" ? " ●" : ""}
          </button>
        ))}
      </div>
      {tab === 0 ? (
        <div className="split-ladder-general">
          <table className="split-ladder-parts">
            <thead>
              <tr>
                <th>{uiText("Parte")}</th>
                <th>{uiText("Faixa")}</th>
                <th className="numeric">{uiText("SOL")}</th>
                <th>{uiText("Estado")}</th>
              </tr>
            </thead>
            <tbody>
              {rule.parts.map((p) => (
                <tr key={p.index}>
                  <td>
                    {uiText("P")}
                    {uiText(p.index + 1)}
                  </td>
                  <td>{uiText(spanText(p))}</td>
                  <td className="numeric">{uiText(mask(sol(p.lamports)))}</td>
                  <td>{uiText(stateText(p))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <dl className="split-ladder-figures">
            {held.length > 0 && (
              <>
                <dt>
                  {uiText("Nas partes abertas")}
                  {unread.length > 0 &&
                    uiText(
                      ` (lendo ${unread.map((p) => `P${p.index + 1}`).join(", ")}…)`,
                    )}
                </dt>
                <dd>
                  {uiText(mask(cardSol(value)))}
                  {pnl !== undefined &&
                    uiText(` · PnL ${mask(cardSol(pnl, true))}`)}
                </dd>
              </>
            )}
            {waiting > 0n && (
              <>
                <dt>{uiText("Esperando na carteira")}</dt>
                <dd>{uiText(mask(`${sol(waiting)} SOL`))}</dd>
              </>
            )}
            {offer && (
              <>
                <dt>
                  {uiText("Aviso da P")}
                  {uiText(offer.part.index + 1)}
                </dt>
                <dd>
                  {uiText("quando o preço chegar a")}{" "}
                  {uiText(priceText(offer.atBin))}
                </dd>
              </>
            )}
            {!!rule.rebuilds && (
              <>
                <dt>{uiText("Remontada")}</dt>
                <dd>
                  {uiText(rule.rebuilds)}
                  {uiText("×")}
                </dd>
              </>
            )}
          </dl>
          <div className="split-ladder-actions">
            {next && !next.gone && (
              <button
                className="button small action-violet"
                disabled={!!busy}
                onClick={() =>
                  void run("open", {
                    action: "openPart",
                    part: next.part.index,
                    rebuilds: rule.rebuilds ?? 0,
                  })
                }
              >
                {busy === "open"
                  ? uiText("Abrindo…")
                  : uiText(
                      `Abrir P${next.part.index + 1} (${upTo}${mask(sol(next.lamports))} SOL)`,
                    )}
              </button>
            )}
            {!rule.ending && rule.state !== "ended" && (
              <>
                <button
                  className="button small"
                  disabled={!!busy}
                  onClick={() =>
                    void (rule.state === "paused"
                      ? run("resume", { action: "resume" })
                      : run("pause", { action: "pause" }))
                  }
                >
                  {/* The tapped action's own words: the rule may change
                      state before the answer comes. */}
                  {busy === "pause"
                    ? uiText("Pausando…")
                    : busy === "resume"
                      ? uiText("Retomando…")
                      : rule.state === "paused"
                        ? uiText("Retomar")
                        : uiText("Pausar")}
                </button>
                {confirmEnd ? (
                  <>
                    <button
                      className="button small danger"
                      disabled={!!busy}
                      onClick={() => void run("end", { action: "end" })}
                    >
                      {busy === "end"
                        ? uiText("Encerrando…")
                        : uiText("Sim, encerrar")}
                    </button>
                    <button
                      className="button small"
                      disabled={!!busy}
                      onClick={() => setConfirmEnd(false)}
                    >
                      {uiText("Voltar")}
                    </button>
                  </>
                ) : (
                  <button
                    className="button small danger"
                    disabled={!!busy}
                    onClick={() => setConfirmEnd(true)}
                  >
                    {uiText("Encerrar")}
                  </button>
                )}
              </>
            )}
          </div>
          {confirmEnd && (
            <p className="auto-grid-note">
              {uiText(
                "Encerrar fecha as partes abertas, uma por vez: SOL, tokens e taxas voltam para a carteira. Nada é vendido.",
              )}
            </p>
          )}
          {message && (
            <p className={message.ok ? "auto-grid-note" : "error-banner"}>
              {uiText(message.text)}
            </p>
          )}
        </div>
      ) : partPosition ? (
        uiText(renderPart(partPosition))
      ) : part ? (
        <div className="split-ladder-general">
          <p>
            {uiText("Parte")} {uiText(part.index + 1)} {uiText("de")}{" "}
            {uiText(rule.parts.length)} · {uiText(stateText(part))}
          </p>
          <p className="muted">
            {uiText("Faixa")} {uiText(spanText(part))} ·{" "}
            {uiText(part.maxBin - part.minBin + 1)} {uiText("bins ·")}{" "}
            {uiText(mask(`${sol(part.lamports)} SOL`))}
          </p>
          {next && next.part.index === part.index && !next.gone && (
            <button
              className="button small action-violet"
              disabled={!!busy}
              onClick={() =>
                void run("open", {
                  action: "openPart",
                  part: part.index,
                  rebuilds: rule.rebuilds ?? 0,
                })
              }
            >
              {busy === "open"
                ? uiText("Abrindo…")
                : uiText(
                    `Abrir P${part.index + 1} (${upTo}${mask(sol(next.lamports))} SOL)`,
                  )}
            </button>
          )}
          {message && (
            <p className={message.ok ? "auto-grid-note" : "error-banner"}>
              {uiText(message.text)}
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}
