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

/** The two reads fail on their own; the panel shows one message: the
 * portfolio's first, else the operations'. */
export function createSyncErrors(show: (message: string) => void) {
  let portfolio = "";
  let operations = "";
  return {
    portfolio(message: string) {
      portfolio = message;
      show(portfolio || operations);
    },
    operations(message: string) {
      // A success must not wipe a message that is not ours.
      const had = operations;
      operations = message;
      if (message || had) show(portfolio || operations);
    },
  };
}
