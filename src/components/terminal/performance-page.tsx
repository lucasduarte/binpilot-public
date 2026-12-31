"use client";
import { uiText } from "@/lib/i18n";
import { ChartLineUp } from "@phosphor-icons/react";
import { ClosedPositionsTable } from "../closed-positions-table";
import { PerformanceOverview } from "../performance-overview";
import { ReshapeAnalysisPanel } from "../reshape-analysis-panel";
import type { PnlShareModel } from "@/lib/pnl-share-card";
import type { Operation } from "@/lib/types";
import type { useWalletPerformance } from "../use-wallet-performance";
import type { RecentClosed } from "@/lib/recent-closed";
import type { TerminalTab } from "@/lib/terminal-routes";
import type { useWalletClosedPositions } from "../use-wallet-closed";

/** Resultado: the wallet's performance, its closed positions (a table, 10
 * at a time) and, last, the reshape analysis. The page's refresh is the top bar's. */
export function PerformancePage({
  config,
  copyAddress,
  hidden,
  monitoredAddress,
  openModelShare,
  openShare,
  operations,
  performance,
  recentClosed,
  resume,
  tab,
  walletClosed,
}: {
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  copyAddress: (address: string) => void;
  hidden: boolean;
  monitoredAddress: string;
  openModelShare: (model: PnlShareModel) => void;
  openShare: (op: Operation) => void;
  operations: Operation[];
  performance: ReturnType<typeof useWalletPerformance>;
  recentClosed: RecentClosed[];
  resume: (op: Operation) => void;
  tab: TerminalTab;
  walletClosed: ReturnType<typeof useWalletClosedPositions>;
}) {
  return (
    <>
      {tab === "performance" && (
        <div className="performance-page">
          {monitoredAddress && config.network === "mainnet-beta" && (
            <PerformanceOverview
              positions={performance.positions}
              hidden={hidden}
              read={performance.read}
              capped={performance.capped}
              keptPools={performance.keptPools}
              missingPools={performance.missingPools}
              onReload={performance.reload}
              reloadFailed={performance.reloadFailed}
              onShare={openModelShare}
              onShareOperation={openShare}
              operations={operations}
            />
          )}
          {(recentClosed.length > 0 || !!walletClosed.error) && (
            <section className="panel closed-pnl-section">
              <div className="section-heading">
                <div>
                  <h2>
                    {uiText("Posições encerradas")}{" "}
                    {recentClosed.length > 0 && (
                      <span className="count">
                        {uiText(recentClosed.length)}
                      </span>
                    )}
                    {/* The bot's own closes are here at once; the ones made
                        outside it come with the history. */}
                    {walletClosed.loading && !walletClosed.answered && (
                      <span className="closed-pnl-reading" role="status">
                        {uiText("lendo o histórico da Meteora…")}
                      </span>
                    )}
                  </h2>
                </div>
              </div>
              {walletClosed.error && (
                <p className="closed-pnl-source-note" role="status">
                  {uiText(walletClosed.error)}
                </p>
              )}
              {recentClosed.length > 0 && (
                <ClosedPositionsTable
                  rows={recentClosed}
                  operations={operations}
                  hidden={hidden}
                  onCopy={copyAddress}
                  onDetails={resume}
                  onShareOperation={openShare}
                  onShare={openModelShare}
                />
              )}
            </section>
          )}
          {monitoredAddress && <ReshapeAnalysisPanel hidden={hidden} />}
          {!monitoredAddress && (
            <div className="panel empty-state">
              <ChartLineUp size={38} />
              <h3>{uiText("Sem carteira conectada")}</h3>
              <p>
                {uiText(
                  "O resultado e o histórico aparecem depois de conectar a carteira.",
                )}
              </p>
            </div>
          )}
        </div>
      )}
    </>
  );
}
