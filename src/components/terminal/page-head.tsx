"use client";
import { uiText } from "@/lib/i18n";
import { panelGridWording } from "../auto-grid-wording";
import { PageTabs } from "../page-tabs";
import { Wallet, Plus, X, Warning } from "@phosphor-icons/react";
import { RpcCreditsBanner } from "../rpc-credits";
import { AutomationPauseBanner } from "../automation-safety";
import { DataAge, useAgeKind } from "../data-age";
import { PORTFOLIO_STALE_MS } from "@/lib/portfolio-sync";
import type { ReadState } from "@/lib/data-age";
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
  read,
  setError,
  setTab,
  setWalletDialog,
  signedOut,
  smartUnread,
  tab,
  vaultAddress,
  vaultAsked,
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
  /** The positions' read: its age is said beside the page's title. */
  read: ReadState;
  setError: Dispatch<SetStateAction<string>>;
  setTab: (next: TerminalTab) => void;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  signedOut: { text: string; action: string; tone: "info" | "warn" } | null;
  smartUnread: number;
  tab: TerminalTab;
  vaultAddress: string;
  /** The vault was asked for: before, nothing is said of there being none. */
  vaultAsked: boolean;
  watchedWallet: string;
  wizard: Action | null;
}) {
  const aged = useAgeKind(read, PORTFOLIO_STALE_MS);
  // Only where the positions are what is on screen: every other page says the
  // time of its own data. With no wallet there is no portfolio reading.
  const ageShown =
    ["board", "alerts"].includes(tab) && !!(account || watchedWallet);
  return (
    <>
      {!account && !watchedWallet && tab !== "wallets" && !vaultAsked && (
        <div className="notice">
          <Wallet size={18} />
          <span role="status">{uiText("Consultando a carteira…")}</span>
        </div>
      )}
      {!account && !watchedWallet && tab !== "wallets" && vaultAsked && (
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
          {ageShown && (
            <DataAge
              read={read}
              staleMs={PORTFOLIO_STALE_MS}
              every="30 s"
              className="last-update"
            />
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
      {/* Why, in words: the time alone does not say what to do about it. Not
          twice, when the banner above says it already. */}
      {ageShown && aged === "stuck" && read.failed && read.failed !== error && (
        <p className="data-age-reason">{uiText(read.failed)}</p>
      )}
      {group && (
        <PageTabs group={group} active={tab} badges={{ smart: smartUnread }} />
      )}
    </>
  );
}
