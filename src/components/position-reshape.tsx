"use client";
import { uiText } from "@/lib/i18n";
import { countOf } from "@/lib/plural";
import { HelpLine } from "./help-line";

import { TokenAmount, TokenLabel } from "./token-avatar";
import { Check } from "@phosphor-icons/react";
import {
  strategies,
  strategyLabels,
  strategyDescriptions,
} from "@/lib/strategies";
import { weights } from "@/lib/math";
import type { Operation, Position, Strategy } from "@/lib/types";
import { TokenTransferTaxes } from "./token-transfer-tax";
import { PositionReshapePreview } from "./position-reshape-preview";
import {
  RESHAPE_EPISODE_AUTOMATIONS_TEXT,
  reshapeBlocksSeparate,
  reshapeEpisodeReviewText,
  reshapeEpisodeStateText,
} from "@/lib/reshape-episode-view";

function PresetProfile({ strategy }: { strategy: Strategy }) {
  const values = weights(strategy, 15);
  const maximum = Math.max(...values);
  return (
    <div
      className="reshape-profile"
      role="img"
      aria-label={uiText(`Perfil ilustrativo ${strategyLabels[strategy]}`)}
    >
      {values.map((value, index) => (
        <span
          key={index}
          style={{ height: `${12 + (75 * value) / maximum}%` }}
        />
      ))}
    </div>
  );
}

export function PositionReshape({
  position,
  strategy,
  onStrategy,
  mode = "full",
  onMode,
  hidden = false,
}: {
  position: Position;
  strategy: Strategy;
  onStrategy: (strategy: Strategy) => void;
  mode?: "full" | "blocks";
  onMode?: (mode: "full" | "blocks") => void;
  hidden?: boolean;
}) {
  const taxed = [position.pool.x, position.pool.y].some(
    (token) =>
      token.transferTax?.status === "configured" &&
      ((token.transferTax.basisPoints ?? 0) > 0 ||
        (token.transferTax.next?.basisPoints ?? 0) > 0),
  );
  // Any transfer fee setting, even at 0%, or one not confirmed: the engine
  // keeps such a reshape in blocks on separate ramps (the same rule).
  const feeSetting = reshapeBlocksSeparate([position.pool.x, position.pool.y]);
  return (
    <section
      className="position-reshape"
      aria-label={uiText("Redistribuir liquidez existente")}
    >
      <h3>{uiText("Escolha a nova distribuição")}</h3>
      <div className="review-grid reshape-scope">
        <span>
          {uiText("Faixa atual, fixa")}
          <strong>
            {uiText(position.minBin)} {uiText("a")} {uiText(position.maxBin)}
          </strong>
          <small>
            {uiText(position.maxBin - position.minBin + 1)} {uiText("bins")}
          </small>
        </span>
        <span>
          {uiText("Liquidez na posição")}
          <strong>
            <TokenAmount token={position.pool.x}>
              {hidden
                ? "••••••"
                : uiText(`${position.amountX} ${position.pool.x.symbol}`)}
            </TokenAmount>
          </strong>
          <small>
            <TokenAmount token={position.pool.y}>
              {hidden
                ? "••••••"
                : uiText(`${position.amountY} ${position.pool.y.symbol}`)}
            </TokenAmount>
          </small>
        </span>
        <span>
          {uiText("Posição preservada")}
          <strong className="mono">
            {position.address.slice(0, 7)}…{position.address.slice(-7)}
          </strong>
        </span>
      </div>
      <div
        className="segmented"
        role="group"
        aria-label={uiText("Modo de redistribuição")}
      >
        <button
          type="button"
          aria-pressed={mode === "full"}
          className={mode === "full" ? "active" : ""}
          onClick={() => onMode?.("full")}
        >
          {uiText("Faixa inteira")}
        </button>
        <button
          type="button"
          aria-pressed={mode === "blocks"}
          className={mode === "blocks" ? "active" : ""}
          onClick={() => onMode?.("blocks")}
        >
          {uiText("Por blocos")}
        </button>
      </div>
      {mode === "blocks" && !feeSetting ? (
        <HelpLine
          className="notice"
          line="Uma rampa só na faixa inteira, em várias transações."
        >
          {uiText(
            `Uma rampa só na faixa inteira, em várias transações (um bloco depois do outro). Bins que o preço cruzar no meio ficam como a pool deixou e a parte deles volta para a carteira. Se um bloco falhar, tento de novo sozinho; se não der para montar o resto (o preço fora da faixa, ou andando sem parar), paro e aviso. ${RESHAPE_EPISODE_AUTOMATIONS_TEXT} Assinado pelo cofre.`,
          )}
        </HelpLine>
      ) : (
        <p className="notice">
          {mode !== "blocks"
            ? uiText("Uma única redistribuição atômica.")
            : uiText(
                "Taxa de transferência num dos tokens, ou não confirmada: em blocos de até 35 bins, cada um com a sua rampa; o resultado difere da faixa inteira. Se um bloco falhar, os concluídos permanecem redistribuídos.",
              )}
        </p>
      )}
      <div
        className="strategy-grid"
        role="group"
        aria-label={uiText("Novo preset de distribuição")}
      >
        {strategies.map((preset) => (
          <button
            type="button"
            key={preset}
            className={strategy === preset ? "strategy selected" : "strategy"}
            aria-pressed={strategy === preset}
            onClick={() => onStrategy(preset)}
          >
            <PresetProfile strategy={preset} />
            <strong>{uiText(strategyLabels[preset])}</strong>
            <small>{uiText(strategyDescriptions[preset])}</small>
            {strategy === preset && (
              <span className="selected-check">
                <Check size={12} />
              </span>
            )}
          </button>
        ))}
      </div>
      <TokenTransferTaxes tokens={[position.pool.x, position.pool.y]} />
      {taxed && (
        <div className="notice amber">
          {uiText(
            "Confira na revisão a taxa estimada sobre a sobra que retornar à carteira.",
          )}
        </div>
      )}
      <div className="notice">
        {uiText("A carteira precisa de SOL para os custos da operação.")}
      </div>
    </section>
  );
}

export function canRecalculateReshape(operation: Operation) {
  return (
    operation.input.action === "reshape" &&
    !operation.details?.reshapeRequotedOperation &&
    !operation.reshapeContinuation &&
    operation.status !== "completed" &&
    // A reshape in blocks only before its first block (after it, "Retomar
    // o resto" finishes the same profile).
    (!operation.reshapeEpisode ||
      operation.reshapeEpisode.state === "review") &&
    ![...operation.steps, ...(operation.previousAttempts ?? [])].some(
      (step) =>
        step.signature ||
        step.submittedAt ||
        ["signed", "submitted", "unknown", "confirmed"].includes(step.status),
    )
  );
}

export function isPrivateReshapeDetail(
  operation: Operation,
  key: string,
  hidden: boolean,
) {
  return (
    hidden &&
    operation.input.action === "reshape" &&
    /^(?:amount[XY]|remainder[XY]|residual(?:Net|Tax)[XY]|rentEstimateSol|tipTotalLamports|tipPerTransactionLamports|feeLamports|priorityFeeLamports|minimumOutput)(?:Raw)?$/.test(
      key,
    )
  );
}

export function canRecalculatePendingReshape(operation: Operation) {
  const continuation = operation.reshapeContinuation;
  if (
    operation.input.action !== "reshape" ||
    !!operation.details?.reshapeRequotedOperation ||
    operation.input.reshapeMode !== "blocks" ||
    ![
      "partial",
      "failed",
      "cancelled",
      ...(continuation ? ["review"] : []),
    ].includes(operation.status)
  )
    return false;
  const steps = operation.steps || [];
  const liquidity = steps.filter(
    (step) => step.reshapeBlock?.kind === "liquidity",
  );
  if (
    (!continuation?.completedRanges.length &&
      !liquidity.some(
        (step) => step.status === "confirmed" && step.signature,
      )) ||
    !liquidity.some((step) => step.status !== "confirmed")
  )
    return false;
  return ![...steps, ...(operation.previousAttempts || [])].some((step) => {
    const broadcast = !!(
      step.submittedAt ||
      step.lastBroadcastAt ||
      step.broadcastAttempts
    );
    return (
      ["submitted", "unknown"].includes(step.status) ||
      (step.status === "signed" && broadcast) ||
      (step.status === "ready" && (!!step.signature || broadcast))
    );
  });
}

export function PositionReshapeReview({
  operation,
  onRecalculate,
  onRecalculatePending,
  busy = false,
  hidden = false,
}: {
  operation: Operation;
  onRecalculate?: () => void;
  onRecalculatePending?: () => void;
  busy?: boolean;
  hidden?: boolean;
}) {
  if (operation.input.action !== "reshape") return null;
  if (operation.reshapeEpisode)
    return (
      <PositionReshapeEpisodeReview
        operation={operation}
        onRecalculate={onRecalculate}
        busy={busy}
        hidden={hidden}
      />
    );
  const strategy = operation.input.strategy;
  const blockMode = operation.input.reshapeMode === "blocks";
  const liquiditySteps = (operation.steps ?? []).filter(
    (step) => step.reshapeBlock?.kind === "liquidity",
  );
  const completedBlocks =
    liquiditySteps.filter((step) => step.status === "confirmed").length +
    (operation.reshapeContinuation?.completedRanges.length || 0);
  const totalBlocks =
    liquiditySteps.length +
    (operation.reshapeContinuation?.completedRanges.length || 0);
  const minBin = operation.details.minBin ?? operation.input.minBin;
  const maxBin = operation.details.maxBin ?? operation.input.maxBin;
  const guardedResidual =
    operation.details.transferFeeMode === "net-residual-guarded";
  const setupTransactions = operation.details.reshapeSetupTransactions;
  const atomicSetup =
    operation.details.reshapeAtomic === true &&
    typeof setupTransactions === "number" &&
    Number.isSafeInteger(setupTransactions) &&
    setupTransactions >= 0;
  const residualValue = (value: string | number | boolean | undefined) =>
    hidden
      ? "••••••"
      : typeof value === "string" &&
          /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)
        ? value
        : "Não calculado";
  return (
    <section
      className="position-reshape"
      aria-label={uiText("Revisão da redistribuição")}
    >
      <div className="notice">
        {uiText(
          "Mesma posição e faixa. Taxas e recompensas acumuladas permanecem na posição.",
        )}
      </div>
      <div className="review-grid reshape-scope">
        <span>
          {uiText("Novo preset")}
          <strong>
            {strategy ? uiText(strategyLabels[strategy]) : "—"}
            {blockMode ? uiText(" por bloco") : ""}
          </strong>
        </span>
        <span>
          {uiText("Faixa preservada")}
          <strong>
            {minBin === undefined || maxBin === undefined
              ? "—"
              : uiText(`${minBin} a ${maxBin}`)}
          </strong>
        </span>
        <span>
          {uiText("Posição")}
          <strong className="mono">{uiText(operation.input.position)}</strong>
        </span>
        {operation.details.amountX !== undefined && (
          <span>
            {uiText("Ativo X da posição")}
            <strong>
              {hidden ? "••••••" : uiText(String(operation.details.amountX))}{" "}
              <TokenLabel
                token={{
                  mint: String(operation.details.tokenX || ""),
                  symbol: String(operation.details.symbolX || "Token X"),
                }}
              />
            </strong>
          </span>
        )}
        {operation.details.amountY !== undefined && (
          <span>
            {uiText("Ativo Y da posição")}
            <strong>
              {hidden ? "••••••" : uiText(String(operation.details.amountY))}{" "}
              <TokenLabel
                token={{
                  mint: String(operation.details.tokenY || ""),
                  symbol: String(operation.details.symbolY || "Token Y"),
                }}
              />
            </strong>
          </span>
        )}
        {!guardedResidual && operation.details.remainderX !== undefined && (
          <span>
            {uiText("Saldo X devolvido à carteira")}
            <strong>
              {hidden ? "••••••" : uiText(String(operation.details.remainderX))}{" "}
              <TokenLabel
                token={{
                  mint: String(operation.details.tokenX || ""),
                  symbol: String(operation.details.symbolX || "Token X"),
                }}
              />
            </strong>
          </span>
        )}
        {!guardedResidual && operation.details.remainderY !== undefined && (
          <span>
            {uiText("Saldo Y devolvido à carteira")}
            <strong>
              {hidden ? "••••••" : uiText(String(operation.details.remainderY))}{" "}
              <TokenLabel
                token={{
                  mint: String(operation.details.tokenY || ""),
                  symbol: String(operation.details.symbolY || "Token Y"),
                }}
              />
            </strong>
          </span>
        )}
        {guardedResidual &&
          (["X", "Y"] as const).map((side) => (
            <span key={side}>
              {uiText("Sobra bruta")} {uiText(side)}
              <strong>
                {uiText(residualValue(operation.details[`remainder${side}`]))}{" "}
                <TokenLabel
                  token={{
                    mint: String(operation.details[`token${side}`] || ""),
                    symbol: String(
                      operation.details[`symbol${side}`] || `Token ${side}`,
                    ),
                  }}
                />
              </strong>
              <small>{uiText("Taxa de transferência estimada")}</small>
              <strong>
                {uiText(residualValue(operation.details[`residualTax${side}`]))}{" "}
                <TokenLabel
                  token={{
                    mint: String(operation.details[`token${side}`] || ""),
                    symbol: String(
                      operation.details[`symbol${side}`] || `Token ${side}`,
                    ),
                  }}
                />
              </strong>
              <small>{uiText("Líquido estimado na carteira")}</small>
              <strong>
                {uiText(residualValue(operation.details[`residualNet${side}`]))}{" "}
                <TokenLabel
                  token={{
                    mint: String(operation.details[`token${side}`] || ""),
                    symbol: String(
                      operation.details[`symbol${side}`] || `Token ${side}`,
                    ),
                  }}
                />
              </strong>
            </span>
          ))}
      </div>
      {blockMode && (
        <div className="notice" role="status">
          <strong>
            {uiText(completedBlocks)} {uiText("de")}{" "}
            {uiText(
              totalBlocks || String(operation.details.reshapeBlockCount || "—"),
            )}{" "}
            {uiText("blocos concluídos.")}
          </strong>{" "}
          {uiText(
            "Se houver falha, a execução para; blocos concluídos não são repetidos.",
          )}
          {operation.details.reshapeSetupTransactions ? (
            <>
              {" "}
              {uiText(
                `${countOf(
                  Number(operation.details.reshapeSetupTransactions),
                  "etapa",
                  "etapas",
                )} de preparação; custos confirmados permanecem cobrados.`,
              )}
            </>
          ) : null}
        </div>
      )}
      {guardedResidual && (
        <div className="notice">
          {uiText(
            "A taxa estimada incide somente sobre a sobra transferida à carteira.",
          )}
          {typeof operation.details.transferFeeEpoch === "string" && (
            <>
              {" "}
              {uiText("Época consultada:")}{" "}
              {uiText(operation.details.transferFeeEpoch)}.
            </>
          )}{" "}
          {uiText(
            "O mínimo líquido da revisão é protegido; se não for respeitado,",
          )}{" "}
          {blockMode
            ? uiText(
                "somente o bloco atual falha sem retirar sua liquidez; blocos já concluídos permanecem redistribuídos.",
              )
            : uiText("a redistribuição falha sem retirar a liquidez.")}
        </div>
      )}
      {atomicSetup && (
        <div className="notice">
          {setupTransactions > 0 ? (
            <>
              {uiText(setupTransactions)}{" "}
              {setupTransactions === 1
                ? uiText("transação prepara")
                : uiText("transações preparam")}{" "}
              {uiText(
                "as contas necessárias, sem retirar liquidez. Depois, uma única transação redistribui toda a faixa. Se essa etapa final falhar, os fundos permanecem na posição; custos de rede e criação de contas já confirmados continuam cobrados.",
              )}
            </>
          ) : (
            <>
              {uiText(
                "Toda a faixa é redistribuída em uma única transação atômica.",
              )}
            </>
          )}
        </div>
      )}
      {(operation.details.remainderX !== undefined ||
        operation.details.remainderY !== undefined) && (
        <p className="muted">
          {uiText("Saldos de arredondamento retornam à carteira")}
          {guardedResidual ? uiText(" após a taxa de transferência") : ""}.
        </p>
      )}
      <PositionReshapePreview operation={operation} hidden={hidden} />
      {onRecalculate && canRecalculateReshape(operation) && (
        <button className="button full" disabled={busy} onClick={onRecalculate}>
          {uiText("Recalcular redistribuição")}
        </button>
      )}
      {onRecalculatePending && canRecalculatePendingReshape(operation) && (
        <div className="reshape-pending-review">
          <p className="muted">
            {uiText(
              "Só blocos pendentes; uma nova revisão será necessária antes de assinar.",
            )}
          </p>
          <button
            type="button"
            className="button full"
            disabled={busy}
            onClick={onRecalculatePending}
          >
            {uiText("Recalcular blocos pendentes")}
          </button>
        </div>
      )}
    </section>
  );
}

/** The review of a reshape in blocks with one profile (reshape-episode.ts):
 * one even ramp over the whole range, in how many transactions, what a
 * failure does, and how far its blocks got. */
export function PositionReshapeEpisodeReview({
  operation,
  onRecalculate,
  busy = false,
  hidden = false,
}: {
  operation: Operation;
  onRecalculate?: () => void;
  busy?: boolean;
  hidden?: boolean;
}) {
  const episode = operation.reshapeEpisode;
  if (!episode) return null;
  const minBin = operation.details.minBin ?? operation.input.minBin;
  const maxBin = operation.details.maxBin ?? operation.input.maxBin;
  const state = reshapeEpisodeStateText(operation, { hidden });
  return (
    <section
      className="position-reshape"
      aria-label={uiText("Revisão da redistribuição em blocos")}
    >
      <div className="notice">
        {uiText(
          "Mesma posição e faixa. Taxas e recompensas acumuladas permanecem na posição.",
        )}
      </div>
      <div className="review-grid reshape-scope">
        <span>
          {uiText("Novo preset")}
          <strong>
            {uiText(strategyLabels[episode.strategy])}{" "}
            {uiText("· uma rampa só")}
          </strong>
        </span>
        <span>
          {uiText("Faixa preservada")}
          <strong>
            {minBin === undefined || maxBin === undefined
              ? "—"
              : uiText(`${minBin} a ${maxBin}`)}
          </strong>
        </span>
        <span>
          {uiText("Transações")}
          <strong>
            {uiText(String(operation.details.reshapeBlockCount ?? "—"))}
          </strong>
          <small>{uiText("um bloco depois do outro")}</small>
        </span>
        <span>
          {uiText("Posição")}
          <strong className="mono">{uiText(operation.input.position)}</strong>
        </span>
      </div>
      <div className="notice" role="status">
        {episode.state === "review"
          ? uiText(reshapeEpisodeReviewText(episode))
          : uiText(state)}
      </div>
      <PositionReshapePreview operation={operation} hidden={hidden} />
      {onRecalculate && canRecalculateReshape(operation) && (
        <button className="button full" disabled={busy} onClick={onRecalculate}>
          {uiText("Recalcular redistribuição")}
        </button>
      )}
    </section>
  );
}
