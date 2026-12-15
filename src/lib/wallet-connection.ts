"use client";
// Wallet Standard discovery, connection and message signing: no
// @solana/web3.js, so the page loads it only for transaction signing
// (./wallet, imported on demand by an external-wallet operation).
import { getWallets } from "@wallet-standard/app";
import { Buffer } from "buffer";
export interface Account {
  address: string;
  publicKey: Uint8Array;
  chains: readonly string[];
  features: readonly string[];
}
export interface TerminalWallet {
  name: string;
  icon: string;
  accounts: readonly Account[];
  features: Record<string, unknown>;
}
export function availableWallets(): TerminalWallet[] {
  return getWallets()
    .get()
    .filter(
      (w) =>
        w.chains.some((c) => c.startsWith("solana:")) &&
        w.features["solana:signTransaction"] &&
        w.features["solana:signMessage"],
    ) as unknown as TerminalWallet[];
}
export function walletEvents(cb: () => void) {
  const a = getWallets().on("register", cb),
    b = getWallets().on("unregister", cb);
  return () => {
    a();
    b();
  };
}
export async function connectWallet(wallet: TerminalWallet) {
  const feature = wallet.features["standard:connect"] as {
    connect: () => Promise<{ accounts: Account[] }>;
  };
  const result = await feature.connect();
  const account = result.accounts[0];
  if (!account) throw new Error("A carteira não disponibilizou uma conta.");
  return account;
}
export function accountEvents(
  wallet: TerminalWallet,
  cb: (accounts: readonly Account[]) => void,
) {
  const feature = wallet.features["standard:events"] as
    | {
        on?: (
          event: "change",
          listener: (value: { accounts?: readonly Account[] }) => void,
        ) => () => void;
      }
    | undefined;
  return (
    feature?.on?.("change", (value) => {
      if (value.accounts) cb(value.accounts);
    }) || (() => {})
  );
}
export async function disconnectWallet(wallet: TerminalWallet) {
  const feature = wallet.features["standard:disconnect"] as
    | { disconnect?: () => Promise<void> }
    | undefined;
  await feature?.disconnect?.();
}
export async function restoreWalletAccount(
  wallet: TerminalWallet,
  expectedAddress: string,
): Promise<Account | null> {
  const existing = wallet.accounts.find((a) => a.address === expectedAddress);
  if (existing) return existing;
  const feature = wallet.features["standard:connect"] as
    | {
        connect?: (options: {
          silent: boolean;
        }) => Promise<{ accounts: Account[] }>;
      }
    | undefined;
  if (!feature?.connect) return null;
  try {
    const result = await feature.connect({ silent: true });
    // Never substitute another account for the authenticated session.
    return result.accounts.find((a) => a.address === expectedAddress) || null;
  } catch {
    return null;
  }
}
export async function signMessage(
  wallet: TerminalWallet,
  account: Account,
  message: string,
) {
  const feature = wallet.features["solana:signMessage"] as {
    signMessage: (v: {
      account: Account;
      message: Uint8Array;
    }) => Promise<{ signature: Uint8Array }[]>;
  };
  const [result] = await feature.signMessage({
    account,
    message: new TextEncoder().encode(message),
  });
  return Buffer.from(result.signature).toString("base64");
}
