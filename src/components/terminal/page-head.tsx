"use client";
import { uiText } from "@/lib/i18n";
import { panelGridWording } from "../auto-grid-wording";
import { PageTabs } from "../page-tabs";
import { Wallet, Plus, X, Warning } from "@phosphor-icons/react";
import { RpcCreditsBanner } from "../rpc-credits";
import { AutomationPauseBanner } from "../automation-safety";
import { time } from "./terminal-helpers";
import type { TerminalGroup, TerminalTab } from "@/lib/terminal-routes";
import type { Action, Pool, Position } from "@/lib/types";
import type { Dispatch, SetStateAction } from "react";

/** The top of every page: the wallet notice, the RPC and pause banners, the
 * error, the page heading and its tabs. The page's refresh is in the top
 * bar (terminal-topbar.tsx), always in view. */
export function PageHead({
  account,
  error,
  group,
  openWizard,
  setError,
  setTab,
  setWalletDialog,
  signedOut,
  smartUnread,
  tab,
  updated,
  vaultAddress,
  watchedWallet,
  wizard,
}: {
  account: { address: string } | null;
  error: string;
  group: TerminalGroup | undefined;
  openWizard: (
    action: Action,
    pool?: Pool | undefined,
    position?: Position | undefined,
    follow?: "reposition" | "sell" | null | undefined,
  ) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  setTab: (next: TerminalTab) => void;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  signedOut: { text: string; action: string; tone: "info" | "warn" } | null;
  smartUnread: number;
  tab: TerminalTab;
  updated: string;
  vaultAddress: string;
  watchedWallet: string;
  wizard: Action | null;
}) {
  return (
    <>
      {!account && !watchedWallet && tab !== "wallets" && (
        <div className="notice">
          <Wallet size={18} />
          <span>
            {watchedWallet
              ? uiText("Somente leitura.")
              : vaultAddress
                ? uiText(signedOut?.text)
                : uiText("Nenhuma carteira.")}
          </span>
          <button onClick={() => setWalletDialog(true)}>
            {vaultAddress
              ? uiText(signedOut?.action)
              : uiText("Conectar carteira")}
          </button>
        </div>
      )}
      <RpcCreditsBanner
        onOpen={tab === "services" ? undefined : () => setTab("services")}
      />
      <AutomationPauseBanner
        wallet={account?.address}
        onManage={tab === "services" ? undefined : () => setTab("services")}
        suppressed={tab === "services" && !!account}
      />
      {error && !wizard && (
        <div className="error-banner" role="alert">
          <Warning size={18} />
          <span>{uiText(panelGridWording(error))}</span>
          <button
            aria-label={uiText("Fechar aviso")}
            onClick={() => setError("")}
          >
            <X size={16} />
          </button>
        </div>
      )}
      <div className="page-heading">
        <div>
          <h1>{uiText(group?.label ?? "Alertas")}</h1>
        </div>
        <div className="page-actions">
          {/* The Scanner has its own refresh; with no wallet nothing loads,
              so no "Carregando…" that never ends. */}
          {tab !== "scanner" && (updated || account || watchedWallet) && (
            <span className="last-update">
              {updated
                ? uiText(`Atualizado ${time(updated)}`)
                : uiText("Carregando…")}
            </span>
          )}
          {group?.label !== "Sistema" && tab !== "wallets" && (
            <button
              className="button primary"
              onClick={() => openWizard("open")}
            >
              <Plus size={15} weight="bold" />
              {uiText("Nova posição")}
            </button>
          )}
        </div>
      </div>
      {group && (
        <PageTabs group={group} active={tab} badges={{ smart: smartUnread }} />
      )}
    </>
  );
}
