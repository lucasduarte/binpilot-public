"use client";
import { uiText } from "@/lib/i18n";
import { formatNumber } from "@/lib/display-format";
import type { PositionAccounting, CyclePnl } from "@/lib/types";
import { cardAmount } from "@/lib/card-format";
import { fmtQuoteAmount } from "@/lib/quote";
import { quoteSigned } from "./usdc-ui";
const exactSol = (value?: number) =>
  value === undefined || !Number.isFinite(value)
    ? "—"
    : `${formatNumber(value, { maximumFractionDigits: 9 })} SOL`;

export function PnlAccounting({
  accounting,
  hidden,
  symbols,
  dollar = false,
}: {
  accounting?: PositionAccounting;
  hidden: boolean;
  symbols: [string, string];
  dollar?: boolean;
}) {
  if (!accounting) return null;
  const a = accounting,
    h = a.hodl;
  // Each line prints "USD · SOL" in the SOL world; the dollar world prints its
  // US$ figure only (never a "— SOL").
  const usd = (value?: number, signed = false) =>
    dollar
      ? signed
        ? quoteSigned("USDC", value)
        : fmtQuoteAmount("USDC", value ?? NaN)
      : cardAmount(value, "usd", signed);
  return (
    <details className="pnl-accounting">
      <summary>{uiText("Memória de cálculo · LP × manter tokens")}</summary>
      {hidden ? (
        <p>{uiText("Valores ocultos.")}</p>
      ) : (
        <>
          <p>
            {a.checked
              ? uiText("Histórico conferido.")
              : uiText(a.reason || "Histórico ainda não reconciliado.")}
          </p>
          <dl className="position-card-metrics">
            <div>
              <dt>{uiText("Na pool agora")}</dt>
              <dd>{uiText(usd(a.principalUsd))}</dd>
            </div>
            <div>
              <dt>{uiText("Taxas a coletar")}</dt>
              <dd>{uiText(usd(a.pendingFeesUsd))}</dd>
            </div>
            <div>
              <dt>{uiText("Recompensas a coletar")}</dt>
              <dd>{uiText(usd(a.pendingRewardsUsd))}</dd>
            </div>
            <div>
              <dt>{uiText("Colocado")}</dt>
              <dd>
                {dollar ? (
                  uiText(usd(a.depositsUsd))
                ) : (
                  <>
                    {cardAmount(a.depositsUsd, "usd")} ·{" "}
                    {cardAmount(a.depositsSol, "sol")}
                  </>
                )}
              </dd>
            </div>
            <div>
              <dt>{uiText("Retirado")}</dt>
              <dd>
                {dollar ? (
                  uiText(usd(a.withdrawalsUsd))
                ) : (
                  <>
                    {cardAmount(a.withdrawalsUsd, "usd")} ·{" "}
                    {a.withdrawalsSolEstimated ? "≈ " : ""}
                    {cardAmount(a.withdrawalsSol, "sol")}
                  </>
                )}
              </dd>
            </div>
            <div>
              <dt>{uiText("Taxas coletadas")}</dt>
              <dd>
                {dollar ? (
                  uiText(usd(a.claimedUsd))
                ) : (
                  <>
                    {cardAmount(a.claimedUsd, "usd")} ·{" "}
                    {cardAmount(a.claimedSol, "sol")}
                  </>
                )}
              </dd>
            </div>
          </dl>
          <h4>{uiText("LP × manter os tokens aportados")}</h4>
          {h.status === "ready" ? (
            <>
              <p>
                {uiText("Baseline:")} {uiText(h.baselineX)} {symbols[0]}{" "}
                + {uiText(h.baselineY)} {symbols[1]}.
              </p>
              <dl className="position-card-metrics">
                <div>
                  <dt>{uiText("Manter tokens")}</dt>
                  <dd>
                    {dollar ? (
                      uiText(usd(h.valueUsd))
                    ) : (
                      <>
                        {cardAmount(h.valueUsd, "usd")} ·{" "}
                        {cardAmount(h.valueSol, "sol")}
                      </>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{uiText("LP atual + taxas coletadas")}</dt>
                  <dd>
                    {dollar ? (
                      uiText(usd(h.lpValueUsd))
                    ) : (
                      <>
                        {cardAmount(h.lpValueUsd, "usd")} ·{" "}
                        {cardAmount(h.lpValueSol, "sol")}
                      </>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{uiText("Diferença a favor do LP")}</dt>
                  <dd>
                    {dollar ? (
                      uiText(usd(h.differenceUsd, true))
                    ) : (
                      <>
                        {cardAmount(h.differenceUsd, "usd", true)} ·{" "}
                        {cardAmount(h.differenceSol, "sol", true)}
                      </>
                    )}
                  </dd>
                </div>
              </dl>
            </>
          ) : (
            <p>{uiText(h.reason)}</p>
          )}
          <h4>{uiText("Cotações Jupiter e conferência")}</h4>
          <p>
            {uiText("Referência RPC: slot")}{" "}
            {uiText(
              a.checkpoint?.snapshotSlot ??
                a.prices[0]?.referenceSlot ??
                "indisponível",
            )}
            {uiText(". Última movimentação: slot")}{" "}
            {uiText(a.checkpoint?.slot ?? "indisponível")}.
          </p>
          <ul>
            {a.prices.map((p) => (
              <li key={p.mint}>
                {p.mint.slice(0, 6)}… · $
                {formatNumber(p.usd, {
                  maximumSignificantDigits: 12,
                })}{" "}
                {uiText("· slot")} {uiText(p.blockId)} ·{" "}
                {p.status === "fresh"
                  ? uiText("recente")
                  : p.status === "stale"
                    ? uiText("descartado: antigo/incompatível")
                    : uiText("não verificado")}
                {p.ageSlots !== undefined
                  ? uiText(` · distância ${p.ageSlots} slots`)
                  : ""}
                {p.source === "pool"
                  ? uiText(
                      ` · preço da pool (Jupiter ${
                        p.jupiter?.ageSlots !== undefined
                          ? `a ${p.jupiter.ageSlots} slots`
                          : "sem cotação"
                      })`,
                    )
                  : ""}
              </li>
            ))}
          </ul>
          <h4>{uiText("Movimentações usadas na conferência")}</h4>
          {!a.flows.length ? (
            <p>{uiText("Eventos ainda indisponíveis.")}</p>
          ) : (
            <ul>
              {a.flows.map((f, index) => (
                <li key={`${f.signature}:${index}`}>
                  <a
                    href={`https://solscan.io/tx/${encodeURIComponent(f.signature)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {f.signature.slice(0, 8)}…
                  </a>
                  {uiText(
                    ` · ${f.action} · slot ${f.slot} · ${f.amountX} ${f.tokenX.slice(0, 5)}… + ${f.amountY} ${f.tokenY.slice(0, 5)}… · $${f.usd}`,
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </details>
  );
}

export function CyclePnlDetails({
  pnl,
  hidden,
}: {
  pnl?: CyclePnl;
  hidden: boolean;
}) {
  if (!pnl) return null;
  return (
    <details className="pnl-accounting cycle-pnl">
      <summary>
        {uiText("PnL líquido do ciclo ·")}{" "}
        {hidden ? uiText("valores ocultos") : cardAmount(pnl.sol, "sol", true)}
      </summary>
      {hidden ? (
        <p>{uiText("Valores ocultos.")}</p>
      ) : (
        <>
          <dl className="position-card-metrics">
            <div>
              <dt>{uiText("Líquido em SOL")}</dt>
              <dd>{uiText(exactSol(pnl.sol))}</dd>
            </div>
            <div>
              <dt>{uiText("Líquido em USD (SOL × preço da saída)")}</dt>
              <dd>{cardAmount(pnl.usd, "usd", true)}</dd>
            </div>
            <div>
              <dt>{uiText("Rede / prioridade")}</dt>
              <dd>{uiText(exactSol(pnl.networkFeeSol))}</dd>
            </div>
            <div>
              <dt>{uiText("Tips efetivos")}</dt>
              <dd>{uiText(exactSol(pnl.tipSol))}</dd>
            </div>
            <div>
              <dt>{uiText("Aluguel bloqueado / devolvido")}</dt>
              <dd>
                {uiText(exactSol(pnl.rentLockedSol))} /{" "}
                {uiText(exactSol(pnl.rentReturnedSol))}
              </dd>
            </div>
            <div>
              <dt>{uiText("Aluguel ainda alocado")}</dt>
              <dd>{uiText(exactSol(pnl.rentStillAllocatedSol))}</dd>
            </div>
          </dl>
          <p>
            {uiText(pnl.reason || "Ciclo e recibos conferidos.")}{" "}
            {uiText("Recibos:")} {uiText(pnl.observedReceipts)}/
            {uiText(pnl.expectedReceipts)} {uiText("em")}{" "}
            {uiText(pnl.operations)} {uiText("operações.")}
          </p>
          {pnl.unresolvedTokens.length > 0 && (
            <p>
              {uiText("Fluxos ainda não liquidados em SOL:")}{" "}
              {uiText(
                pnl.unresolvedTokens
                  .map(
                    (t) =>
                      `${t.delta} unidades mínimas de ${t.mint.slice(0, 6)}…`,
                  )
                  .join("; "),
              )}
            </p>
          )}
          <ul>
            {pnl.receipts.map((e) => (
              <li key={e.signature}>
                <a
                  href={`https://solscan.io/tx/${encodeURIComponent(e.signature)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {e.signature.slice(0, 8)}…
                </a>
                {uiText(
                  ` · ${e.action} · ${e.timestamp} · slot ${e.slot ?? "—"} · ${e.solDelta} SOL`,
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}
