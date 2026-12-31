"use client";
import { LanguageSwitch } from "../language-switch";
import { uiText } from "@/lib/i18n";
import Link from "next/link";
import { terminalRoutes, terminalGroups } from "@/lib/terminal-routes";
import { AlertsBell } from "../alerts-bell";
import { DisplayMenu } from "../display-menu";
import {
  SquaresFour,
  MagnifyingGlass,
  ChartBar,
  Wallet,
  Stack,
  CaretDown,
  ArrowClockwise,
} from "@phosphor-icons/react";
import { EngineChip } from "../engine-status";
import { RpcLatencyChip } from "../rpc-latency-chip";
import { BrandMark } from "../terminal-presentation";
import { alertTime, number } from "./terminal-helpers";
import { useNow } from "../use-now";
import { ageKind, ageText, isAged, type ReadState } from "@/lib/data-age";
import { fuelText, type MoveFuel } from "@/lib/move-fuel";
import { PORTFOLIO_STALE_MS } from "@/lib/portfolio-sync";
import { PanelSearch } from "./panel-search";
import type { SearchHit } from "@/lib/panel-search";
import type {
  AlertPositionOf,
  useAlertsInbox,
  ViewAlertPosition,
} from "../use-alerts-inbox";
import type { useEngineStatus } from "../engine-status";
import type { TerminalGroup, TerminalTab } from "@/lib/terminal-routes";
import type { Dispatch, SetStateAction } from "react";

/** The panel's header: the brand, the tabs and five controls: the engine
 * (the network in its tooltip), Atualizar, Exibição (balances, SOL/US$,
 * width), the bell and the wallet. The network shows on its own only when
 * it needs attention: Devnet or the public RPC. Configurações is in the
 * Sistema tab. The page's refresh is here because the bar stays in view. */
export function TerminalTopbar({
  account,
  alertsInbox,
  busy,
  config,
  configRead = true,
  engine,
  group,
  hidden,
  portfolioRead,
  pageBusy = false,
  onRefresh,
  setHidden,
  setTab,
  setWalletDialog,
  smartUnread,
  vaultAddress,
  vaultEngineOpen,
  alertPosition,
  viewAlertPool,
  viewAlertPosition,
  walletSol,
  fuel,
  searchPositions,
  onSearchPick,
}: {
  account: { address: string } | null;
  alertsInbox: ReturnType<typeof useAlertsInbox>;
  busy: boolean;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  /** false: the engine has not said yet which RPC and network it uses. */
  configRead?: boolean;
  engine: ReturnType<typeof useEngineStatus>;
  group: TerminalGroup | undefined;
  hidden: boolean;
  /** The positions' read: its age is on the refresh button, which stays in
   * view (on a phone the page's own line scrolls away). */
  portfolioRead: ReadState;
  /** The open page's own reads are running (Resultado's history). */
  pageBusy?: boolean;
  /** Reads the open page again and says how it went. */
  onRefresh: () => void;
  setHidden: (next: boolean) => void;
  setTab: (next: TerminalTab) => void;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  smartUnread: number;
  vaultAddress: string;
  /** The engine holds the vault open: this browser only has to enter. */
  vaultEngineOpen: boolean;
  alertPosition: AlertPositionOf;
  viewAlertPool: (address: string) => void;
  viewAlertPosition: ViewAlertPosition;
  /** The wallet's SOL (undefined: not read yet), shown on its button. */
  walletSol?: number;
  /** How far that SOL goes in automatic moves (move-fuel.ts). */
  fuel?: MoveFuel;
  /** The header search: the open positions it finds, and where a hit goes. */
  searchPositions: Parameters<typeof PanelSearch>[0]["positions"];
  onSearchPick: (hit: SearchHit) => void;
}) {
  const network = `${config.network === "devnet" ? "Solana Devnet" : "Solana Mainnet"} · ${config.rpcConfigured ? "RPC próprio" : "RPC público"}`;
  const networkWarning = [
    configRead && config.network === "devnet" ? "Devnet" : "",
    !configRead || config.rpcConfigured ? "" : "RPC público",
  ]
    .filter(Boolean)
    .join(" · ");
  const now = useNow();
  const aged = isAged(ageKind(portfolioRead, now, PORTFOLIO_STALE_MS));
  const refreshing = !!portfolioRead.busy || pageBusy;
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <Link
          className="brand"
          href={terminalRoutes.board}
          aria-label={uiText("BinPilot · ir para o painel")}
        >
          <BrandMark />
          <span className="brand-word">{uiText("BinPilot")}</span>
        </Link>
        <nav className="primary-nav" aria-label={uiText("Navegação principal")}>
          {terminalGroups.map((g, index) => {
            const Icon = [
              SquaresFour,
              MagnifyingGlass,
              ChartBar,
              Wallet,
              Stack,
            ][index];
            return (
              <Link
                key={g.label}
                href={terminalRoutes[g.pages[0].tab]}
                className={group === g ? "nav-item active" : "nav-item"}
                aria-current={group === g ? "page" : undefined}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{uiText(g.label)}</span>
                {g.pages.some((p) => p.tab === "smart") && smartUnread > 0 && (
                  <i aria-label={uiText(`${smartUnread} movimentos novos`)}>
                    {uiText(smartUnread)}
                  </i>
                )}
              </Link>
            );
          })}
        </nav>
        <div className="header-actions">
          <LanguageSwitch />
          <PanelSearch positions={searchPositions} onPick={onSearchPick} />
          <EngineChip
            view={engine.view}
            network={configRead ? network : undefined}
            onOpen={() => setTab("services")}
          />
          <RpcLatencyChip onOpen={() => setTab("services")} />
          {networkWarning && (
            <span
              className="network-status is-public"
              title={uiText(
                `${network}${config.rpcConfigured ? "" : ": o RPC público perde transações sob carga. Configure um RPC próprio em Sistema → Configurações."}`,
              )}
            >
              <span className="status-dot" aria-hidden="true" />
              {uiText(networkWarning)}
            </span>
          )}
          <button
            aria-label={uiText("Atualizar dados")}
            aria-busy={refreshing}
            title={
              portfolioRead.at === undefined
                ? uiText("Atualizar dados")
                : `${uiText("Atualizar dados")} · ${uiText(ageText({ read: portfolioRead, now, staleMs: PORTFOLIO_STALE_MS }))}`
            }
            className={`icon-button topbar-refresh${aged ? " is-aged" : ""}`}
            onClick={onRefresh}
          >
            <ArrowClockwise
              size={18}
              className={refreshing ? "monitor-spinning" : ""}
            />
          </button>
          <DisplayMenu hidden={hidden} setHidden={setHidden} />
          <AlertsBell
            inbox={alertsInbox}
            alertPosition={alertPosition}
            onViewPool={viewAlertPool}
            onViewPosition={viewAlertPosition}
            timeText={alertTime}
          />
          <button
            className={`button wallet-button ${account ? "is-connected" : ""}`}
            disabled={busy}
            title={
              account
                ? uiText(`Gerenciar carteira · ${account.address}`)
                : vaultAddress
                  ? vaultEngineOpen
                    ? uiText("Cofre aberto no servidor: entrar neste navegador")
                    : uiText("Abrir o cofre local")
                  : uiText("Conectar carteira")
            }
            onClick={() => setWalletDialog(true)}
          >
            {account ? (
              <span className="status-dot" aria-hidden="true" />
            ) : (
              <Wallet size={16} aria-hidden="true" />
            )}
            <span className="wallet-label">
              {account
                ? `${account.address.slice(0, 4)}…${account.address.slice(-4)}`
                : vaultAddress
                  ? vaultEngineOpen
                    ? uiText("Entrar")
                    : uiText("Abrir cofre")
                  : uiText("Conectar")}
            </span>
            {account && walletSol !== undefined && (
              <span
                className={`wallet-balance${fuel?.low ? " is-low" : ""}`}
                title={hidden ? undefined : uiText(fuelText(fuel))}
              >
                {hidden ? "•••" : uiText(`${number(walletSol, 3)} SOL`)}
              </span>
            )}
            <CaretDown size={12} aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}
