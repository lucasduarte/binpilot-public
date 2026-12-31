"use client";
import { uiText } from "@/lib/i18n";
import { removePartRange, type RemovePart } from "@/lib/remove-part";
import { tokenIsInverted } from "@/lib/token-side";
import { Warning, ArrowsLeftRight } from "@phosphor-icons/react";
import { fmtQuoteAmount } from "@/lib/quote";
import { ZapOutLimitFields } from "../exit-preview";
import { ExitValueNow } from "../exit-value-now";
import type { ReadState } from "@/lib/data-age";
import { ZAP_IMPACT_LIMITS } from "../remaining-exit-review";
import { DecimalTextInput } from "../decimal-field";
import { TokenLabel, MintPreview } from "../token-avatar";
import { strategyLabels } from "@/lib/strategies";
import type { Strategy } from "@/lib/types";
import { money, short, tokenFigure } from "./terminal-helpers";
import type { Action, Operation, Pool, Position } from "@/lib/types";
import type { MovePlan } from "../move-reopen";
import type { Dispatch, SetStateAction } from "react";
import type { SwapReturn } from "../swap-return";
import type { DepositFields } from "./terminal-helpers";
import type { UsdcWorldLite } from "../usdc-ui";

/** The forms of Swap, Mover faixa, Coletar, Retirar and Encerrar. */
export function WizardActionSteps({
  afterAction,
  amountX,
  claimSale,
  config,
  currentOp,
  movePlan,
  removePct,
  removePart,
  saleName,
  selected,
  selectedPosition,
  positionNow,
  portfolioRead,
  setAmountX,
  setRemovePct,
  setRemovePart,
  setStrategy,
  setTokenX,
  setTokenY,
  setZapMaxImpact,
  setZapMinSol,
  setZapOut,
  signingMode,
  strategy,
  swapReturn,
  tokenX,
  tokenY,
  usdcWorld,
  veil,
  wizard,
  zapMaxImpact,
  zapMinSol,
  zapOut,
}: {
  afterAction: "reposition" | "sell" | null;
  amountX: string;
  claimSale: boolean;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  currentOp: Operation | null;
  movePlan: MovePlan | null;
  removePct: number;
  removePart: "all" | "above" | "below";
  saleName: "USDC" | "SOL";
  selected: Pool | null;
  selectedPosition: Position | null;
  /** That position as of the last read: "Valor agora" follows it. */
  positionNow: Position | null;
  portfolioRead: ReadState;
  setAmountX: Dispatch<SetStateAction<string>>;
  setRemovePct: Dispatch<SetStateAction<number>>;
  setRemovePart: Dispatch<SetStateAction<"all" | "above" | "below">>;
  setStrategy: Dispatch<SetStateAction<Strategy>>;
  setTokenX: Dispatch<SetStateAction<string>>;
  setTokenY: Dispatch<SetStateAction<string>>;
  setZapMaxImpact: Dispatch<SetStateAction<string>>;
  setZapMinSol: Dispatch<SetStateAction<string>>;
  setZapOut: Dispatch<SetStateAction<boolean>>;
  signingMode: "vault" | "external";
  strategy: Strategy;
  swapReturn: SwapReturn<DepositFields> | null;
  tokenX: string;
  tokenY: string;
  usdcWorld: UsdcWorldLite;
  veil: (value: string) => string;
  wizard: Action | null;
  zapMaxImpact: string;
  zapMinSol: string;
  zapOut: boolean;
}) {
  // Coletar takes only the fees: its amounts are theirs, not the liquidity.
  const collecting = claimSale || wizard === "claim";
  const rewards = (selectedPosition?.rewards ?? []).filter(
    (reward) => Number(reward.amount) > 0,
  );
  return (
    <>
      {!currentOp && wizard === "swap" && (
        <>
          <h3>{uiText("Trocar ativos da carteira")}</h3>
          <label className="field-label">
            {uiText("Mint de entrada")}
            <input
              value={tokenX}
              onChange={(e) => setTokenX(e.target.value.trim())}
            />
            <MintPreview mint={tokenX} />
          </label>
          <button
            className="swap-direction icon-button"
            aria-label={uiText("Inverter tokens")}
            onClick={() => {
              setTokenX(tokenY);
              setTokenY(tokenX);
            }}
          >
            <ArrowsLeftRight size={20} />
          </button>
          <label className="field-label">
            {uiText("Mint de saída")}
            <input
              value={tokenY}
              onChange={(e) => setTokenY(e.target.value.trim())}
            />
            <MintPreview mint={tokenY} />
          </label>
          <label className="field-label">
            {uiText("Quantidade de entrada")}
            <input
              type="text"
              inputMode="decimal"
              autoComplete="off"
              value={amountX}
              onChange={(e) => setAmountX(e.target.value)}
            />
          </label>
          {!config.jupiterConfigured && (
            <div className="notice amber">
              {uiText("Chave Jupiter não configurada.")}
            </div>
          )}
          {swapReturn && !swapReturn.swapId && (
            <p className="muted">
              {uiText(
                "Concluída a troca, “Continuar depósito” (nos detalhes dela, na fila de transações) volta",
              )}{" "}
              {swapReturn.wizard.action === "add"
                ? uiText("ao aporte nesta posição")
                : uiText("a esta abertura")}{" "}
              {uiText("como estava.")}
            </p>
          )}
        </>
      )}
      {!currentOp && wizard === "reposition" && selectedPosition && (
        <>
          <h3>{uiText("Seguir preço agora")}</h3>
          <p>
            {uiText("Faixa logo abaixo do preço ·")}{" "}
            {uiText(selectedPosition.maxBin - selectedPosition.minBin + 1)}{" "}
            {uiText("bins · mesma posição.")}
          </p>
          <label className="field-label">
            {uiText("Preset")}
            <select
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as Strategy)}
            >
              {Object.entries(strategyLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {uiText(label)}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">
            {uiText(
              "Automações desta posição serão pausadas. Custos de rede saem da carteira.",
            )}
          </p>
        </>
      )}
      {!currentOp &&
        (wizard === "claim" || wizard === "remove" || wizard === "close") && (
          <>
            <h3>
              {claimSale
                ? uiText(`Coletar e vender para ${saleName}`)
                : wizard === "claim"
                  ? uiText("Coletar taxas e recompensas")
                  : wizard === "remove"
                    ? uiText("Retirar parte da liquidez")
                    : afterAction === "reposition"
                      ? uiText("Retirar e preparar uma nova faixa")
                      : uiText("Encerrar esta posição")}
            </h3>
            <p>
              {selected?.name} · {short(selectedPosition?.address || "")}
            </p>
            {(wizard === "remove" || wizard === "close") &&
              selectedPosition && (
                <ExitValueNow
                  position={positionNow ?? selectedPosition}
                  read={portfolioRead}
                  veil={veil}
                />
              )}
            {wizard === "close" && afterAction === "reposition" && movePlan && (
              <div className="notice">
                {uiText(
                  "Ao executar, você autoriza encerrar e reabrir automaticamente:",
                )}{" "}
                {movePlan.width} {uiText("bins abaixo do preço,")}{" "}
                {uiText(strategyLabels[movePlan.strategy])},{" "}
                {uiText(veil(movePlan.amountY))} {selected?.y.symbol}
                {uiText(
                  ", mesma tolerância de preço (slippage) e mesma taxa de prioridade máxima.",
                )}{" "}
                {uiText(movePlan.automations.join(" "))}{" "}
                {uiText(
                  "Operações separadas, não atômicas; mantenha o painel aberto.",
                )}
              </div>
            )}
            <div className="review-grid">
              <span>
                {selected && <TokenLabel token={selected.x} />}
                <strong>
                  {uiText(
                    veil(
                      tokenFigure(
                        collecting
                          ? selectedPosition?.feeX
                          : selectedPosition?.amountX,
                      ),
                    ),
                  )}
                </strong>
              </span>
              <span>
                {selected && <TokenLabel token={selected.y} />}
                <strong>
                  {uiText(
                    veil(
                      tokenFigure(
                        collecting
                          ? selectedPosition?.feeY
                          : selectedPosition?.amountY,
                      ),
                    ),
                  )}
                </strong>
              </span>
              <span>
                {uiText(collecting ? "Valor das taxas" : "Taxas a coletar")}
                <strong>
                  {uiText(
                    veil(
                      selectedPosition?.quote === "USDC"
                        ? fmtQuoteAmount(
                            "USDC",
                            selectedPosition.feesUsd ?? NaN,
                          )
                        : money(selectedPosition?.feesUsd),
                    ),
                  )}
                </strong>
              </span>
            </div>
            {collecting && rewards.length > 0 && (
              <p>
                {uiText("Recompensas:")}{" "}
                {veil(
                  rewards
                    .map(
                      (reward) =>
                        `${tokenFigure(reward.amount)} ${short(reward.mint)}`,
                    )
                    .join(" + "),
                )}
              </p>
            )}
            {claimSale && (
              <>
                <div className="notice amber">
                  <Warning size={20} />
                  <span>
                    {uiText("Coleta e vende para")} {uiText(saleName)}{" "}
                    {uiText("só os tokens recebidos na coleta.")}{" "}
                    {uiText(saleName)}{" "}
                    {uiText("e valores pequenos ficam na carteira.")}
                  </span>
                </div>
                {!config.jupiterConfigured && (
                  <div className="error-banner">
                    {uiText("Chave Jupiter necessária.")}
                  </div>
                )}
                <label className="field-label">
                  {uiText("Impacto máximo (%)")}
                  <DecimalTextInput
                    {...ZAP_IMPACT_LIMITS}
                    placeholder="3"
                    value={zapMaxImpact}
                    onChange={setZapMaxImpact}
                  />
                </label>
              </>
            )}
            {wizard === "remove" && (
              <>
                <label className="field-label">
                  {uiText("Percentual da retirada")}{" "}
                  <span>{uiText(removePct)}%</span>
                  <input
                    type="range"
                    min="1"
                    max="100"
                    value={removePct}
                    onChange={(e) => setRemovePct(Number(e.target.value))}
                  />
                </label>
                <div className="preset-row">
                  {[25, 50, 75, 100].map((n) => (
                    <button
                      key={n}
                      className="chip"
                      onClick={() => setRemovePct(n)}
                    >
                      {n}%
                    </button>
                  ))}
                </div>
                {selectedPosition && (
                  <RemovePartPicker
                    position={selectedPosition}
                    part={removePart}
                    setPart={setRemovePart}
                  />
                )}
              </>
            )}
            {wizard === "close" && (
              <>
                {afterAction !== "reposition" &&
                  (selectedPosition?.quote !== "USDC" ||
                    (usdcWorld.sell === true && signingMode === "vault")) && (
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={zapOut}
                        onChange={(e) => setZapOut(e.target.checked)}
                      />
                      {uiText(
                        `Zap Out → converter para ${saleName} pela Jupiter`,
                      )}
                    </label>
                  )}
                <div className="notice amber">
                  <Warning size={20} />
                  <span>
                    {uiText(
                      "Retira a liquidez, coleta taxas e encerra a posição.",
                    )}{" "}
                    {zapOut && afterAction !== "reposition"
                      ? signingMode === "external"
                        ? uiText(
                            `Converte para ${saleName} na mesma transação.`,
                          )
                        : uiText(
                            `Converte os ativos desta posição para ${saleName}, em uma ou mais etapas.`,
                          )
                      : afterAction === "reposition"
                        ? uiText("Depois, assine a nova posição.")
                        : uiText("Tokens ficam na carteira.")}
                  </span>
                </div>
                {zapOut && !config.jupiterConfigured && (
                  <div className="error-banner">
                    {uiText("Chave Jupiter necessária para o Zap Out.")}
                  </div>
                )}
                {zapOut && afterAction !== "reposition" && (
                  <ZapOutLimitFields
                    dollar={selectedPosition?.quote === "USDC"}
                    impact={zapMaxImpact}
                    minimum={zapMinSol}
                    onImpactChange={setZapMaxImpact}
                    onMinimumChange={setZapMinSol}
                  />
                )}
              </>
            )}
          </>
        )}
    </>
  );
}

/** Which bins "Retirar" takes: all of them, only those above the price
 * (just the X token) or only those below (just the Y token). */
function RemovePartPicker({
  position,
  part,
  setPart,
}: {
  position: Position;
  part: RemovePart;
  setPart: Dispatch<SetStateAction<RemovePart>>;
}) {
  const inverted = tokenIsInverted(position.pool);
  const options: { value: RemovePart; label: string }[] = [
    { value: "all", label: "Toda a faixa" },
    // Bins above the active one hold only X, those below only Y. In a pool
    // with SOL as X the token's price reads inverted: no "above/below" there.
    {
      value: "above",
      label: `Só ${position.pool.x.symbol}${inverted ? "" : " (acima do preço)"}`,
    },
    {
      value: "below",
      label: `Só ${position.pool.y.symbol}${inverted ? "" : " (abaixo do preço)"}`,
    },
  ];
  const range = removePartRange(position, part);
  return (
    <div className="field-label">
      {uiText("Parte da faixa")}
      <div
        className="segmented remove-part"
        role="group"
        aria-label={uiText("Parte da faixa")}
      >
        {options.map((o) => {
          const empty =
            o.value !== "all" && !removePartRange(position, o.value);
          return (
            <button
              key={o.value}
              type="button"
              className={part === o.value ? "active" : ""}
              aria-pressed={part === o.value}
              disabled={empty}
              title={empty ? uiText("Nenhum bin deste lado agora.") : undefined}
              onClick={() => setPart(o.value)}
            >
              {uiText(o.label)}
            </button>
          );
        })}
      </div>
      {part !== "all" && range && (
        <small className="muted">
          {uiText("Bins")} {uiText(range.from)} {uiText("a")} {uiText(range.to)}{" "}
          {uiText("de")} {uiText(position.minBin)} {uiText("a")}{" "}
          {uiText(position.maxBin)}
          {uiText(": o resto da faixa e o bin do preço ficam como estão.")}
        </small>
      )}
    </div>
  );
}
