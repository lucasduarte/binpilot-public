"use client";
import { uiText } from "@/lib/i18n";
import type { FormEvent, RefObject } from "react";
import { PencilSimple, Plus, Star } from "@phosphor-icons/react";
import { SMART_WALLET_LIMIT } from "@/lib/smart-wallet-view";
import { solanaAddress } from "@/lib/solana-address";

/** What the form asks the server to save. `star` on: Smart follows it. Off,
 * it is only said (smart: false) for a wallet that IS smart here: Smart's own
 * tab does not know the other saved ones, and leaving it out keeps whatever
 * they are. */
export function walletSaveBody({
  address,
  label,
  star,
  existing,
}: {
  address: string;
  label: string;
  star: boolean;
  existing?: { smart?: boolean };
}):
  | { error: string }
  | {
      body: {
        command: "save";
        address: string;
        label: string;
        smart?: boolean;
      };
    } {
  const parsed = solanaAddress(address);
  if (!parsed) return { error: "Endereço Solana inválido." };
  if (!label.trim()) return { error: "Informe um nome para a carteira." };
  return {
    body: {
      command: "save",
      address: parsed,
      label: label.trim(),
      ...(star ? { smart: true } : existing?.smart ? { smart: false } : {}),
    },
  };
}

/** The one form that saves a wallet, the same in Smart and in Salvas: its
 * name, its address and the star that makes the engine follow it. */
export function WalletForm({
  className,
  address,
  label,
  star,
  existing,
  smartCount,
  saving,
  disabled = false,
  labelRef,
  onAddress,
  onLabel,
  onStar,
  onSubmit,
}: {
  className: string;
  address: string;
  label: string;
  star: boolean;
  /** The saved wallet of that address: the form then renames it. */
  existing?: { smart?: boolean };
  smartCount: number;
  saving: boolean;
  disabled?: boolean;
  labelRef: RefObject<HTMLInputElement | null>;
  onAddress: (value: string) => void;
  onLabel: (value: string) => void;
  onStar: (value: boolean) => void;
  onSubmit: (event: FormEvent) => void;
}) {
  const full = star && !existing?.smart && smartCount >= SMART_WALLET_LIMIT;
  return (
    <form className={className} onSubmit={onSubmit}>
      <label>
        {uiText("Nome da carteira")}
        <input
          ref={labelRef}
          value={label}
          onChange={(e) => onLabel(e.target.value)}
          placeholder={uiText("Ex.: Whale A")}
          maxLength={60}
          disabled={disabled || saving}
          required
        />
      </label>
      <label>
        {uiText("Endereço público")}
        <input
          value={address}
          onChange={(e) => onAddress(e.target.value)}
          placeholder={uiText("Endereço Solana")}
          maxLength={44}
          spellCheck={false}
          disabled={disabled || saving}
          required
        />
      </label>
      <button
        type="button"
        className={`button smart-toggle${star ? " is-smart" : ""}`}
        aria-pressed={star}
        title={uiText(
          "O engine lê as posições dela a cada 30 s e avisa quando abrem ou fecham",
        )}
        disabled={disabled || saving}
        onClick={() => onStar(!star)}
      >
        <Star size={16} weight={star ? "fill" : "regular"} aria-hidden="true" />{" "}
        {uiText("Seguir em Smart")}
      </button>
      <button
        type="submit"
        className="button primary"
        disabled={disabled || saving || full}
      >
        {existing ? (
          <PencilSimple size={16} aria-hidden="true" />
        ) : (
          <Plus size={16} aria-hidden="true" />
        )}{" "}
        {uiText(
          saving ? "Salvando…" : existing ? "Salvar nome" : "Salvar carteira",
        )}
      </button>
      {full && (
        <p className="wallet-form-full" role="status">
          {uiText(
            `Limite de ${SMART_WALLET_LIMIT} smart wallets. Sem a estrela, ela fica só em Salvas.`,
          )}
        </p>
      )}
    </form>
  );
}
