"use client";

import { uiText } from "@/lib/i18n";
import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  ArrowClockwise,
  ArrowUpRight,
  ArrowSquareOut,
  ArrowsDownUp,
  DotsThree,
  HandCoins,
  ImageSquare,
  Gear,
  Ladder,
  Lightning,
  ListBullets,
  Minus,
  Plus,
  SignOut,
} from "@phosphor-icons/react";
import type { Action } from "@/lib/types";
import { useDismiss } from "./use-dismiss";

/** "…": a plain <details>, so Enter and Space open it from the keyboard and
 * its buttons follow in the Tab order. Picking one closes it; the wizard it
 * opens takes the focus. */
function MoreActions({
  name,
  children,
}: {
  name?: string;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback((keyboard: boolean) => {
    if (!menu.current) return;
    menu.current.open = false;
    if (keyboard) menu.current.querySelector("summary")?.focus();
  }, []);
  useDismiss(menu, open, close);
  return (
    <details
      ref={menu}
      className="position-more"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary
        className="button small"
        aria-label={
          name ? uiText(`Mais ações de ${name}`) : uiText("Mais ações")
        }
        title={uiText("Mais ações")}
      >
        <DotsThree size={16} weight="bold" aria-hidden="true" />
      </summary>
      <div
        className="position-more-list"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("button")) close(false);
        }}
      >
        {children}
      </div>
    </details>
  );
}

/** The card's buttons, on the right of its last row: Fast reshape, Zap Out,
 * the utility buttons (Card de PnL, Movimentações, Solscan) and "…", which
 * holds every other action. "Coletar" sits by the fees on the card, not here.
 * Only what works now is shown; "Seguir preço agora" is the exception,
 * because its disabled state is what says when it works. */
export function PositionActions({
  onAction,
  onZapOut,
  onClaimSell,
  onFastReshape,
  onConfigureFastReshape,
  fastReshapeLabel,
  fastReshapeDisabled = false,
  readOnly = false,
  canClaim,
  canReshape,
  canMoveRange = false,
  autoGrid = false,
  dollar = false,
  sell = false,
  name,
  utility,
  bandLocked = false,
  onNextFloor,
}: {
  onAction: (action: Action, reposition?: boolean) => void;
  onZapOut?: () => void;
  /** "Coletar + vender" (vault only: its sales are signed by the engine). */
  onClaimSell?: () => void;
  onFastReshape?: () => void;
  onConfigureFastReshape?: () => void;
  fastReshapeLabel?: string;
  fastReshapeDisabled?: boolean;
  readOnly?: boolean;
  canClaim: boolean;
  canReshape: boolean;
  canMoveRange?: boolean;
  /** An Auto Grid owns the range: no manual move is offered. */
  autoGrid?: boolean;
  dollar?: boolean;
  /** The dollar world's `sell` switch is on (usdc-flag.ts): the sale controls
   * of a dollar position are shown again, and they sell in USDC. */
  sell?: boolean;
  /** The pair, for the label of "…": a page has many cards. */
  name?: string;
  /** Card de PnL, Movimentações and Solscan (PositionUtilityActions), just
   * before "…". */
  utility?: ReactNode;
  /** An Auto Grid dual owns the band: the buttons that move or redistribute
   * it by hand are not offered (the engine refuses them). */
  bandLocked?: boolean;
  /** "Próximo andar" (next-floor-dialog.tsx): a SOL pool on the vault. */
  onNextFloor?: () => void;
}) {
  if (readOnly) return null;
  const fastReshape = !dollar && !bandLocked && !!onFastReshape && canReshape;
  return (
    <div
      className="position-action-bar"
      role="group"
      aria-label={uiText("Ações da posição")}
    >
      {fastReshape && (
        <div className="fast-reshape-actions">
          <button
            type="button"
            className="button small action-amber"
            disabled={fastReshapeDisabled}
            title={uiText(
              fastReshapeLabel || "Salvar preset padrão de redistribuição",
            )}
            onClick={onFastReshape}
          >
            <Lightning size={16} aria-hidden="true" /> {uiText("Fast reshape")}
          </button>
          {onConfigureFastReshape && (
            <button
              type="button"
              className="button small icon-action action-amber"
              aria-label={uiText("Configurar Fast reshape")}
              title={uiText(fastReshapeLabel || "Configurar Fast reshape")}
              onClick={onConfigureFastReshape}
            >
              <Gear size={16} />
            </button>
          )}
        </div>
      )}
      {(!dollar || sell) && onZapOut && (
        <button
          type="button"
          className="button small action-exit"
          title={uiText(
            `Encerrar e converter os ativos recebidos em ${dollar ? "USDC" : "SOL"}`,
          )}
          onClick={onZapOut}
        >
          <Lightning size={16} aria-hidden="true" /> {uiText("Zap Out →")}{" "}
          {dollar ? uiText("USDC") : uiText("SOL")}
        </button>
      )}
      {fastReshape && fastReshapeLabel && (
        <small className="fast-reshape-preset" title={uiText(fastReshapeLabel)}>
          <Lightning size={11} weight="fill" aria-hidden="true" />{" "}
          {uiText(fastReshapeLabel)}
        </small>
      )}
      {uiText(utility)}
      <MoreActions name={name}>
        <button
          type="button"
          className="button small"
          onClick={() => onAction("add")}
        >
          <Plus size={16} aria-hidden="true" /> {uiText("Adicionar")}
        </button>
        <button
          type="button"
          className="button small"
          onClick={() => onAction("remove")}
        >
          <Minus size={16} aria-hidden="true" /> {uiText("Retirar")}
        </button>
        {onNextFloor && (
          <button
            type="button"
            className="button small"
            title={uiText(
              "Abrir uma posição nova logo abaixo desta, continuando a forma dela",
            )}
            onClick={onNextFloor}
          >
            <Ladder size={16} aria-hidden="true" /> {uiText("Próximo andar")}
          </button>
        )}
        {canClaim && (!dollar || sell) && onClaimSell && (
          <button
            type="button"
            className="button small"
            title={
              dollar ? uiText("Coletar e vender o token em USDC") : undefined
            }
            onClick={onClaimSell}
          >
            <HandCoins size={16} aria-hidden="true" />{" "}
            {uiText("Coletar + vender")}
          </button>
        )}
        {!dollar && !bandLocked && canReshape && (
          <button
            type="button"
            className="button small"
            title={uiText(
              "Redistribuir os ativos mantendo a posição e a faixa",
            )}
            onClick={() => onAction("reshape")}
          >
            <ArrowsDownUp size={16} aria-hidden="true" />{" "}
            {uiText("Redistribuir")}
          </button>
        )}
        {!dollar && !bandLocked && (
          <button
            type="button"
            className="button small"
            onClick={() => onAction("close", true)}
          >
            <ArrowClockwise size={16} aria-hidden="true" />{" "}
            {uiText("Fechar e reabrir")}
          </button>
        )}
        {!dollar && !autoGrid && !bandLocked && (
          <button
            type="button"
            className="button small"
            disabled={!canMoveRange}
            title={
              canMoveRange
                ? uiText("Mover abaixo do preço atual mantendo somente SOL")
                : uiText(
                    "Exige liquidez somente em SOL, com o preço acima da faixa",
                  )
            }
            onClick={() => onAction("reposition")}
          >
            <ArrowUpRight size={16} aria-hidden="true" />{" "}
            {uiText("Seguir preço agora")}
          </button>
        )}
        <button
          type="button"
          className="button small action-exit"
          title={uiText("Retirar os ativos e encerrar a posição, sem swap")}
          onClick={() => onAction("close")}
        >
          <SignOut size={16} aria-hidden="true" /> {uiText("Encerrar")}
        </button>
      </MoreActions>
    </div>
  );
}

/** PnL card, history and explorer: shown on every card, watched ones too. */
export function PositionUtilityActions({
  onShare,
  onEvents,
  explorerUrl,
}: {
  onShare: () => void;
  onEvents?: () => void;
  explorerUrl: string;
}) {
  return (
    <div className="position-utility-actions">
      <button type="button" className="button small" onClick={onShare}>
        <ImageSquare size={16} aria-hidden="true" /> {uiText("Card de PnL")}
      </button>
      {onEvents && (
        <button
          type="button"
          className="button small icon-action"
          onClick={onEvents}
          aria-label={uiText("Movimentações")}
          title={uiText("Movimentações")}
        >
          <ListBullets size={16} aria-hidden="true" />
        </button>
      )}
      <a
        className="button small icon-action"
        href={explorerUrl}
        target="_blank"
        rel="noreferrer"
        aria-label={uiText("Abrir posição no Solscan")}
        title={uiText("Abrir posição no Solscan")}
      >
        <ArrowSquareOut size={16} aria-hidden="true" />
      </a>
    </div>
  );
}
