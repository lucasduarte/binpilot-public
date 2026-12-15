export type WalletMode = "vault" | "external";
export const WALLET_MODE_KEY = "binpilot-community:wallet-mode";

export function readWalletPreference(
  storage: Pick<Storage, "getItem">,
): WalletMode {
  try {
    const saved = storage.getItem(WALLET_MODE_KEY);
    if (saved === "vault" || saved === "external") return saved;
    // Preserve the extension choice made before this preference existed.
    const connected = JSON.parse(
      storage.getItem("binpilot-community:connected-wallet") || "null",
    );
    if (
      typeof connected?.name === "string" &&
      typeof connected?.address === "string"
    )
      return "external";
  } catch {
    /* Storage can be disabled by the browser. */
  }
  return "vault";
}

export function saveWalletPreference(
  storage: Pick<Storage, "setItem">,
  mode: WalletMode,
) {
  try {
    storage.setItem(WALLET_MODE_KEY, mode);
  } catch {
    /* Keep wallet selection usable even when persistence is unavailable. */
  }
}
