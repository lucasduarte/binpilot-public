import type { Strategy } from "./types";

export const strategies: Strategy[] = [
  "spot",
  "curve",
  "bidask",
  "bidask-spot",
];
export const strategyLabels: Record<Strategy, string> = {
  spot: "Spot",
  curve: "Curve",
  bidask: "Bid-Ask",
  "bidask-spot": "50% Bid-Ask + 50% Spot",
};
export const strategyDescriptions: Record<Strategy, string> = {
  spot: "Liquidez uniforme",
  curve: "Concentrada no centro",
  bidask: "Concentrada nas bordas",
  "bidask-spot": "Metade de cada ativo em cada perfil, na mesma faixa",
};

/** The panel's open wizard starts from the strategy last picked in it
 * (this browser's own choice; the bot keeps its own "⚡ Repetir"). */
export const OPEN_STRATEGY_KEY = "binpilot-community:open-strategy:v1";
/** Never throws: storage unavailable (even reaching it can throw) or a
 * value it does not know is "nothing saved". */
export function readOpenStrategy(
  storage: () => Pick<Storage, "getItem">,
): Strategy | undefined {
  try {
    const saved = storage().getItem(OPEN_STRATEGY_KEY);
    return strategies.find((s) => s === saved);
  } catch {
    return undefined;
  }
}
export function saveOpenStrategy(
  storage: () => Pick<Storage, "setItem">,
  strategy: Strategy,
) {
  try {
    storage().setItem(OPEN_STRATEGY_KEY, strategy);
  } catch {
    /* The wizard still works, starting from Spot next time. */
  }
}
