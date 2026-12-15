"use client";
import { FastReshapeSettings } from "../fast-reshape-settings";
import { FAST_RESHAPE_STORAGE_KEY } from "@/lib/fast-reshape";
import { ReauthDialog } from "../engine-status";
import { ZapInDialog } from "../zap-in-dialog";
import { TransferHookRiskDialog } from "../transfer-hook-risk";
import { ZAP_IN_STORAGE_KEY } from "@/lib/zap-in";
import type { Pool, ServerVaultStatus } from "@/lib/types";
import type { FastReshapePreset } from "@/lib/fast-reshape";
import type { Dispatch, SetStateAction } from "react";
import type { ZapInPreset } from "@/lib/zap-in";

/** The password check, the transfer-hook risk notice, Zap In and the Fast
 * reshape preset. */
export function ActionDialogs({
  applyVaultStatus,
  busy,
  fastReshapePreset,
  fastReshapeSettings,
  hookDialog,
  hookKey,
  hookReview,
  hookSymbols,
  notify,
  reauth,
  setFastReshapePreset,
  setFastReshapeSettings,
  setHookAck,
  setHookDialog,
  setReauth,
  setZapInPool,
  setZapInPreset,
  signingMode,
  zapIn,
  zapInPool,
  zapInPreset,
}: {
  applyVaultStatus: (status: ServerVaultStatus) => void;
  busy: boolean;
  fastReshapePreset: FastReshapePreset | null;
  fastReshapeSettings: boolean;
  hookDialog: boolean;
  hookKey: string;
  hookReview: boolean;
  hookSymbols: string[];
  notify: (text: string) => void;
  reauth: { message: string; resolve: (ok: boolean) => void } | null;
  setFastReshapePreset: Dispatch<SetStateAction<FastReshapePreset | null>>;
  setFastReshapeSettings: Dispatch<SetStateAction<boolean>>;
  setHookAck: Dispatch<SetStateAction<string | null>>;
  setHookDialog: Dispatch<SetStateAction<boolean>>;
  setReauth: Dispatch<
    SetStateAction<{ message: string; resolve: (ok: boolean) => void } | null>
  >;
  setZapInPool: Dispatch<SetStateAction<Pool | null>>;
  setZapInPreset: Dispatch<SetStateAction<ZapInPreset | null>>;
  signingMode: "vault" | "external";
  zapIn: (
    pool: Pool,
    amountSol: string,
    widthPercent: number,
    hookAccepted?: boolean | undefined,
  ) => Promise<void>;
  zapInPool: Pool | null;
  zapInPreset: ZapInPreset | null;
}) {
  return (
    <>
      {reauth && (
        <ReauthDialog
          message={reauth.message}
          onDone={(ok, status) => {
            if (status) applyVaultStatus(status);
            reauth.resolve(ok);
            setReauth(null);
          }}
        />
      )}
      {hookDialog && hookSymbols.length > 0 && hookReview && (
        <TransferHookRiskDialog
          symbols={hookSymbols}
          onAccept={() => {
            setHookAck(hookKey);
            setHookDialog(false);
          }}
          onClose={() => setHookDialog(false)}
        />
      )}
      {zapInPool && (
        <ZapInDialog
          pool={zapInPool}
          preset={zapInPreset}
          canFollow={signingMode === "vault"}
          busy={busy}
          onClose={() => setZapInPool(null)}
          onSavePreset={(preset) => {
            localStorage.setItem(ZAP_IN_STORAGE_KEY, JSON.stringify(preset));
            setZapInPreset(preset);
          }}
          onConfirm={(amount, width, hookAccepted) =>
            void zapIn(zapInPool, amount, width, hookAccepted)
          }
        />
      )}
      {fastReshapeSettings && (
        <FastReshapeSettings
          preset={fastReshapePreset}
          onClose={() => setFastReshapeSettings(false)}
          onSave={(preset) => {
            localStorage.setItem(
              FAST_RESHAPE_STORAGE_KEY,
              JSON.stringify(preset),
            );
            setFastReshapePreset(preset);
            setFastReshapeSettings(false);
            notify("Preset de Fast reshape salvo.");
          }}
        />
      )}
    </>
  );
}
