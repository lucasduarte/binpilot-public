"use client";
import { saveWalletPreference, type WalletMode } from "@/lib/wallet-preference";
import {
  connectWallet,
  disconnectWallet,
  signMessage,
  type TerminalWallet,
  type Account,
} from "@/lib/wallet-connection";
import { solanaAddress } from "@/lib/solana-address";
import {
  createExitTriggerDraft,
  type ExitTriggerDraft,
} from "../position-exit-control";
import {
  deliveryDraftError,
  connectionsSaveDisabled,
  deliveryDraftFrom,
  deliveryPatch,
  type DeliveryDraft,
} from "../delivery-settings";
import { api } from "@/lib/terminal-api";
import { unlockNotice } from "@/lib/vault-ui";
import { rpcNodeForm, type RpcNodesView } from "../rpc-node-fields";
import type { RpcNode } from "@/lib/rpc-nodes";
import type {
  IntegrationSettings,
  ServerVaultStatus,
  Operation,
  Position,
  Action,
} from "@/lib/types";
import { walletSigning } from "./terminal-helpers";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { useEngineStatus } from "../engine-status";

/** Connecting the panel: the local vault (open, import), an external
 * wallet's sign-in and disconnect, the emergency lock already applied, a
 * watched wallet, and the server connections of Configurações (the saved RPC
 * URLs read into the form, and the group's save). */
export function useConnections({
  account,
  applyVaultStatus,
  bundleRpcInput,
  connectedAddress,
  connectionEpoch,
  connectionMounted,
  defaultRpc,
  deliveryDraft,
  engine,
  externalSigner,
  integrationSettings,
  jitoRegion,
  jitoTip,
  jupiterKeyInput,
  notify,
  refresh,
  removeBundleRpc,
  removeJupiterKey,
  replaceVault,
  rpcUrlInput,
  setAccount,
  setBundleRpcInput,
  setBusy,
  setConfig,
  setConnectionError,
  setConnectionsRead,
  setCurrentOp,
  setDefaultRpc,
  setDeliveryDraft,
  setError,
  setExitDraft,
  setFollowRange,
  setIntegrationSettings,
  setJupiterKeyInput,
  setRpcNodes,
  setOperations,
  setOperationsLoaded,
  setPortfolioLoaded,
  setPositions,
  setRemoveBundleRpc,
  setRemoveJupiterKey,
  setRpcUrlInput,
  setSavingConnections,
  setSigningMode,
  setSol,
  setSourcePath,
  setVaultPassword,
  setVaultPasswordConfirm,
  setWalletDialog,
  setWalletRevision,
  setWalletTab,
  setWatchedWallet,
  setWizard,
  signingModeRef,
  sourcePath,
  transactionTransport,
  vaultAddress,
  vaultPassword,
  vaultPasswordConfirm,
  vaultStatus,
  walletInput,
  watchedWallet,
}: {
  account: { address: string } | null;
  applyVaultStatus: (status: ServerVaultStatus) => void;
  bundleRpcInput: string;
  connectedAddress: RefObject<string | null>;
  connectionEpoch: RefObject<number>;
  connectionMounted: RefObject<boolean>;
  defaultRpc: boolean;
  deliveryDraft: DeliveryDraft;
  engine: ReturnType<typeof useEngineStatus>;
  externalSigner: RefObject<{
    wallet: TerminalWallet;
    account: Account;
  } | null>;
  integrationSettings: IntegrationSettings | null;
  jitoRegion: "mainnet" | "ny" | "amsterdam" | "frankfurt" | "tokyo";
  jitoTip: number;
  jupiterKeyInput: string;
  notify: (text: string) => void;
  refresh: () => Promise<void>;
  removeBundleRpc: boolean;
  removeJupiterKey: boolean;
  replaceVault: boolean;
  rpcUrlInput: string;
  setAccount: Dispatch<SetStateAction<{ address: string } | null>>;
  setBundleRpcInput: Dispatch<SetStateAction<string>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setConfig: Dispatch<
    SetStateAction<{
      network: string;
      maxInitialBins: number;
      jupiterConfigured: boolean;
      rpcConfigured: boolean;
      storage: string;
    }>
  >;
  setConnectionError: Dispatch<SetStateAction<string>>;
  setConnectionsRead: Dispatch<SetStateAction<number>>;
  setCurrentOp: Dispatch<SetStateAction<Operation | null>>;
  setDefaultRpc: Dispatch<SetStateAction<boolean>>;
  setDeliveryDraft: Dispatch<SetStateAction<DeliveryDraft>>;
  setError: Dispatch<SetStateAction<string>>;
  setExitDraft: Dispatch<SetStateAction<ExitTriggerDraft>>;
  setFollowRange: Dispatch<SetStateAction<boolean>>;
  setIntegrationSettings: Dispatch<SetStateAction<IntegrationSettings | null>>;
  setJupiterKeyInput: Dispatch<SetStateAction<string>>;
  setRpcNodes: Dispatch<SetStateAction<RpcNodesView | null>>;
  setOperations: Dispatch<SetStateAction<Operation[]>>;
  setOperationsLoaded: Dispatch<SetStateAction<boolean>>;
  setPortfolioLoaded: Dispatch<SetStateAction<boolean>>;
  setPositions: Dispatch<SetStateAction<Position[]>>;
  setRemoveBundleRpc: Dispatch<SetStateAction<boolean>>;
  setRemoveJupiterKey: Dispatch<SetStateAction<boolean>>;
  setRpcUrlInput: Dispatch<SetStateAction<string>>;
  setSavingConnections: Dispatch<SetStateAction<boolean>>;
  setSigningMode: Dispatch<SetStateAction<"vault" | "external">>;
  setSol: Dispatch<SetStateAction<number | undefined>>;
  setSourcePath: Dispatch<SetStateAction<string>>;
  setVaultPassword: Dispatch<SetStateAction<string>>;
  setVaultPasswordConfirm: Dispatch<SetStateAction<string>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  setWalletRevision: Dispatch<SetStateAction<number>>;
  setWalletTab: Dispatch<SetStateAction<"vault" | "external">>;
  setWatchedWallet: Dispatch<SetStateAction<string>>;
  setWizard: Dispatch<SetStateAction<Action | null>>;
  signingModeRef: RefObject<"vault" | "external">;
  sourcePath: string;
  transactionTransport: "rpc" | "jito" | "jupiter" | "sender";
  vaultAddress: string;
  vaultPassword: string;
  vaultPasswordConfirm: string;
  vaultStatus: ServerVaultStatus | null;
  walletInput: string;
  watchedWallet: string;
}) {
  async function loadRpcNodes(
    rpcSource: IntegrationSettings["rpcSource"],
    stopped: () => boolean = () => false,
    reveal = false,
  ) {
    try {
      const form = rpcNodeForm(
        await api<{ nodes: RpcNode[]; masked?: boolean }>(
          reveal ? "rpc-nodes?reveal=1" : "rpc-nodes",
        ),
        rpcSource,
      );
      if (stopped()) return;
      setRpcNodes({ list: form.list, locked: !!form.masked });
      if (form.primary !== undefined) setRpcUrlInput(form.primary);
      setDeliveryDraft((draft) => ({
        ...draft,
        backupRpcInputs: form.backups,
      }));
      setBundleRpcInput(form.bundle);
    } catch {
      /* External-wallet sessions do not see the saved URLs. */
    } finally {
      setConnectionsRead((reads) => reads + 1);
    }
  }
  function rememberWalletMode(mode: WalletMode) {
    setWalletTab(mode);
    try {
      saveWalletPreference(window.localStorage, mode);
    } catch {
      /* Browser storage unavailable. */
    }
  }
  async function unlockLocalWallet() {
    const epoch = ++connectionEpoch.current;
    setBusy(true);
    setError("");
    try {
      const importing = !vaultAddress || replaceVault;
      if (importing && vaultPassword !== vaultPasswordConfirm)
        throw new Error("As senhas locais não coincidem.");
      const status = await api<ServerVaultStatus>(
        importing ? "vault/import" : "vault/unlock",
        {
          password: vaultPassword,
          ...(importing ? { sourcePath: sourcePath.trim() } : {}),
        },
      );
      if (!connectionMounted.current || connectionEpoch.current !== epoch)
        return;
      localStorage.removeItem("binpilot-community:watched-wallet");
      localStorage.removeItem("binpilot-community:connected-wallet");
      localStorage.removeItem("binpilot-community:connection-disabled");
      setPortfolioLoaded(false);
      setOperationsLoaded(false);
      setSol(undefined);
      setPositions([]);
      setOperations([]);
      externalSigner.current = null;
      signingModeRef.current = "vault";
      setSigningMode("vault");
      rememberWalletMode("vault");
      setWalletRevision((value) => value + 1);
      applyVaultStatus(status);
      setSourcePath("");
      setVaultPassword("");
      setVaultPasswordConfirm("");
      setWalletDialog(false);
      notify(unlockNotice(status.autoUnlockSetup));
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Não foi possível abrir o cofre.",
      );
    } finally {
      if (connectionMounted.current && connectionEpoch.current === epoch)
        setBusy(false);
    }
  }
  async function connectExternal(wallet: TerminalWallet) {
    const epoch = ++connectionEpoch.current;
    setBusy(true);
    setError("");
    try {
      const selectedAccount = await connectWallet(wallet);
      const challenge = await api<{ nonce: string; message: string }>(
        "challenge",
        { wallet: selectedAccount.address },
      );
      const signature = await signMessage(
        wallet,
        selectedAccount,
        challenge.message,
      );
      if (
        !wallet.accounts.some(
          (item) => item.address === selectedAccount.address,
        )
      )
        throw new Error("A conta mudou na extensão. Conecte novamente.");
      if (connectionEpoch.current !== epoch) return;
      await api("session", { nonce: challenge.nonce, signature });
      if (!connectionMounted.current || connectionEpoch.current !== epoch)
        return;
      externalSigner.current = { wallet, account: selectedAccount };
      void walletSigning().catch(() => {});
      signingModeRef.current = "external";
      setSigningMode("external");
      rememberWalletMode("external");
      setWalletRevision((value) => value + 1);
      connectedAddress.current = selectedAccount.address;
      setAccount({ address: selectedAccount.address });
      setPositions([]);
      setOperations([]);
      setCurrentOp(null);
      setSol(undefined);
      setPortfolioLoaded(false);
      setOperationsLoaded(false);
      setWatchedWallet("");
      setFollowRange(false);
      setExitDraft(createExitTriggerDraft());
      localStorage.setItem(
        "binpilot-community:connected-wallet",
        JSON.stringify({ name: wallet.name, address: selectedAccount.address }),
      );
      localStorage.removeItem("binpilot-community:watched-wallet");
      setWalletDialog(false);
      notify(wallet.name + " conectada. Aprove as transações na carteira.");
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Não foi possível conectar a carteira.",
      );
    } finally {
      if (connectionEpoch.current === epoch) setBusy(false);
    }
  }
  /** External wallets only: the local vault stays open in the engine (an
   * emergency lock lives in Serviços). */
  async function disconnect() {
    if (signingModeRef.current !== "external") return;
    const epoch = ++connectionEpoch.current;
    setBusy(true);
    setError("");
    try {
      await api("logout", {});
      const signer = externalSigner.current;
      externalSigner.current = null;
      connectedAddress.current = null;
      setAccount(null);
      setPositions([]);
      setOperations([]);
      setCurrentOp(null);
      setSol(undefined);
      setPortfolioLoaded(false);
      setOperationsLoaded(false);
      setWizard(null);
      localStorage.removeItem("binpilot-community:connected-wallet");
      setWalletRevision((value) => value + 1);
      if (signer) await disconnectWallet(signer.wallet).catch(() => {});
      notify("Carteira desconectada.");
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Não foi possível desconectar.",
      );
    } finally {
      if (connectionEpoch.current === epoch) setBusy(false);
    }
  }
  /** Serviços → "Bloquear agora (emergência)" already locked the engine. */
  function vaultLocked() {
    ++connectionEpoch.current;
    applyVaultStatus({
      configured: !!vaultAddress,
      address: vaultAddress,
      unlocked: false,
      engine: { unlocked: false, source: null, wallet: null },
      autoUnlock: vaultStatus?.autoUnlock && {
        ...vaultStatus.autoUnlock,
        lockedByUser: true,
      },
    });
    setSourcePath("");
    setVaultPassword("");
    setVaultPasswordConfirm("");
    void engine.reload();
    notify("Cofre bloqueado: as automações não assinam até abrir o cofre.");
  }
  async function saveConnections() {
    setSavingConnections(true);
    setConnectionError("");
    try {
      if (!account)
        throw new Error(
          "Conecte uma carteira para salvar as conexões do servidor.",
        );
      // The form shows defaults until the saved settings arrive: a save
      // from it would write them over what is saved.
      if (!integrationSettings)
        throw new Error(
          "As conexões salvas ainda não foram lidas. Saia desta página e abra de novo.",
        );
      const draftError = deliveryDraftError(
        deliveryDraft,
        transactionTransport,
        jitoTip,
      );
      if (draftError) throw new Error(draftError);
      if (
        connectionsSaveDisabled({
          account: true,
          saving: false,
          loaded: true,
          jitoTip,
          draftError,
        })
      )
        throw new Error(
          "A gorjeta mínima Jito deve ficar entre 0.000001 e 0.001 SOL.",
        );
      const patch = {
        transactionTransport,
        jitoTipLamports: jitoTip,
        jitoRegion,
        ...deliveryPatch(
          deliveryDraft,
          transactionTransport,
          integrationSettings,
        ),
        ...(removeBundleRpc
          ? { bundleSimulationRpc: "" }
          : bundleRpcInput.trim()
            ? { bundleSimulationRpc: bundleRpcInput.trim() }
            : {}),
        ...(defaultRpc
          ? { rpcUrl: "" }
          : rpcUrlInput.trim()
            ? { rpcUrl: rpcUrlInput.trim() }
            : {}),
        ...(removeJupiterKey
          ? { jupiterApiKey: "" }
          : jupiterKeyInput.trim()
            ? { jupiterApiKey: jupiterKeyInput.trim() }
            : {}),
      };
      if (!Object.keys(patch).length)
        throw new Error("Informe uma conexão para atualizar.");
      const status = await api<IntegrationSettings>("settings", patch);
      setIntegrationSettings(status);
      setConfig((prev) => ({
        ...prev,
        rpcConfigured: status.rpcConfigured,
        jupiterConfigured: status.jupiterConfigured,
      }));
      setRpcUrlInput("");
      setJupiterKeyInput("");
      setDefaultRpc(false);
      setRemoveJupiterKey(false);
      setBundleRpcInput("");
      setRemoveBundleRpc(false);
      setDeliveryDraft(deliveryDraftFrom(status));
      void loadRpcNodes(status.rpcSource);
      notify("Conexões salvas no servidor. Já estão em uso.");
      void refresh();
    } catch (e) {
      const message =
        e instanceof Error ? e.message : "Não foi possível salvar as conexões.";
      setConnectionError(message);
      throw new Error(message);
    } finally {
      setSavingConnections(false);
    }
  }
  function watchWallet() {
    const address = solanaAddress(walletInput);
    if (!address) {
      setError("Informe um endereço público de carteira Solana válido.");
      return;
    }
    setError("");
    setWatchedWallet(address);
    try {
      localStorage.setItem("binpilot-community:watched-wallet", address);
    } catch {
      /* Watched for this visit only. */
    }
    if (address === watchedWallet) void refresh();
  }
  return {
    connectExternal,
    disconnect,
    loadRpcNodes,
    rememberWalletMode,
    saveConnections,
    unlockLocalWallet,
    vaultLocked,
    watchWallet,
  };
}
