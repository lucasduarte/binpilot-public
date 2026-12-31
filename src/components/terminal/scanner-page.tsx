"use client";
import { SentimentPanel } from "../sentiment-panel";
import { PoolScanner } from "../pool-scanner";
import type { Action, Pool, Position } from "@/lib/types";
import type { useScannerViewState } from "../scanner-view-state";
import type { TokenSentiment } from "@/lib/token-sentiment";
import { SENTIMENT_SOURCE_ENDED } from "@/lib/sentiment-source";
import type { Dispatch, SetStateAction } from "react";
import type { TerminalTab } from "@/lib/terminal-routes";
import type { ReadState } from "@/lib/data-age";
import type { ScannerTab } from "@/lib/scanner-categories";

/** Scanner: the pool table and the tokens' sentiment. */
export function ScannerPage({
  account,
  choosePool,
  config,
  loadMorePools,
  openWizard,
  poolList,
  poolsLoading,
  poolsMoreError,
  poolsRead,
  query,
  scannerAutoRefresh,
  scannerFilters,
  scannerHidden,
  scannerHiddenOmitted,
  scannerNextPage,
  scannerStorageError,
  scannerView,
  scannerTab,
  setScannerTab,
  scannerWatchlist,
  toggleScannerWatch,
  searchError,
  sentimentReports,
  refreshPools,
  setQuery,
  setScannerAutoRefresh,
  setScannerFilters,
  setSentimentReports,
  setSort,
  setWalletDialog,
  setZapInPool,
  sort,
  tab,
}: {
  account: { address: string } | null;
  choosePool: (pool: Pool) => Promise<void>;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  loadMorePools: () => Promise<void>;
  openWizard: (
    action: Action,
    pool?: Pool | undefined,
    position?: Position | undefined,
    follow?: "reposition" | "sell" | null | undefined,
  ) => boolean;
  poolList: Pool[];
  poolsLoading: boolean;
  poolsMoreError: string;
  poolsRead: ReadState;
  query: string;
  scannerAutoRefresh: boolean;
  scannerFilters: string;
  scannerHidden: Pool[];
  scannerHiddenOmitted: number;
  scannerNextPage: number | null;
  scannerStorageError: boolean;
  scannerView: ReturnType<typeof useScannerViewState>;
  scannerTab: ScannerTab;
  setScannerTab: (tab: ScannerTab) => void;
  scannerWatchlist: readonly string[];
  toggleScannerWatch: (mint: string) => void;
  searchError: string;
  sentimentReports: TokenSentiment[];
  /** The owner's "Atualizar": reads again and says how it went. */
  refreshPools: () => void;
  setQuery: Dispatch<SetStateAction<string>>;
  setScannerAutoRefresh: Dispatch<SetStateAction<boolean>>;
  setScannerFilters: (json: string) => void;
  setSentimentReports: Dispatch<SetStateAction<TokenSentiment[]>>;
  setSort: Dispatch<SetStateAction<string>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  setZapInPool: Dispatch<SetStateAction<Pool | null>>;
  sort: string;
  tab: TerminalTab;
}) {
  return (
    <>
      {tab === "scanner" && (
        <PoolScanner
          state={scannerView}
          tab={scannerTab}
          onTab={setScannerTab}
          watchlist={scannerWatchlist}
          onWatch={toggleScannerWatch}
          filtersJson={scannerFilters}
          storageError={scannerStorageError}
          onSentiment={(report) =>
            setSentimentReports((old) =>
              [report, ...old.filter((r) => r.mint !== report.mint)].slice(
                0,
                12,
              ),
            )
          }
          onFiltersChange={setScannerFilters}
          nextPage={scannerNextPage}
          onLoadMore={loadMorePools}
          pools={poolList}
          hidden={scannerHidden}
          hiddenOmitted={scannerHiddenOmitted}
          loading={poolsLoading}
          read={poolsRead}
          moreError={poolsMoreError}
          error={searchError}
          query={query}
          sort={sort}
          network={config.network}
          autoRefresh={scannerAutoRefresh}
          onQuery={setQuery}
          onSort={setSort}
          onRefresh={refreshPools}
          onAutoRefresh={setScannerAutoRefresh}
          onOpen={(pool) => {
            openWizard("open", pool);
            void choosePool(pool);
          }}
          onZapIn={(pool) =>
            account ? setZapInPool(pool) : setWalletDialog(true)
          }
        />
      )}
      {tab === "scanner" && !SENTIMENT_SOURCE_ENDED && (
        <SentimentPanel reports={sentimentReports} />
      )}
    </>
  );
}
