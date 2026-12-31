import type { Operation } from "./types";

export {
  isOperationsSnapshot,
  isPortfolioSnapshot,
  operationsTopic,
  portfolioTopic,
  type PortfolioShape as PortfolioSnapshot,
} from "./share-topics";
export type OperationsSnapshot = { operations: Operation[] };

export const PORTFOLIO_POLL_MS = 30_000;

/** Positions read this long ago (three polls) no longer pass for now. */
export const PORTFOLIO_STALE_MS = 90_000;

/** The message of a background read in the page's one error banner. It says
 * a failure once (closed by the owner, the next failed try does not bring it
 * back) and clears only its own words: a command that failed ("Pausar" of a
 * TP/SL) stays on screen until the owner closes it. */
export function createSyncErrors(
  show: (change: (current: string) => string) => void,
) {
  let shown = "";
  return (message: string) => {
    if (message === shown) return;
    const ours = shown;
    shown = message;
    show((current) => (!current || current === ours ? message : current));
  };
}
