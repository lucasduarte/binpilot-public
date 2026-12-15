"use client";
import { uiText } from "@/lib/i18n";
import { useState } from "react";
import { ChartLineUp } from "@phosphor-icons/react";
import { ClosedPnlCard, WalletClosedCard } from "../closed-pnl-card";
import { PerformanceOverview } from "../performance-overview";
import { ReshapeAnalysisPanel } from "../reshape-analysis-panel";
import { walletClosedShareModel } from "@/lib/pnl-share-card";
import type { PnlShareModel } from "@/lib/pnl-share-card";
import type { Operation } from "@/lib/types";
import type { useWalletPerformance } from "../use-wallet-performance";
import type { RecentClosed } from "@/lib/recent-closed";
import type { TerminalTab } from "@/lib/terminal-routes";
import type { useWalletClosedPositions } from "../use-wallet-closed";

/** Closed positions listed per step of "Mostrar mais". */
export const CLOSED_PAGE = 10;

/** Resultado: the wallet's performance, its closed positions (10 at a time)
 * and, last, the reshape analysis. The page's refresh is the top bar's. */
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
  const [shown, setShown] = useState(CLOSED_PAGE);
  const listed = recentClosed.slice(0, shown);
  const more = recentClosed.length - listed.length;
  return (
    <>
      {tab === "performance" && (
        <div className="performance-page">
          {monitoredAddress && config.network === "mainnet-beta" && (
            <PerformanceOverview
              positions={performance.positions}
              hidden={hidden}
              loading={performance.loading}
              partial={performance.partial}
              error={performance.error}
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
                  </h2>
                </div>
              </div>
              {walletClosed.error && (
                <p className="closed-pnl-source-note" role="status">
                  {uiText(walletClosed.error)}
                </p>
              )}
              <div className="closed-pnl-list">
                {listed.map((row) =>
                  row.kind === "operation" ? (
                    <ClosedPnlCard
                      key={row.key}
                      operation={row.operation}
                      hidden={hidden}
                      onCopy={copyAddress}
                      onDetails={() => resume(row.operation)}
                      onShare={() => openShare(row.operation)}
                    />
                  ) : (
                    <WalletClosedCard
                      key={row.key}
                      position={row.position}
                      hidden={hidden}
                      external
                      onCopy={copyAddress}
                      onShare={() =>
                        openModelShare(walletClosedShareModel(row.position))
                      }
                    />
                  ),
                )}
              </div>
              {more > 0 && (
                <button
                  type="button"
                  className="button small closed-pnl-more"
                  onClick={() => setShown(shown + CLOSED_PAGE)}
                >
                  {uiText("Mostrar mais (")}
                  {Math.min(more, CLOSED_PAGE)} {uiText("de")} {uiText(more)})
                </button>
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
