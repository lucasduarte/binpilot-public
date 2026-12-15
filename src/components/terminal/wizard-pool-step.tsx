"use client";
import { uiText } from "@/lib/i18n";
import {
  MagnifyingGlass,
  Check,
  ArrowClockwise,
  CaretRight,
} from "@phosphor-icons/react";
import { PositionReshape } from "../position-reshape";
import {
  AutoGridDualChoice,
  AutoGridDualOpening,
} from "../auto-grid-dual-opening";
import { AutoGridDualResult } from "../auto-grid-dual-result";
import { compactUsd } from "@/lib/display-format";
import { poolVolume } from "@/lib/pool-volume";
import { TransferHookRiskNotice } from "../transfer-hook-risk";
import { TokenPair } from "../token-avatar";
import { number } from "./terminal-helpers";
import type { AutoGridSettings } from "@/lib/auto-grid-policy";
import type { Action, Operation, Pool, Position, Strategy } from "@/lib/types";
import type { useAutoGridDual } from "../auto-grid-dual-poll";
import type { DualLinkPreset } from "@/lib/auto-grid-dual-link";
import type { DualForm } from "@/lib/auto-grid-dual-view";
import type { DualOpeningResult } from "@/lib/auto-grid-dual-result-view";
import type { LastOpening } from "../last-opening";
import type { Dispatch, SetStateAction } from "react";
import type { ScannerFilterReason } from "@/lib/scanner-filters";

/** The wizard's first screen (choose a pool), the reshape form, the Auto
 * Grid notices and the Auto Grid dual offer. */
export function WizardPoolStep({
  autoGrid,
  busy,
  choosePool,
  currentOp,
  dual,
  dualActive,
  dualLink,
  dualMode,
  dualOffer,
  dualRestore,
  dualShown,
  gridFitNotice,
  gridNotice,
  hidden,
  hookAcknowledged,
  hookPending,
  hookSymbols,
  lastOpening,
  poolList,
  poolsLoading,
  query,
  refresh,
  repeatLastOpening,
  reshapeMode,
  searchError,
  selected,
  selectedPosition,
  setBusy,
  setDualMode,
  setDualRestore,
  setDualResult,
  setHookDialog,
  setQuery,
  setReshapeMode,
  setStep,
  setStrategy,
  step,
  strategy,
  wizard,
  wizardHidden,
}: {
  autoGrid: AutoGridSettings | null;
  busy: boolean;
  choosePool: (pool: Pool) => Promise<void>;
  currentOp: Operation | null;
  dual: ReturnType<typeof useAutoGridDual>;
  dualActive: boolean;
  dualLink: DualLinkPreset | null;
  dualMode: boolean;
  dualOffer: boolean;
  dualRestore: DualForm | undefined;
  dualShown: DualOpeningResult | null;
  gridFitNotice: string;
  gridNotice: string;
  hidden: boolean;
  hookAcknowledged: boolean;
  hookPending: boolean;
  hookSymbols: string[];
  lastOpening: LastOpening | undefined;
  openWizard: (
    action: Action,
    pool?: Pool | undefined,
    position?: Position | undefined,
    follow?: "reposition" | "sell" | null | undefined,
  ) => boolean;
  poolList: Pool[];
  poolsLoading: boolean;
  query: string;
  refresh: () => Promise<void>;
  repeatLastOpening: () => Promise<void>;
  reshapeMode: "full" | "blocks";
  searchError: string;
  selected: Pool | null;
  selectedPosition: Position | null;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setDualMode: Dispatch<SetStateAction<boolean>>;
  setDualRestore: Dispatch<SetStateAction<DualForm | undefined>>;
  setDualResult: Dispatch<SetStateAction<DualOpeningResult | null>>;
  setHookDialog: Dispatch<SetStateAction<boolean>>;
  setQuery: Dispatch<SetStateAction<string>>;
  setReshapeMode: Dispatch<SetStateAction<"full" | "blocks">>;
  setStep: Dispatch<SetStateAction<number>>;
  setStrategy: Dispatch<SetStateAction<Strategy>>;
  step: number;
  strategy: Strategy;
  wizard: Action | null;
  wizardHidden: { pool: Pool; reasons: ScannerFilterReason[] }[];
}) {
  return (
    <>
      {!currentOp && wizard === "open" && step === 0 && (
        <>
          <h3>{uiText("Escolha uma pool")}</h3>
          {lastOpening && (
            <button
              type="button"
              className="button wizard-repeat"
              disabled={busy}
              onClick={() => void repeatLastOpening()}
            >
              <ArrowClockwise size={16} /> {uiText("Repetir última abertura")}
              <small>{lastOpening.name}</small>
            </button>
          )}
          <label className="search-field">
            <MagnifyingGlass size={18} />
            <input
              autoFocus
              placeholder={uiText("Mint, pool ou nome do token")}
              aria-label={uiText("Buscar pool no assistente")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className="pool-choices">
            {poolList.map((p) => (
              <button
                key={p.address}
                className={
                  selected?.address === p.address
                    ? "pool-choice selected"
                    : "pool-choice"
                }
                onClick={() => void choosePool(p)}
              >
                <TokenPair pool={p} />
                <span>
                  <strong>{p.name}</strong>
                  <small>
                    {uiText("bs")}
                    {p.binStep} {uiText("· taxa")} {number(p.fee)}
                    {uiText("% · TVL")} {uiText(compactUsd(p.tvl))}
                  </small>
                </span>
                <span className="pool-volume">
                  {/* A missing 24h window is "—", not $0. */}
                  {uiText(compactUsd(poolVolume(p, "24h")))}
                  <small>{uiText("volume 24h")}</small>
                </span>
                {selected?.address === p.address ? (
                  <Check size={20} />
                ) : (
                  <CaretRight size={17} />
                )}
              </button>
            ))}
            {wizardHidden.length > 0 && (
              <small className="muted pool-choices-note">
                {uiText(
                  "Fora dos filtros do scanner, mostradas porque você buscou:",
                )}
              </small>
            )}
            {wizardHidden.map(({ pool: p, reasons }) => (
              <button
                key={p.address}
                className={
                  selected?.address === p.address
                    ? "pool-choice selected"
                    : "pool-choice"
                }
                onClick={() => void choosePool(p)}
              >
                <TokenPair pool={p} />
                <span>
                  <strong>{p.name}</strong>
                  <small>
                    {uiText("bs")}
                    {p.binStep} {uiText("· taxa")} {number(p.fee)}
                    {uiText("% · TVL")} {uiText(compactUsd(p.tvl))}
                  </small>
                  {reasons.length > 0 && (
                    <small className="amber-text">
                      {uiText(reasons.map((reason) => reason.text).join(" · "))}
                    </small>
                  )}
                </span>
                <span className="pool-volume">
                  {uiText(compactUsd(poolVolume(p, "24h")))}
                  <small>{uiText("volume 24h")}</small>
                </span>
                {selected?.address === p.address ? (
                  <Check size={20} />
                ) : (
                  <CaretRight size={17} />
                )}
              </button>
            ))}
            {query.trim() &&
              !poolsLoading &&
              !searchError &&
              poolList.length === 0 &&
              wizardHidden.length === 0 && (
                <small className="muted">
                  {uiText("Nenhuma pool da Meteora para essa busca.")}
                </small>
              )}
          </div>
          {searchError && (
            <div className="error-banner">{uiText(searchError)}</div>
          )}
          {/* No "Criar pool": the first position of a new pool always creates
              its bin arrays, whose rent never comes back, and the owner's
              rule is never to create one (bin-array-rule.ts). */}
        </>
      )}
      {!currentOp && wizard === "reshape" && selectedPosition && (
        <PositionReshape
          position={selectedPosition}
          strategy={strategy}
          onStrategy={setStrategy}
          mode={reshapeMode}
          onMode={setReshapeMode}
          hidden={hidden}
        />
      )}
      {!currentOp &&
        wizard === "open" &&
        step >= 1 &&
        step <= 3 &&
        gridNotice && (
          <div className="notice" role="status">
            {uiText(gridNotice)}
          </div>
        )}
      {!currentOp &&
        wizard === "open" &&
        step === 3 &&
        autoGrid &&
        gridFitNotice && (
          <div className="notice" role="status">
            {uiText(gridFitNotice)}
          </div>
        )}
      {dualShown && selected && (
        <AutoGridDualResult
          pool={selected}
          result={dualShown}
          hidden={hidden}
        />
      )}
      {dualOffer && selected && (
        <>
          <AutoGridDualChoice
            checked={dualMode}
            onChange={(on) => {
              setDualMode(on);
              setDualRestore(undefined);
            }}
            disabled={busy}
            pool={selected}
          />
          {dualActive && (
            <AutoGridDualOpening
              pool={selected}
              link={dualLink?.pool === selected.address ? dualLink : undefined}
              hidden={hidden}
              hookNotice={
                <TransferHookRiskNotice
                  symbols={hookSymbols}
                  acknowledged={hookAcknowledged}
                  onRead={() => setHookDialog(true)}
                />
              }
              hookPending={hookPending}
              acceptHookRisk={hookAcknowledged}
              onBusy={setBusy}
              restore={dualRestore}
              onResult={(result) => {
                // The wizard goes on to Execução with the engine's
                // answer; a refused opening keeps its form to fix.
                setDualResult(result);
                setDualRestore(undefined);
                setStep(4);
                if (result.phase !== "refused") {
                  void refresh();
                  dual.refresh();
                }
              }}
            />
          )}
        </>
      )}
    </>
  );
}
