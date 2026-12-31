"use client";
import {
  availableWallets,
  walletEvents,
  accountEvents,
  restoreWalletAccount,
  type TerminalWallet,
  type Account,
} from "@/lib/wallet-connection";
import {
  useEffect,
  useCallback,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from "react";
import { api, TerminalApiError } from "@/lib/terminal-api";
import { shouldAttachLocalSession } from "@/lib/vault-ui";
import type {
  ServerVaultStatus,
  Operation,
  Position,
  Action,
} from "@/lib/types";
import { walletSigning } from "./terminal-helpers";

/** The vault and wallet session: the vault status poll (attaching to the
 * engine's local session), the external wallet restored on load and its
 * account changes, and the wallet dialog's fields cleared when it closes. */
export function useVaultSession({
  connectedAddress,
  connectionEpoch,
  connectionMounted,
  externalSigner,
  setAccount,
  setCurrentOp,
  setError,
  setOperations,
  setOperationsLoaded,
  setPortfolioLoaded,
  setPositions,
  setReplaceVault,
  setShareOp,
  setSharePosition,
  setSigningMode,
  setSol,
  setSourcePath,
  setVaultAddress,
  setVaultPassword,
  setVaultPasswordConfirm,
  setVaultStatus,
  setVaultAsked,
  setWalletOptions,
  setWalletRevision,
  setWatchedWallet,
  setWizard,
  signingModeRef,
  walletDialog,
  walletRevision,
}: {
  connectedAddress: RefObject<string | null>;
  connectionEpoch: RefObject<number>;
  connectionMounted: RefObject<boolean>;
  externalSigner: RefObject<{
    wallet: TerminalWallet;
    account: Account;
  } | null>;
  setAccount: Dispatch<SetStateAction<{ address: string } | null>>;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setOperationsLoaded: Dispatch<SetStateAction<boolean>>;
  setPortfolioLoaded: Dispatch<SetStateAction<boolean>>;
  setPositions: Dispatch<SetStateAction<Position[]>>;
  setReplaceVault: Dispatch<SetStateAction<boolean>>;
  setShareOp: Dispatch<SetStateAction<Operation | null>>;
  setSharePosition: Dispatch<
    SetStateAction<{ position: Position; observedAt: string } | null>
  >;
  setSigningMode: Dispatch<SetStateAction<"vault" | "external">>;
  setSol: Dispatch<SetStateAction<number | undefined>>;
  setSourcePath: Dispatch<SetStateAction<string>>;
  setVaultAddress: Dispatch<SetStateAction<string>>;
  setVaultPassword: Dispatch<SetStateAction<string>>;
  setVaultPasswordConfirm: Dispatch<SetStateAction<string>>;
  setVaultStatus: Dispatch<SetStateAction<ServerVaultStatus | null>>;
  setVaultAsked: Dispatch<SetStateAction<boolean>>;
  setWalletOptions: Dispatch<SetStateAction<TerminalWallet[]>>;
  setWalletRevision: Dispatch<SetStateAction<number>>;
  setWatchedWallet: Dispatch<SetStateAction<string>>;
  setWizard: Dispatch<SetStateAction<Action | null>>;
  signingModeRef: RefObject<"vault" | "external">;
  walletDialog: boolean;
  walletRevision: number;
}) {
  const applyVaultStatus = useCallback((status: ServerVaultStatus) => {
    setVaultStatus(status);
    setVaultAddress(status.address || "");
    if (signingModeRef.current === "external") return;
    if (
      connectedAddress.current &&
      (!status.unlocked || connectedAddress.current !== status.address)
    ) {
      connectedAddress.current = null;
      setAccount(null);
      setPositions([]);
      setOperations([]);
      setSol(undefined);
      setPortfolioLoaded(false);
      setOperationsLoaded(false);
      setWizard(null);
      setCurrentOp(null);
      setShareOp(null);
      setSharePosition(null);
    }
    if (status.unlocked && status.address) {
      connectedAddress.current = status.address;
      setAccount((prev) =>
        prev?.address === status.address ? prev : { address: status.address! },
      );
      setWatchedWallet("");
    }
  }, []);
  useEffect(() => {
    connectionMounted.current = true;
    let stopped = false;
    let localFailedAt = 0;
    // The "engine offline" banner this poll raised: cleared by the poll
    // itself once the engine answers again (no manual dismissal needed).
    let offlineBanner = "";
    async function loadStatus() {
      const epoch = connectionEpoch.current;
      try {
        let status = await api<ServerVaultStatus>("vault");
        // "Always open": the engine holds the vault (auto-unlock at start) and
        // this browser is trusted, so attach to it without asking. Only a
        // failure backs off; the "Abrir cofre" prompt stays available.
        if (
          shouldAttachLocalSession(status, signingModeRef.current) &&
          Date.now() - localFailedAt > 60000
        ) {
          try {
            status = await api<ServerVaultStatus>("vault/local-session", {});
          } catch {
            localFailedAt = Date.now();
          }
        }
        if (!stopped && connectionEpoch.current === epoch)
          applyVaultStatus(status);
        if (!stopped && offlineBanner) {
          const raised = offlineBanner;
          offlineBanner = "";
          setError((current) => (current === raised ? "" : current));
        }
      } catch (e) {
        if (stopped) return;
        const message =
          e instanceof Error
            ? e.message
            : "Não foi possível consultar o cofre local.";
        if (
          e instanceof TerminalApiError &&
          (e.code === "engine-offline" || e.code === "engine-unverified")
        )
          offlineBanner = message;
        setError(message);
      } finally {
        // Asked once, answered or not: until here the page does not say that
        // there is no wallet.
        if (!stopped) setVaultAsked(true);
      }
    }
    void loadStatus();
    // Hidden tabs do not poll; the vault state is read again when visible.
    const timer = setInterval(() => {
      if (!document.hidden) void loadStatus();
    }, 15000);
    const onVisible = () => {
      if (!document.hidden) void loadStatus();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      connectionMounted.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [applyVaultStatus]);
  useEffect(() => {
    let stopped = false;
    let restoring = false;
    const refresh = async () => {
      const wallets = availableWallets();
      setWalletOptions(wallets);
      if (
        restoring ||
        connectedAddress.current ||
        signingModeRef.current !== "external"
      )
        return;
      let saved: { name: string; address: string } | null = null;
      try {
        saved = JSON.parse(
          localStorage.getItem("binpilot-community:connected-wallet") || "null",
        );
      } catch {
        return;
      }
      if (!saved) return;
      const wallet = wallets.find((item) => item.name === saved!.name);
      if (!wallet) return;
      restoring = true;
      const epoch = connectionEpoch.current;
      try {
        const session = await api<{ wallet: string | null; mode?: string }>(
          "session",
        );
        if (session.mode !== "external" || session.wallet !== saved.address)
          return;
        const restored = await restoreWalletAccount(wallet, saved.address);
        if (!restored || stopped || connectionEpoch.current !== epoch) return;
        externalSigner.current = { wallet, account: restored };
        void walletSigning().catch(() => {});
        signingModeRef.current = "external";
        setSigningMode("external");
        connectedAddress.current = restored.address;
        setAccount({ address: restored.address });
        setWalletRevision((value) => value + 1);
        setWatchedWallet("");
      } catch {
        /* Never prompt on reload. */
      } finally {
        restoring = false;
      }
    };
    void refresh();
    const unsubscribe = walletEvents(() => void refresh());
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    const signer = externalSigner.current;
    if (!signer) return;
    return accountEvents(signer.wallet, (accounts) => {
      if (externalSigner.current !== signer) return;
      if (accounts.some((item) => item.address === signer.account.address))
        return;
      connectedAddress.current = null;
      externalSigner.current = null;
      ++connectionEpoch.current;
      setAccount(null);
      setPositions([]);
      setOperations([]);
      setCurrentOp(null);
      setSol(undefined);
      setPortfolioLoaded(false);
      setOperationsLoaded(false);
      localStorage.removeItem("binpilot-community:connected-wallet");
      void api("logout", {}).catch(() => {});
      setError(
        "A conta mudou ou foi desconectada na carteira. Conecte novamente.",
      );
    });
  }, [walletRevision]);
  useEffect(() => {
    if (!walletDialog) {
      setSourcePath("");
      setVaultPassword("");
      setVaultPasswordConfirm("");
      setReplaceVault(false);
    }
  }, [walletDialog]);
  return { applyVaultStatus };
}
