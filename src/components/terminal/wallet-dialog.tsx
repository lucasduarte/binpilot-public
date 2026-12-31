"use client";
import { uiText } from "@/lib/i18n";
import { Wallet, X, SignOut } from "@phosphor-icons/react";
import { short } from "./terminal-helpers";
import { Modal } from "../modal";
import type { Account, TerminalWallet } from "@/lib/wallet-connection";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { WalletMode } from "@/lib/wallet-preference";
import type { ServerVaultStatus } from "@/lib/types";

/** The wallet dialog: the local vault (open, import or replace; the one the
 * automations need, listed first) or an external wallet. The app's Modal:
 * Escape and the backdrop close it (not while busy), the cursor starts in
 * the password. With the vault already open on the server, this browser
 * only enters it ("Entrar neste navegador"). */
export function WalletDialog({
  account,
  busy,
  connectExternal,
  disconnect,
  error,
  externalSigner,
  fuelLine,
  fuelLow = false,
  rememberWalletMode,
  replaceVault,
  setError,
  setReplaceVault,
  setSourcePath,
  setVaultPassword,
  setVaultPasswordConfirm,
  setWalletDialog,
  signingMode,
  sourcePath,
  unlockLocalWallet,
  vaultAddress,
  vaultOpenHere,
  vaultPassword,
  vaultPasswordConfirm,
  vaultStatus,
  walletDialog,
  walletOptions,
  walletTab,
}: {
  account: { address: string } | null;
  busy: boolean;
  connectExternal: (wallet: TerminalWallet) => Promise<void>;
  disconnect: () => Promise<void>;
  error: string;
  /** How far the wallet's SOL goes in automatic moves (move-fuel.ts); absent
   * when it cannot be told, or with the values hidden. */
  fuelLine?: string;
  fuelLow?: boolean;
  externalSigner: RefObject<{
    wallet: TerminalWallet;
    account: Account;
  } | null>;
  rememberWalletMode: (mode: WalletMode) => void;
  replaceVault: boolean;
  setError: Dispatch<SetStateAction<string>>;
  setReplaceVault: Dispatch<SetStateAction<boolean>>;
  setSourcePath: Dispatch<SetStateAction<string>>;
  setVaultPassword: Dispatch<SetStateAction<string>>;
  setVaultPasswordConfirm: Dispatch<SetStateAction<string>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  signingMode: "vault" | "external";
  sourcePath: string;
  unlockLocalWallet: () => Promise<void>;
  vaultAddress: string;
  vaultOpenHere: boolean;
  vaultPassword: string;
  vaultPasswordConfirm: string;
  vaultStatus: ServerVaultStatus | null;
  walletDialog: boolean;
  walletOptions: TerminalWallet[];
  walletTab: "vault" | "external";
}) {
  const engineOpen = !!vaultStatus?.engine?.unlocked;
  return (
    <>
      {walletDialog && (
        <Modal
          className="wallet-dialog"
          labelledBy="wallet-title"
          closable={!busy}
          onClose={() => setWalletDialog(false)}
        >
          <>
            <button
              className="close-dialog"
              aria-label={uiText("Fechar")}
              onClick={() => setWalletDialog(false)}
            >
              <X size={20} />
            </button>
            <span className="modal-icon">
              <Wallet size={28} />
            </span>
            <h2 id="wallet-title">{uiText("Carteira")}</h2>
            <div
              className="segmented"
              role="group"
              aria-label={uiText("Modo de assinatura")}
            >
              <button
                className={walletTab === "vault" ? "active" : ""}
                disabled={busy}
                onClick={() => rememberWalletMode("vault")}
              >
                {uiText("Cofre local")}
              </button>
              <button
                className={walletTab === "external" ? "active" : ""}
                disabled={busy}
                onClick={() => rememberWalletMode("external")}
              >
                {uiText("Carteira externa")}
              </button>
            </div>
            {account && (
              <p className="muted">
                {signingMode === "external"
                  ? uiText(
                      externalSigner.current?.wallet.name || "Carteira externa",
                    )
                  : uiText("Cofre local aberto")}{" "}
                · {short(account.address)}{" "}
                {signingMode === "external" && (
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => void disconnect()}
                  >
                    <SignOut size={16} /> {uiText("Desconectar")}
                  </button>
                )}
              </p>
            )}
            {account && fuelLine && (
              <p className={fuelLow ? "amber-text" : "muted"}>
                {uiText(fuelLine)}
              </p>
            )}
            {walletTab === "external" ? (
              <>
                {walletOptions.map((wallet) => (
                  <button
                    className="button full"
                    style={{ marginBottom: 12 }}
                    key={wallet.name}
                    disabled={busy}
                    onClick={() => void connectExternal(wallet)}
                  >
                    {/* Wallet Standard supplies a data URI icon. */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={wallet.icon} width={24} height={24} alt="" />{" "}
                    {wallet.name}
                  </button>
                ))}
                {!walletOptions.length && (
                  <p className="notice">
                    {uiText("Nenhuma extensão Solana detectada.")}
                  </p>
                )}
                <p className="muted">
                  {uiText(
                    "TP/SL e acompanhamento automático exigem o cofre local.",
                  )}
                </p>
                {error && (
                  <p className="error-banner" role="alert">
                    {uiText(error)}
                  </p>
                )}
              </>
            ) : (
              <>
                {vaultOpenHere && !replaceVault ? (
                  <p className="muted">
                    {vaultStatus?.autoUnlock?.enabled
                      ? uiText(
                          "Aberto neste computador: abre sozinho ao iniciar o engine.",
                        )
                      : uiText(
                          "Aberto até o engine reiniciar (abertura automática desligada em Serviços).",
                        )}
                  </p>
                ) : (
                  <>
                    <h3>
                      {vaultAddress && !replaceVault
                        ? engineOpen
                          ? uiText("Entrar neste navegador")
                          : uiText("Abrir cofre")
                        : uiText("Importar arquivo de chave")}
                    </h3>
                    {vaultAddress && !replaceVault && engineOpen && (
                      <p className="muted">
                        {uiText(
                          "O cofre já está aberto no servidor: a senha só deixa este navegador usá-lo.",
                        )}
                      </p>
                    )}
                    <p>
                      {uiText(
                        "Chave criptografada, usada só no servidor local.",
                      )}
                    </p>
                    {vaultAddress && !replaceVault && (
                      <p className="mono vault-address">
                        {uiText(vaultAddress)}
                      </p>
                    )}
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void unlockLocalWallet();
                      }}
                    >
                      {(!vaultAddress || replaceVault) && (
                        <label className="field-label">
                          {uiText("Caminho do arquivo da chave")}
                          <input
                            type="text"
                            autoComplete="off"
                            spellCheck={false}
                            value={sourcePath}
                            onChange={(e) => setSourcePath(e.target.value)}
                            data-autofocus
                            placeholder={uiText("C:\\Users\\...\\id.json")}
                            required
                            disabled={busy}
                          />
                        </label>
                      )}
                      <label className="field-label">
                        {uiText("Senha local")}
                        <input
                          type="password"
                          autoComplete="off"
                          value={vaultPassword}
                          onChange={(e) => setVaultPassword(e.target.value)}
                          data-autofocus={
                            vaultAddress && !replaceVault ? true : undefined
                          }
                          minLength={8}
                          maxLength={256}
                          required
                          disabled={busy}
                        />
                      </label>
                      {(!vaultAddress || replaceVault) && (
                        <label className="field-label">
                          {uiText("Confirmar senha local")}
                          <input
                            type="password"
                            autoComplete="new-password"
                            value={vaultPasswordConfirm}
                            onChange={(e) =>
                              setVaultPasswordConfirm(e.target.value)
                            }
                            minLength={8}
                            maxLength={256}
                            required
                            disabled={busy}
                          />
                        </label>
                      )}
                      {error && (
                        <div className="error-banner" role="alert">
                          {uiText(error)}
                        </div>
                      )}
                      <button
                        className="button primary full"
                        type="submit"
                        disabled={busy}
                      >
                        {busy
                          ? uiText("Abrindo…")
                          : vaultAddress && !replaceVault
                            ? engineOpen
                              ? uiText("Entrar")
                              : uiText("Abrir cofre")
                            : uiText("Criptografar e usar arquivo")}
                      </button>
                    </form>
                  </>
                )}
                {vaultAddress && account && signingMode === "vault" && (
                  <button
                    className="button full"
                    disabled={busy}
                    onClick={() => {
                      setReplaceVault(!replaceVault);
                      setSourcePath("");
                      setVaultPassword("");
                      setVaultPasswordConfirm("");
                      setError("");
                    }}
                  >
                    {replaceVault
                      ? uiText("Voltar")
                      : uiText("Usar outra chave")}
                  </button>
                )}
              </>
            )}
          </>
        </Modal>
      )}
    </>
  );
}
