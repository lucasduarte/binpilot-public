import { get, list, put } from "./store";
import { lastWalletPositions } from "./meteora";
import {
  RESHAPE_ANALYSIS_KIND,
  runClaudeCli,
  type ReshapeAnalysisDeps,
  type ReshapeAnalysisRecord,
} from "./reshape-analysis";
import type { Operation } from "./types";

/** The reshape analysis (reshape-analysis.ts) with the engine's real
 * sources: the local store, the last wallet read in memory, the trigger
 * advisor's dry run and the Claude Code CLI. */
export function reshapeAnalysisDeps(): ReshapeAnalysisDeps {
  return {
    read: (wallet) =>
      get<ReshapeAnalysisRecord>(RESHAPE_ANALYSIS_KIND, wallet, wallet),
    write: (wallet, record) =>
      put(RESHAPE_ANALYSIS_KIND, wallet, wallet, record),
    operations: (wallet) => list<Operation>("operation", wallet),
    positions: (wallet) => lastWalletPositions(wallet),
    advisor: async () => {
      const { engineTriggerAdvisor } = await import("./server-services");
      return (await engineTriggerAdvisor().run({ dryRun: true }))?.checks;
    },
    claude: runClaudeCli,
    log: (message) => console.log(message),
  };
}
