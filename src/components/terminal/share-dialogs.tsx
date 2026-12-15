"use client";
import { ClosedPnlListDialog } from "../closed-pnl-list-dialog";
import { NO_OPS, PnlShareDialog } from "../pnl-share-dialog";
import type { ClosedPnlRow } from "@/lib/blue-chip-closed-rows";
import type { Operation, Position } from "@/lib/types";
import type { Dispatch, SetStateAction } from "react";
import type { PnlShareModel } from "@/lib/pnl-share-card";

/** The PnL fechadas box and the PnL share dialogs (operation, model,
 * position). */
export function ShareDialogs({
  closeShare,
  closedListWorld,
  closedPnlError,
  closedPnlLoading,
  closedSolRows,
  closedUsdRows,
  hidden,
  operations,
  setClosedListWorld,
  shareModel,
  shareOp,
  sharePosition,
}: {
  closeShare: () => void;
  closedListWorld: "SOL" | "USDC" | null;
  closedPnlError: string;
  closedPnlLoading: boolean;
  closedSolRows: ClosedPnlRow[];
  closedUsdRows: ClosedPnlRow[];
  hidden: boolean;
  operations: Operation[];
  setClosedListWorld: Dispatch<SetStateAction<"SOL" | "USDC" | null>>;
  shareModel: PnlShareModel | null;
  shareOp: Operation | null;
  sharePosition: { position: Position; observedAt: string } | null;
}) {
  return (
    <>
      {closedListWorld && (
        <ClosedPnlListDialog
          world={closedListWorld}
          rows={closedListWorld === "SOL" ? closedSolRows : closedUsdRows}
          hidden={hidden}
          onClose={() => setClosedListWorld(null)}
        />
      )}
      {shareOp && (
        <PnlShareDialog
          loading={closedPnlLoading}
          loadError={closedPnlError}
          operation={operations.find((op) => op.id === shareOp.id) || shareOp}
          operations={operations}
          hidden={hidden}
          onClose={closeShare}
        />
      )}
      {shareModel && (
        <PnlShareDialog
          shareModel={shareModel}
          operations={NO_OPS}
          hidden={hidden}
          onClose={closeShare}
        />
      )}
      {sharePosition && (
        <PnlShareDialog
          position={sharePosition.position}
          observedAt={sharePosition.observedAt}
          operations={operations}
          hidden={hidden}
          onClose={closeShare}
        />
      )}
    </>
  );
}
