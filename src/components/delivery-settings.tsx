"use client";
import { uiText } from "@/lib/i18n";
import { countOf } from "@/lib/plural";
import { HelpLine } from "./help-line";
import { SolAmountInput, lamportsToSol } from "./sol-amount-input";
import type { IntegrationSettings } from "@/lib/types";

/** Delivery tuning edited in Configurações → Conexões do servidor. Backup RPC
 * URLs are write-only here: the server returns hostnames, never the URLs. */
export type DeliveryDraft = {
  jitoTipPercentile: "fixed" | "p50" | "p75" | "p95" | "p99" | "ultra";
  jitoTipMaxLamports: number;
  jitoEarlyRenewal: boolean;
  jitoRpcFanout: boolean;
  senderSwqosOnly: boolean;
  senderTipLamports: number;
  /** One field per backup node; filled fields replace the saved list. */
  backupRpcInputs: string[];
  removeBackupRpcs: boolean;
  /** Sale route of the atomic Zap Out. */
  zapOutSaleRoute: "jupiter" | "meteora" | "best";
};
export const MAX_BACKUP_RPCS = 6;
const SENDER_MIN = { swqos: 5000, max: 1000000 };
export function deliveryDraftFrom(
  settings: IntegrationSettings | null,
): DeliveryDraft {
  const swqos = settings?.senderSwqosOnly ?? true;
  return {
    jitoTipPercentile: settings?.jitoTipPercentile ?? "p75",
    jitoTipMaxLamports: settings?.jitoTipMaxLamports ?? 100000,
    jitoEarlyRenewal: settings?.jitoEarlyRenewal ?? false,
    jitoRpcFanout: settings?.jitoRpcFanout ?? true,
    senderSwqosOnly: swqos,
    senderTipLamports:
      settings?.senderTipLamports ??
      (swqos ? SENDER_MIN.swqos : SENDER_MIN.max),
    backupRpcInputs: [""],
    removeBackupRpcs: false,
    zapOutSaleRoute: settings?.zapOutSaleRoute ?? "jupiter",
  };
}
export function backupRpcList(inputs: string[]) {
  return inputs.map((value) => value.trim()).filter(Boolean);
}
export function senderMinimum(draft: DeliveryDraft) {
  return draft.senderSwqosOnly ? SENDER_MIN.swqos : SENDER_MIN.max;
}
/** Only fields relevant to the selected transport are sent, and the Zap Out
 * sale route only when it differs from the saved one (`saved`, what GET
 * settings answered): a form drawn without the saved settings starts at
 * "jupiter", and a save from it wrote that over a saved "meteora" / "best". */
export function deliveryPatch(
  draft: DeliveryDraft,
  transport: "rpc" | "jito" | "jupiter" | "sender",
  saved: IntegrationSettings | null = null,
) {
  return {
    ...(saved && draft.zapOutSaleRoute !== (saved.zapOutSaleRoute ?? "jupiter")
      ? { zapOutSaleRoute: draft.zapOutSaleRoute }
      : {}),
    ...(transport === "jito"
      ? {
          jitoTipPercentile: draft.jitoTipPercentile,
          jitoTipMaxLamports: draft.jitoTipMaxLamports,
          jitoEarlyRenewal: draft.jitoEarlyRenewal,
          jitoRpcFanout: draft.jitoRpcFanout,
        }
      : {}),
    ...(transport === "sender"
      ? {
          senderSwqosOnly: draft.senderSwqosOnly,
          senderTipLamports: draft.senderTipLamports,
        }
      : {}),
    ...(draft.removeBackupRpcs
      ? { backupRpcUrls: [] }
      : backupRpcList(draft.backupRpcInputs).length
        ? { backupRpcUrls: backupRpcList(draft.backupRpcInputs) }
        : {}),
  };
}
/** "Salvar conexões": only once the saved settings were read (`loaded`).
 * Until then the form shows defaults (transport RPC, tips, the Jupiter
 * route), and a save sent them over what is saved. */
export function connectionsSaveDisabled(input: {
  account: boolean;
  saving: boolean;
  loaded: boolean;
  jitoTip: number;
  draftError: string;
}) {
  return (
    !input.account ||
    input.saving ||
    !input.loaded ||
    !Number.isSafeInteger(input.jitoTip) ||
    input.jitoTip < 1000 ||
    input.jitoTip > 1000000 ||
    !!input.draftError
  );
}
export function deliveryDraftError(
  draft: DeliveryDraft,
  transport: string,
  jitoTip: number,
) {
  if (transport === "jito" && draft.jitoTipPercentile !== "fixed") {
    if (
      !Number.isSafeInteger(draft.jitoTipMaxLamports) ||
      draft.jitoTipMaxLamports < 1000 ||
      draft.jitoTipMaxLamports > 10_000_000
    )
      return "O teto da gorjeta Jito vai de 0.000001 a 0.01 SOL.";
    if (draft.jitoTipMaxLamports < jitoTip)
      return "O teto da gorjeta Jito deve ser maior ou igual à gorjeta mínima.";
  }
  if (
    transport === "sender" &&
    (!Number.isSafeInteger(draft.senderTipLamports) ||
      draft.senderTipLamports < senderMinimum(draft) ||
      draft.senderTipLamports > 10000000)
  )
    return `A gorjeta do Sender vai de ${lamportsToSol(senderMinimum(draft))} a 0.01 SOL.`;
  if (
    !draft.removeBackupRpcs &&
    backupRpcList(draft.backupRpcInputs).length > MAX_BACKUP_RPCS
  )
    return `Informe no máximo ${MAX_BACKUP_RPCS} RPCs de reserva.`;
  return "";
}

export function JitoTipFields({
  draft,
  onChange,
}: {
  draft: DeliveryDraft;
  onChange: (draft: DeliveryDraft) => void;
}) {
  return (
    <>
      <label className="field-label">
        {uiText("Gorjeta dinâmica")}
        <select
          value={draft.jitoTipPercentile}
          onChange={(e) =>
            onChange({
              ...draft,
              jitoTipPercentile: e.target
                .value as DeliveryDraft["jitoTipPercentile"],
            })
          }
        >
          <option value="ultra">
            {uiText("Ultra · 3× p99 (nível Ultra da Meteora)")}
          </option>
          <option value="p99">{uiText("Turbo · p99")}</option>
          <option value="p95">{uiText("Fast · p95")}</option>
          <option value="p75">{uiText("p75")}</option>
          <option value="p50">{uiText("p50")}</option>
          <option value="fixed">{uiText("Fixa · só a gorjeta mínima")}</option>
        </select>
      </label>
      {draft.jitoTipPercentile !== "fixed" && (
        <label className="field-label">
          {uiText("Teto da gorjeta por transação")}
          <SolAmountInput
            lamports={draft.jitoTipMaxLamports}
            minLamports={1000}
            maxLamports={10_000_000}
            onChange={(jitoTipMaxLamports) =>
              onChange({ ...draft, jitoTipMaxLamports })
            }
          />
        </label>
      )}
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={draft.jitoEarlyRenewal}
          onChange={(e) =>
            onChange({ ...draft, jitoEarlyRenewal: e.target.checked })
          }
        />
        {uiText("Renovar cedo quando o Jito recusar o bundle")}
      </label>
      <small>
        {uiText("Mais rápido; depende do status informado pelo Jito.")}
      </small>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={draft.jitoRpcFanout}
          onChange={(e) =>
            onChange({ ...draft, jitoRpcFanout: e.target.checked })
          }
        />
        {uiText("Enviar também pelo RPC")}
      </label>
      <small>
        {uiText(
          "Mais rápido; a cópia pelo RPC não tem a proteção MEV do Jito. Desligado, uma operação de várias transações vai em um lote só do Jito, que espera a validade acabar se perder o leilão.",
        )}
      </small>
    </>
  );
}

export function ZapOutRouteField({
  draft,
  onChange,
  disabled,
}: {
  draft: DeliveryDraft;
  onChange: (draft: DeliveryDraft) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <label className="field-label">
        {uiText("Rota da venda no Zap Out")}
        <select
          value={draft.zapOutSaleRoute}
          disabled={disabled}
          onChange={(e) =>
            onChange({
              ...draft,
              zapOutSaleRoute: e.target
                .value as DeliveryDraft["zapOutSaleRoute"],
            })
          }
        >
          <option value="jupiter">{uiText("Jupiter")}</option>
          <option value="meteora">{uiText("Pool Meteora")}</option>
          <option value="best">{uiText("Melhor cotação")}</option>
        </select>
      </label>
      <HelpLine line="Rota do Zap Out atômico. Sem rota possível, a saída segue por etapas, vendendo pela Jupiter.">
        {uiText(
          "Vale para o Zap Out atômico (uma transação). Pool Meteora vende o token direto na pool da própria posição quando ela é par com SOL. Em qualquer rota, a prévia da saída e o piso do mínimo da venda vêm da cotação da Jupiter: com a Jupiter fora do ar, no limite de consultas ou sem chave, nenhuma rota atômica é montada. Melhor cotação consulta as duas e usa o maior mínimo; se uma falhar, tenta a outra. Sem rota possível, a saída segue por etapas, vendendo pela Jupiter (por isso a chave Jupiter continua necessária).",
        )}
      </HelpLine>
    </>
  );
}

export function SenderFields({
  draft,
  onChange,
}: {
  draft: DeliveryDraft;
  onChange: (draft: DeliveryDraft) => void;
}) {
  return (
    <>
      <label className="field-label">
        {uiText("Rota do Helius Sender")}
        <select
          value={draft.senderSwqosOnly ? "swqos" : "max"}
          onChange={(e) => {
            const swqos = e.target.value === "swqos";
            const minimum = swqos ? SENDER_MIN.swqos : SENDER_MIN.max;
            onChange({
              ...draft,
              senderSwqosOnly: swqos,
              senderTipLamports: Math.max(minimum, draft.senderTipLamports),
            });
          }}
        >
          <option value="swqos">
            {uiText("Só SWQOS · gorjeta mín. 0.000005 SOL")}
          </option>
          <option value="max">
            {uiText("Sender Max · gorjeta mín. 0.001 SOL")}
          </option>
        </select>
      </label>
      <label className="field-label">
        {uiText("Gorjeta do Sender por transação")}
        <SolAmountInput
          lamports={draft.senderTipLamports}
          maxLamports={10_000_000}
          onChange={(senderTipLamports) =>
            onChange({ ...draft, senderTipLamports })
          }
        />
      </label>
    </>
  );
}

export function BackupRpcFields({
  draft,
  onChange,
  hosts,
}: {
  draft: DeliveryDraft;
  onChange: (draft: DeliveryDraft) => void;
  hosts: string[];
}) {
  const inputs = draft.backupRpcInputs.length ? draft.backupRpcInputs : [""];
  const set = (backupRpcInputs: string[]) =>
    onChange({ ...draft, backupRpcInputs });
  return (
    <div className="node-list">
      <div className="node-list-head">
        <span>{uiText("Reservas")}</span>
        <small>
          {uiText(
            `${countOf(hosts.length, "salva", "salvas")} · até ${MAX_BACKUP_RPCS}`,
          )}
        </small>
      </div>
      {inputs.map((value, index) => (
        <div className="node-row" key={index}>
          <input
            type="url"
            autoComplete="off"
            spellCheck={false}
            disabled={draft.removeBackupRpcs}
            aria-label={uiText(`RPC de reserva ${index + 1}`)}
            placeholder={uiText(
              `https://rpc-reserva-${index + 1}.com/?api-key=…`,
            )}
            value={value}
            onChange={(e) =>
              set(inputs.map((v, i) => (i === index ? e.target.value : v)))
            }
          />
          {inputs.length > 1 && (
            <button
              type="button"
              className="icon-button"
              aria-label={uiText(`Remover campo ${index + 1}`)}
              onClick={() => set(inputs.filter((_, i) => i !== index))}
            >
              {uiText("×")}
            </button>
          )}
        </div>
      ))}
      <div className="node-list-actions">
        {inputs.length < MAX_BACKUP_RPCS && (
          <button
            type="button"
            className="text-button"
            disabled={draft.removeBackupRpcs}
            onClick={() => set([...inputs, ""])}
          >
            {uiText("+ Adicionar nó")}
          </button>
        )}
        {hosts.length > 0 && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={draft.removeBackupRpcs}
              onChange={(e) =>
                onChange({ ...draft, removeBackupRpcs: e.target.checked })
              }
            />
            {uiText("Remover todas")}
          </label>
        )}
      </div>
    </div>
  );
}

const TIP_LEVEL: Record<
  NonNullable<IntegrationSettings["jitoTipPercentile"]>,
  string
> = {
  ultra: "Ultra (3× p99)",
  p99: "Turbo (p99)",
  p95: "Fast (p95)",
  p75: "p75",
  p50: "p50",
  fixed: "fixa",
};
/** What is on in the configuration file: read only here, in plain words. */
export function ExecutionFlags({
  flags,
}: {
  flags: IntegrationSettings["executionFlags"];
}) {
  if (!flags) return null;
  const items = [
    ["Transações V1", flags.v1, "ligadas", "desligadas"],
    ["Gorjeta Jito que se ajusta", flags.adaptiveTip, "ligada", "desligada"],
    [
      "Reshape refeito quando o preço anda",
      flags.reshapeRetry,
      "ligado",
      "desligado",
    ],
  ] as const;
  return (
    <div className="execution-flags">
      <ul>
        {items.map(([label, value, on, off]) => (
          <li key={label}>
            {uiText(label)} <strong>{uiText(value ? on : off)}</strong>
          </li>
        ))}
      </ul>
      <small>
        {uiText("Só leitura: muda no arquivo de configuração do BinPilot.")}
      </small>
    </div>
  );
}

/** "Hoje: Jito, gorjeta p75 de 0.00001 SOL até 0.0001 SOL · RPC próprio": how
 * the saved settings send now (never the draft being edited). Empty until
 * the saved settings are read. */
export function deliveryToday(settings: IntegrationSettings | null) {
  if (!settings) return "";
  const sol = (lamports: number) => `${lamportsToSol(lamports)} SOL`;
  const transport = settings.transactionTransport ?? "rpc";
  // The server's defaults (runtime-config.ts) when a value is missing.
  const minimum = settings.jitoTipLamports ?? 10000;
  const level = settings.jitoTipPercentile ?? "p75";
  const send =
    transport === "jito"
      ? level === "fixed"
        ? `Jito, gorjeta fixa de ${sol(minimum)}`
        : `Jito, gorjeta ${TIP_LEVEL[level]} de ${sol(minimum)} até ${sol(Math.max(minimum, settings.jitoTipMaxLamports ?? 100000))}`
      : transport === "jupiter"
        ? "Jupiter, sem gorjeta"
        : transport === "sender"
          ? `Helius Sender${settings.senderSwqosOnly === false ? " Max" : ""}, gorjeta de ${sol(settings.senderTipLamports ?? (settings.senderSwqosOnly === false ? SENDER_MIN.max : SENDER_MIN.swqos))}`
          : "RPC, taxa de prioridade ajustada ao momento, sem gorjeta";
  return `Hoje: ${send} · ${settings.rpcConfigured ? "RPC próprio" : "RPC público"}`;
}
/** The "?" of Envio: what each mode does, in the owner's words. */
export const DELIVERY_MODES_HELP = [
  "RPC: envia pelo RPC configurado, com a taxa de prioridade ajustada ao momento. Sem gorjeta.",
  "Jito: envia em bundle aos validadores do Jito, com gorjeta e proteção contra sandwich (MEV). Na gorjeta dinâmica, pN é o percentil das gorjetas recentes do Jito: p50 é a do meio, p99 fica acima de 99% delas e Ultra paga 3× o p99. O teto limita qualquer uma.",
  "Jupiter: exige chave da Jupiter. Sem gorjeta. As taxas de rede e prioridade continuam valendo.",
  "Helius Sender: envia direto aos validadores pela Helius. Só SWQOS tem gorjeta mínima de 0.000005 SOL; Sender Max, de 0.001 SOL.",
];
