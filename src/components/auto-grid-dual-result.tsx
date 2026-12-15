"use client";
import { uiText } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";
import { ArrowSquareOut, Check, Copy } from "@phosphor-icons/react";
import { api } from "@/lib/terminal-api";
import {
  dualOperationView,
  dualResultView,
  type DualOpeningResult,
  type DualResultStep,
  type DualResultView,
} from "@/lib/auto-grid-dual-result-view";
import type { Operation, Pool } from "@/lib/types";

/** The "Execução" step of the opening wizard for an Auto Grid dual: what the
 * engine answered to the real opening (opened, may still land, or refused),
 * in a compact screen. Nothing here sends anything: the opening was one
 * request, and a pending one is never offered again. */

/** Copies an address; says so for a moment. */
function CopyAddress({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <button
        type="button"
        className="button small secondary"
        aria-label={uiText(label)}
        onClick={() => {
          void navigator.clipboard
            .writeText(value)
            .then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
            .catch(() => undefined);
        }}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
        <span>{copied ? uiText("Copiado") : uiText("Copiar")}</span>
      </button>
      <span className="dual-sr-only" role="status">
        {copied ? uiText("Endereço copiado") : ""}
      </span>
    </>
  );
}

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <a className="text-button" href={href} target="_blank" rel="noreferrer">
      {children} <ArrowSquareOut size={14} aria-hidden="true" />
    </a>
  );
}

/** The transactions of the opening and its costs, read from the operation the
 * engine made (a read of the saved state: it never signs or sends). */
export function DualResultOperation({
  steps,
  network,
  networkEstimated,
  rent,
}: {
  steps: DualResultStep[];
  network?: string;
  networkEstimated?: boolean;
  rent?: string;
}) {
  return (
    <>
      {(network || rent) && (
        <dl className="dual-result-facts" aria-label={uiText("Custos")}>
          {network && (
            <div>
              <dt>
                {uiText("Taxas de rede")}
                {networkEstimated ? uiText(" (estimadas)") : ""}
              </dt>
              <dd>{uiText(network)}</dd>
            </div>
          )}
          {rent && (
            <div>
              <dt>{uiText("Aluguel das contas (estimado)")}</dt>
              <dd>{uiText(rent)}</dd>
            </div>
          )}
        </dl>
      )}
      {steps.length > 0 && (
        <details className="transaction-details" open>
          <summary>
            {uiText("Transações")}{" "}
            <span className="count">{uiText(steps.length)}</span>
          </summary>
          <div className="transaction-steps">
            {steps.map((step, i) => (
              <div className="transaction-row" key={i}>
                <span
                  className={
                    step.status === "confirmed"
                      ? "step-circle confirmed"
                      : "step-circle"
                  }
                >
                  {step.status === "confirmed" ? (
                    <Check size={15} />
                  ) : (
                    uiText(i + 1)
                  )}
                </span>
                <div>
                  <strong>
                    {uiText("Transação")} {uiText(i + 1)} · {uiText(step.label)}
                  </strong>
                  <small>{uiText(step.state)}</small>
                </div>
                {step.url ? (
                  <a
                    className="text-button"
                    href={step.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={uiText(`Ver a transação ${i + 1} na rede`)}
                  >
                    {uiText("Ver na rede")} <ArrowSquareOut size={15} />
                  </a>
                ) : (
                  step.fee && <span className="mono">{uiText(step.fee)}</span>
                )}
              </div>
            ))}
          </div>
        </details>
      )}
    </>
  );
}

/** The result as a pure view of what is known (the engine's answer, and the
 * operation when it was read). */
export function DualResultBody({
  view,
  pool,
  operation,
}: {
  view: DualResultView;
  pool: Pick<Pool, "name">;
  operation?: ReturnType<typeof dualOperationView>;
}) {
  return (
    <div className="dual-result">
      <div
        className={
          view.tone === "ok"
            ? "notice"
            : view.tone === "warn"
              ? "notice amber"
              : "error-banner"
        }
        tabIndex={-1}
        data-dual-result-focus=""
      >
        <span>{uiText(view.message)}</span>
      </div>
      {view.phase !== "refused" && (
        <dl
          className="dual-result-facts"
          aria-label={uiText("Resumo da abertura")}
        >
          <div>
            <dt>{uiText("Pool")}</dt>
            <dd>
              {pool.name}
              {view.position && (
                <>
                  {" "}
                  <ExternalLink href={view.position.meteora}>
                    {uiText("Meteora")}
                  </ExternalLink>
                </>
              )}
            </dd>
          </div>
          {view.position && (
            <div>
              <dt>{uiText("Posição")}</dt>
              <dd>
                <span className="mono" title={view.position.address}>
                  {view.position.short}
                </span>{" "}
                <CopyAddress
                  value={view.position.address}
                  label="Copiar o endereço da posição"
                />{" "}
                <ExternalLink href={view.position.solscan}>
                  {uiText("Solscan")}
                </ExternalLink>
              </dd>
            </div>
          )}
          {view.band && (
            <div>
              <dt>{uiText("Faixa")}</dt>
              <dd>
                {uiText(view.band.text)}
                <small>
                  {view.deposited[0]?.symbol} {uiText(view.band.aboveBins)}{" "}
                  {uiText("bins acima ·")} {view.deposited[1]?.symbol}{" "}
                  {uiText(view.band.belowBins)} {uiText("bins abaixo")}
                  {view.band.exact
                    ? ""
                    : uiText(" (estimado pelo preço de agora)")}
                </small>
              </dd>
            </div>
          )}
          {view.deposited.length > 0 && (
            <div>
              <dt>{uiText(view.depositedLabel)}</dt>
              <dd>
                {view.deposited.map((d) => (
                  <span key={d.symbol} className="dual-result-amount">
                    {d.empty
                      ? uiText(`${d.symbol} vazio`)
                      : uiText(`${d.amount} ${d.symbol}`)}
                  </span>
                ))}
                {view.oneSideNote && <small>{uiText(view.oneSideNote)}</small>}
              </dd>
            </div>
          )}
          {view.deposited.length > 0 && (
            <div>
              <dt>{uiText("Forma")}</dt>
              <dd>
                {uiText(view.shape)}
                {view.oneSideNote
                  ? uiText(" (no lado usado)")
                  : uiText(" (a mesma nos dois lados)")}
              </dd>
            </div>
          )}
        </dl>
      )}
      {view.deposited.length > 0 && (
        <div className="dual-result-follow">
          {view.follow.map((d) => (
            <span key={d.label} className={d.on ? "on" : "off"}>
              {uiText(d.label)}
              <strong>{uiText(d.text)}</strong>
            </span>
          ))}
          {view.followNote && (
            <small className="dual-follow-block" role="note">
              {uiText(view.followNote)}
            </small>
          )}
          <span className={view.auto.on ? "on" : "off"}>
            {uiText("Rebalancear automático")}
            <strong>{view.auto.value}</strong>
          </span>
          {view.auto.warning && (
            <small className="dual-follow-block" role="note">
              {uiText(view.auto.warning)}
            </small>
          )}
        </div>
      )}
      {view.deposited.length > 0 && (
        <p className="muted dual-result-rule">{uiText(view.ruleLine)}</p>
      )}
      {view.wallet.length > 0 && (
        <details className="review-details">
          <summary>{uiText("Carteira, antes e depois")}</summary>
          <dl className="dual-result-facts">
            {view.wallet.map((row) => (
              <div key={row.symbol}>
                <dt>{row.symbol}</dt>
                <dd>
                  {uiText(row.before)} → {uiText(row.after)}
                  {row.note && <small>{uiText(row.note)}</small>}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {operation ? (
        <DualResultOperation {...operation} />
      ) : view.signature ? (
        <p className="dual-result-signature">
          {uiText("Última transação:")}{" "}
          <ExternalLink href={view.signature.url}>
            {view.signature.short}
          </ExternalLink>
        </p>
      ) : null}
      {(view.review.length > 0 || view.hiddenNote) && (
        <details className="review-details">
          <summary>{uiText("Plano do motor")}</summary>
          <ul className="dual-review">
            {view.hiddenNote && <li>{uiText(view.hiddenNote)}</li>}
            {view.review.map((line) => (
              <li key={line}>{uiText(line)}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function AutoGridDualResult({
  pool,
  result,
  hidden,
}: {
  pool: Pool;
  result: DualOpeningResult;
  hidden: boolean;
}) {
  const view = dualResultView(result, pool, hidden);
  const [operation, setOperation] = useState<Operation>();
  const [reads, setReads] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  // Said once the screen is there (a live region that exists first, filled
  // after): the outcome, and the focus goes to the notice.
  const [announce, setAnnounce] = useState("");
  useEffect(() => {
    box.current
      ?.querySelector<HTMLElement>("[data-dual-result-focus]")
      ?.focus();
    setAnnounce(view.title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const id = result.phase === "refused" ? undefined : result.operation;
  // The saved state of the operation: its transactions and what they cost. A
  // read only; when it fails the engine's answer stays as it is.
  useEffect(() => {
    if (!id) return;
    let live = true;
    api<Operation>(`operation/${encodeURIComponent(id)}/progress`)
      .then((op) => live && setOperation(op))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id, reads]);
  return (
    <div ref={box}>
      <div
        className="dual-sr-only"
        role={result.phase === "done" ? "status" : "alert"}
      >
        {uiText(announce)}
      </div>
      <DualResultBody
        view={view}
        pool={pool}
        operation={operation && dualOperationView(operation, hidden)}
      />
      {result.phase === "pending" && id && (
        <button
          type="button"
          className="button small"
          onClick={() => setReads((n) => n + 1)}
        >
          {uiText("Atualizar o estado da operação")}
        </button>
      )}
    </div>
  );
}

/** The buttons of the wizard's footer for the result. */
export function AutoGridDualResultActions({
  result,
  onBoard,
  onView,
  onAdjust,
}: {
  result: DualOpeningResult;
  onBoard: () => void;
  onView: () => void;
  onAdjust: () => void;
}) {
  return (
    <>
      {result.phase === "refused" && (
        <button type="button" className="button" onClick={onAdjust}>
          {uiText("Voltar e ajustar")}
        </button>
      )}
      {result.phase === "done" && result.position && (
        <button type="button" className="button" onClick={onView}>
          {uiText("Ver a posição")}
        </button>
      )}
      <button type="button" className="button primary" onClick={onBoard}>
        {uiText("Voltar ao painel")}
      </button>
    </>
  );
}
