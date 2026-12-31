"use client";
import { useMemo } from "react";
import type { Operation, WalletClosedPosition } from "@/lib/types";
import { pnlShareModel } from "@/lib/pnl-share-card";
import { operationStory, walletStory } from "@/lib/position-story";
import { CyclePnlDetails } from "./pnl-accounting";
import { ClosedPositionCard } from "./closed-position-card";
import { ClosedStory } from "./closed-story";
import { ClosedResultSource } from "./result-source";

/** A position closed by the terminal (operation with a reconciled ledger).
 * With the wallet's `operations`, its story too. */
export function ClosedPnlCard({
  operation: op,
  operations,
  hidden,
  onDetails,
  onShare,
  onCopy,
}: {
  operation: Operation;
  operations?: Operation[];
  hidden: boolean;
  onDetails?: () => void;
  onShare?: () => void;
  onCopy?: (address: string) => void;
}) {
  const pnl = op.closedPnl;
  const stats = pnlShareModel(op, []);
  const tokenX = typeof op.details.tokenX === "string" ? op.details.tokenX : "";
  const tokenY = typeof op.details.tokenY === "string" ? op.details.tokenY : "";
  const fallbackName = String(
    op.details.name ||
      (op.input.pool
        ? `${op.input.pool.slice(0, 5)}…${op.input.pool.slice(-5)}`
        : "Posição"),
  );
  const story = useMemo(
    () => operations && operationStory(op, operations),
    [op, operations],
  );
  return (
    <ClosedPositionCard
      tokens={
        tokenX && tokenY
          ? {
              x: { mint: tokenX, symbol: op.details.symbolX },
              y: { mint: tokenY, symbol: op.details.symbolY },
            }
          : undefined
      }
      fallbackName={fallbackName}
      position={op.input.position}
      pnl={pnl}
      bins={stats.bins}
      hidden={hidden}
      devnet={op.network === "devnet"}
      notes={
        pnl?.status === "ready"
          ? []
          : [pnl?.reason || "Aguardando histórico da Meteora."]
      }
      onCopy={onCopy}
      onShare={onShare}
      onDetails={onDetails}
    >
      <ClosedResultSource pnl={pnl} cycle={op.cyclePnl} hidden={hidden} />
      {story && <ClosedStory story={story} pnl={pnl} hidden={hidden} />}
      <CyclePnlDetails pnl={op.cyclePnl} hidden={hidden} />
    </ClosedPositionCard>
  );
}

/** A position from the wallet's indexed Meteora history (any closer). */
export function WalletClosedCard({
  position: p,
  operations,
  hidden,
  titleMode = "pair",
  external = false,
  onCopy,
  onShare,
  onEvents,
}: {
  position: WalletClosedPosition;
  /** The wallet's own operations: only then is its story offered. */
  operations?: Operation[];
  hidden: boolean;
  titleMode?: "pair" | "position";
  external?: boolean;
  onCopy?: (address: string) => void;
  onShare?: () => void;
  onEvents?: () => void;
}) {
  const story = useMemo(
    () => operations && walletStory(p, operations),
    [p, operations],
  );
  return (
    <ClosedPositionCard
      tokens={{
        x: { mint: p.pool.tokenX, symbol: p.pool.symbolX },
        y: { mint: p.pool.tokenY, symbol: p.pool.symbolY },
      }}
      fallbackName={p.pool.name}
      position={p.address}
      pnl={p.pnl}
      hidden={hidden}
      titleMode={titleMode}
      external={external}
      notes={p.pnl.reason ? [p.pnl.reason] : []}
      ariaLabel={`Posição encerrada ${p.pool.name} ${p.address}`}
      onCopy={onCopy}
      onShare={onShare}
      onDetails={onEvents}
      detailsLabel="Movimentações"
    >
      {operations && <ClosedResultSource pnl={p.pnl} hidden={hidden} />}
      {story && <ClosedStory story={story} pnl={p.pnl} hidden={hidden} />}
    </ClosedPositionCard>
  );
}
