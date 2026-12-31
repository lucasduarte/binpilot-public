"use client";
import { uiText } from "@/lib/i18n";
import { Wallet, CaretDown } from "@phosphor-icons/react";
import { WalletWatch } from "../wallet-watch";
import { SmartWallets } from "../smart-wallets";
import { short } from "./terminal-helpers";
import type { SmartCopyTarget } from "../smart-wallets";
import type { SmartPool, SmartWalletsView } from "@/lib/smart-wallet-view";
import type { Dispatch, SetStateAction } from "react";
import type { Poll } from "../shared-poll";
import type { TerminalTab } from "@/lib/terminal-routes";
import type { Operation, WatchedWallet } from "@/lib/types";

/** Carteiras (watch a wallet, the watched wallets) and Smart wallets. */
export function WalletPages({
  account,
  config,
  copySmart,
  hidden,
  monitoredAddress,
  notify,
  onShareOperation,
  openSmartPool,
  operations,
  portfolioBusy,
  setWalletInput,
  setWatchedWallet,
  smartPoll,
  solUsd,
  tab,
  vaultAddress,
  walletInput,
  watchWallet,
  watchedWallet,
  walletFocus,
  onWalletFocused,
  onShownOnBoard,
  onSavedWallets,
}: {
  account: { address: string } | null;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  copySmart: (target: SmartCopyTarget) => Promise<void>;
  hidden: boolean;
  monitoredAddress: string;
  notify: (text: string) => void;
  /** Opens the card of a close this terminal made. */
  onShareOperation: (op: Operation) => void;
  openSmartPool: (pool: SmartPool) => Promise<void>;
  /** This terminal's operations (closes enriched). */
  operations: readonly Operation[];
  portfolioBusy: boolean;
  setWalletInput: Dispatch<SetStateAction<string>>;
  setWatchedWallet: Dispatch<SetStateAction<string>>;
  smartPoll: Poll<SmartWalletsView>;
  /** The panel's SOL price (US$). */
  solUsd?: number;
  tab: TerminalTab;
  vaultAddress: string;
  walletInput: string;
  watchWallet: () => void;
  watchedWallet: string;
  /** The header search's wallet, for Salvas. */
  walletFocus?: { address: string; at: number };
  /** Salvas used it: it is not applied again on the next visit. */
  onWalletFocused: () => void;
  /** Salvas just put a wallet on the Painel (outside-wallet.ts). */
  onShownOnBoard: () => void;
  /** The saved list as it is after a change made in Salvas. */
  onSavedWallets: (wallets: WatchedWallet[]) => void;
}) {
  return (
    <>
      {tab === "wallets" && !account && (
        <>
          <details className="watch-disclosure">
            <summary>
              <Wallet size={18} />{" "}
              {watchedWallet
                ? uiText(`Acompanhando ${short(watchedWallet)}`)
                : uiText("Acompanhar um endereço público")}
              <CaretDown size={16} />
            </summary>
            <form
              className="wallet-monitor panel"
              onSubmit={(e) => {
                e.preventDefault();
                watchWallet();
              }}
            >
              <div>
                <h2>{uiText("Acompanhar carteira")}</h2>
              </div>
              <label className="search-field">
                <Wallet size={19} />
                <input
                  aria-label={uiText("Endereço público da carteira")}
                  placeholder={uiText("Endereço da carteira Solana")}
                  value={walletInput}
                  onChange={(e) => setWalletInput(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <button
                className="button primary"
                type="submit"
                disabled={!walletInput.trim() || portfolioBusy}
              >
                {portfolioBusy ? uiText("Consultando…") : uiText("Acompanhar")}
              </button>
              {watchedWallet && (
                <button
                  className="text-button"
                  type="button"
                  onClick={() => {
                    setWatchedWallet("");
                    setWalletInput("");
                    localStorage.removeItem(
                      "binpilot-community:watched-wallet",
                    );
                  }}
                >
                  {uiText("Limpar")}
                </button>
              )}
            </form>
          </details>
        </>
      )}
      {tab === "smart" && (
        <SmartWallets
          poll={smartPoll}
          hidden={hidden}
          notify={notify}
          onCopy={copySmart}
          onOpenPool={openSmartPool}
        />
      )}
      {tab === "wallets" && (
        <WalletWatch
          hidden={hidden}
          network={config.network}
          seedAddress={monitoredAddress || vaultAddress}
          notify={notify}
          operations={operations}
          onShareOperation={onShareOperation}
          solUsd={solUsd}
          focus={walletFocus}
          onFocused={onWalletFocused}
          onShownOnBoard={onShownOnBoard}
          onSaved={onSavedWallets}
        />
      )}
    </>
  );
}
