"use client";
import { uiText } from "@/lib/i18n";
import { X, Check, Warning } from "@phosphor-icons/react";
import { SmartWalletToasts } from "../smart-wallets";
import { TransactionDockCard, TransactionTray } from "../transaction-dock";
import { ProtectionDock } from "../protection-dock";
import { FloatingMonitors } from "../floating-monitors";
import type { SmartCopyTarget } from "../smart-wallets";
import type { Operation, Pool, Position, ServicesSnapshot } from "@/lib/types";
import type { ExecutionActivity } from "@/lib/execution-feedback";
import type { TransactionNotice } from "@/lib/transaction-notices";
import type { Poll } from "../shared-poll";
import type { TerminalTab } from "@/lib/terminal-routes";
import type { Dispatch, SetStateAction } from "react";
import type { SmartWalletsView } from "@/lib/smart-wallet-view";

/** A toast that says something did not happen wears no check mark. */
export const toastFailed = (text: string) => /^(?:Não |Falha)/.test(text);

/** The floating monitors (transactions tray, TP/SL dock) and the bottom
 * notices (smart wallet toasts, the panel's toast). */
export function TerminalDocks({
  account,
  busy,
  copySmart,
  currentOp,
  executionActivity,
  executionConnectionError,
  hidden,
  operations,
  poolList,
  positions,
  resume,
  retryReshapeBuild,
  retrySlippage,
  servicesPoll,
  setTab,
  setToast,
  setTransactionNotices,
  silentOperations,
  smartPoll,
  toast,
  transactionNotices,
  vaultAddress,
}: {
  account: { address: string } | null;
  busy: boolean;
  copySmart: (target: SmartCopyTarget) => Promise<void>;
  currentOp: Operation | null;
  executionActivity: ExecutionActivity | null;
  executionConnectionError: boolean;
  hidden: boolean;
  operations: Operation[];
  poolList: Pool[];
  positions: Position[];
  resume: (op: Operation) => void;
  retryReshapeBuild: (
    notice: TransactionNotice,
    options?: { blocks?: boolean | undefined },
  ) => Promise<void>;
  retrySlippage: (
    source: Operation,
    noticeKey: string,
    slippageBps: number,
  ) => Promise<void>;
  servicesPoll: Poll<ServicesSnapshot>;
  setTab: (next: TerminalTab) => void;
  setToast: Dispatch<SetStateAction<string>>;
  setTransactionNotices: Dispatch<SetStateAction<TransactionNotice[]>>;
  /** Operations nobody answers about, by when they were last heard of. */
  silentOperations: ReadonlyMap<string, number>;
  smartPoll: Poll<SmartWalletsView>;
  toast: string;
  transactionNotices: TransactionNotice[];
  vaultAddress: string;
}) {
  return (
    <>
      <FloatingMonitors>
        {!!transactionNotices.filter(
          (notice) => notice.wallet === account?.address,
        ).length && (
          <TransactionTray
            items={transactionNotices
              .filter((notice) => notice.wallet === account?.address)
              .map((notice) => {
                const operation =
                  operations.find((op) => op.id === notice.operationId) ||
                  (currentOp?.id === notice.operationId
                    ? currentOp
                    : undefined);
                const activity =
                  executionActivity &&
                  (notice.operationId
                    ? executionActivity.operationId === notice.operationId
                    : !executionActivity.operationId && !notice.error)
                    ? executionActivity
                    : undefined;
                return {
                  notice,
                  operation: operation || undefined,
                  activity,
                };
              })}
            onDismissSettled={(keys) =>
              setTransactionNotices((items) =>
                items.filter((item) => !keys.includes(item.key)),
              )
            }
            renderCard={({ notice, operation, activity }, compact) => (
              <TransactionDockCard
                compact={compact}
                hidden={hidden}
                notice={notice}
                operation={operation}
                activity={activity}
                connectionError={
                  currentOp?.id === notice.operationId &&
                  executionConnectionError
                }
                silentSince={
                  notice.operationId
                    ? silentOperations.get(notice.operationId)
                    : undefined
                }
                onDetails={() => {
                  if (operation) resume(operation);
                }}
                retryDisabled={busy}
                onRetryBuild={() => void retryReshapeBuild(notice)}
                onRetryBlocks={() =>
                  void retryReshapeBuild(notice, { blocks: true })
                }
                reshapeTokens={(() => {
                  const target = positions.find(
                    (p) => p.address === notice.retryInput?.position,
                  );
                  return target ? [target.pool.x, target.pool.y] : undefined;
                })()}
                onRetrySlippage={(bps) => {
                  if (operation) void retrySlippage(operation, notice.key, bps);
                }}
                onDismiss={() =>
                  setTransactionNotices((items) =>
                    items.filter((item) => item.key !== notice.key),
                  )
                }
              />
            )}
          />
        )}
        <ProtectionDock
          services={servicesPoll}
          wallet={account?.address || vaultAddress || "guest"}
          pools={[...poolList, ...positions.map((p) => p.pool)]}
          positions={account ? positions : []}
          hidden={hidden}
          onManage={() => setTab("services")}
        />
      </FloatingMonitors>
      {/* One column at the bottom center: the smart wallets' toasts over
          the panel's own toast (docks.css .bottom-notices). */}
      <div className="bottom-notices">
        <SmartWalletToasts
          poll={smartPoll}
          hidden={hidden}
          onCopy={copySmart}
          onOpenTab={() => setTab("smart")}
        />
        {toast && (
          <div
            className={`toast${toastFailed(toast) ? " is-failed" : ""}`}
            role="status"
          >
            {toastFailed(toast) ? <Warning size={18} /> : <Check size={18} />}
            <span>{uiText(toast)}</span>
            <button
              aria-label={uiText("Fechar notificação")}
              onClick={() => setToast("")}
            >
              <X size={15} />
            </button>
          </div>
        )}
      </div>
    </>
  );
}
