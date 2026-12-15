"use client";
import { LanguageSwitch } from "../language-switch";
import { uiText } from "@/lib/i18n";
import { HelpLine } from "../help-line";
import { ScannerSettings } from "../scanner-settings";
import {
  SettingsCard,
  SettingsGroup,
  SettingsSectionLink,
  SettingsTabs,
} from "../settings-group";
import { Wallet, Lightning, Warning } from "@phosphor-icons/react";
import { useState } from "react";
import { ServicesPanel } from "../services-panel";
import { AuditTerminal } from "../audit-terminal";
import { RpcCreditsPanel } from "../rpc-credits";
import {
  AutomationPauseControl,
  AutomationProtectionSettings,
  NotificationSettings,
} from "../automation-safety";
import { VolumeAlertSettings } from "../volume-alert-settings";
import { UsdcWorldSection } from "../usdc-world-section";
import {
  BackupRpcFields,
  DELIVERY_MODES_HELP,
  deliveryDraftError,
  deliveryToday,
  JitoTipFields,
  SenderFields,
  ZapOutRouteField,
} from "../delivery-settings";
import { ConnectionsHealth } from "../connections-health";
import { OpeningCheckSettings } from "../opening-checks";
import { ExecutionDiagnostics } from "../execution-diagnostics";
import { api } from "@/lib/terminal-api";
import { EnginePanel, VaultControls } from "../engine-status";
import { formatNumber } from "@/lib/display-format";
import { Instrument, InstrumentStrip } from "../terminal-presentation";
import { SolAmountInput } from "../sol-amount-input";
import { RpcNodeTest } from "../rpc-node-test";
import { RpcNodeFields, type RpcNodesView } from "../rpc-node-fields";
import {
  OPENING_TOLERANCE_BINS,
  RECOMMENDED_SLIPPAGE_BPS,
  openingTolerance,
} from "@/lib/opening-tolerance";
import { number } from "./terminal-helpers";
import type {
  AlertRule,
  IntegrationSettings,
  Operation,
  Pool,
  Position,
  ServerVaultStatus,
  ServicesSnapshot,
} from "@/lib/types";
import type { DeliveryDraft } from "../delivery-settings";
import type { useEngineStatus } from "../engine-status";
import type { Poll } from "../shared-poll";
import type { Dispatch, SetStateAction } from "react";
import type { TerminalTab } from "@/lib/terminal-routes";
import type { UsdcWorldLite } from "../usdc-ui";

/** The tabs of Configurações, in their order. */
export const SETTINGS_TABS = [
  { id: "operation", label: "Operação" },
  { id: "security", label: "Segurança" },
  { id: "connections", label: "Conexões" },
  { id: "notifications", label: "Notificações" },
  { id: "scanner", label: "Scanner" },
] as const;
export type SettingsTabId = (typeof SETTINGS_TABS)[number]["id"];

/** Sistema: Serviços (engine, vault, services, automations), Configurações
 * (operation, security, connections, notifications and scanner tabs) and
 * Terminal. */
export function SystemPages({
  account,
  applyVaultStatus,
  bundleRpcInput,
  config,
  configureFastReshape,
  connectionError,
  connectionsBase,
  connectionsKey,
  defaultRpc,
  deliveryDraft,
  depositMinBins,
  engine,
  fastReshapeLabel,
  hidden,
  integrationSettings,
  jitoRegion,
  jitoTip,
  jupiterKeyInput,
  loadRpcNodes,
  rpcNodes,
  openExitOperation,
  operations,
  performanceMetrics,
  poolList,
  positions,
  priority,
  removeBundleRpc,
  removeJupiterKey,
  rpcUrlInput,
  rules,
  saveConnections,
  savedPreferences,
  savedRules,
  savingConnections,
  servicesPoll,
  setBundleRpcInput,
  setDefaultRpc,
  setDeliveryDraft,
  setDepositMinBins,
  setError,
  setIntegrationSettings,
  setJitoRegion,
  setJitoTip,
  setJupiterKeyInput,
  setPriority,
  setRemoveBundleRpc,
  setRemoveJupiterKey,
  setRpcUrlInput,
  setRules,
  setSavedPreferences,
  setSavedRules,
  setSlippage,
  setTab,
  setTransactionTransport,
  setUsdcWorld,
  setWalletDialog,
  settingsTab,
  setSettingsTab,
  signingMode,
  slippage,
  storePreferences,
  tab,
  transactionTransport,
  vaultAddress,
  vaultLocked,
  vaultOpenHere,
  vaultStatus,
}: {
  account: { address: string } | null;
  applyVaultStatus: (status: ServerVaultStatus) => void;
  bundleRpcInput: string;
  config: {
    network: string;
    maxInitialBins: number;
    jupiterConfigured: boolean;
    rpcConfigured: boolean;
    storage: string;
  };
  configureFastReshape: () => void;
  connectionError: string;
  connectionsBase: string;
  connectionsKey: string;
  defaultRpc: boolean;
  deliveryDraft: DeliveryDraft;
  depositMinBins: boolean;
  engine: ReturnType<typeof useEngineStatus>;
  fastReshapeLabel: string;
  hidden: boolean;
  integrationSettings: IntegrationSettings | null;
  jitoRegion: "mainnet" | "ny" | "amsterdam" | "frankfurt" | "tokyo";
  jitoTip: number;
  jupiterKeyInput: string;
  loadRpcNodes: (
    rpcSource: "application" | "environment" | "default",
    stopped?: () => boolean,
    reveal?: boolean,
  ) => Promise<void>;
  rpcNodes: RpcNodesView | null;
  openExitOperation: (id: string) => Promise<void>;
  settingsTab: SettingsTabId;
  setSettingsTab: (tab: SettingsTabId) => void;
  operations: Operation[];
  performanceMetrics: {
    providers: {
      provider: "rpc" | "jito" | "jupiter" | "sender" | "jupiter-execute";
      sent: number;
      confirmed: number;
      p50Ms: number | undefined;
      p95Ms: number | undefined;
    }[];
    phases: {
      build: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      prepare: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      walletApproval: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      rpcBuildQueue: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      rpcPrepareQueue: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      rpcSendQueue: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      quote: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      sign: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      simulation: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      queue: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      send: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      total: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
      workflow: {
        samples: number;
        missing: number;
        p50Ms: number | undefined;
        p95Ms: number | undefined;
      };
    };
    samples: number;
    p50Ms: number | undefined;
    p95Ms: number | undefined;
    savedTransactions: number;
    rebroadcasts: number;
    failedAttempts: number;
  };
  poolList: Pool[];
  positions: Position[];
  priority: number;
  removeBundleRpc: boolean;
  removeJupiterKey: boolean;
  rpcUrlInput: string;
  rules: AlertRule;
  saveConnections: () => Promise<void>;
  savedPreferences: {
    slippage: number;
    priority: number;
    depositMinBins: boolean;
  };
  savedRules: AlertRule;
  savingConnections: boolean;
  servicesPoll: Poll<ServicesSnapshot>;
  setBundleRpcInput: Dispatch<SetStateAction<string>>;
  setDefaultRpc: Dispatch<SetStateAction<boolean>>;
  setDeliveryDraft: Dispatch<SetStateAction<DeliveryDraft>>;
  setDepositMinBins: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  setIntegrationSettings: Dispatch<SetStateAction<IntegrationSettings | null>>;
  setJitoRegion: Dispatch<
    SetStateAction<"mainnet" | "ny" | "amsterdam" | "frankfurt" | "tokyo">
  >;
  setJitoTip: Dispatch<SetStateAction<number>>;
  setJupiterKeyInput: Dispatch<SetStateAction<string>>;
  setPriority: Dispatch<SetStateAction<number>>;
  setRemoveBundleRpc: Dispatch<SetStateAction<boolean>>;
  setRemoveJupiterKey: Dispatch<SetStateAction<boolean>>;
  setRpcUrlInput: Dispatch<SetStateAction<string>>;
  setRules: Dispatch<SetStateAction<AlertRule>>;
  setSavedPreferences: Dispatch<
    SetStateAction<{
      slippage: number;
      priority: number;
      depositMinBins: boolean;
    }>
  >;
  setSavedRules: Dispatch<SetStateAction<AlertRule>>;
  setSlippage: Dispatch<SetStateAction<number>>;
  setTab: (next: TerminalTab) => void;
  setTransactionTransport: Dispatch<
    SetStateAction<"rpc" | "jito" | "jupiter" | "sender">
  >;
  setUsdcWorld: Dispatch<SetStateAction<UsdcWorldLite>>;
  setWalletDialog: Dispatch<SetStateAction<boolean>>;
  signingMode: "vault" | "external";
  slippage: number;
  storePreferences: (part: Record<string, unknown>) => void;
  tab: TerminalTab;
  transactionTransport: "rpc" | "jito" | "jupiter" | "sender";
  vaultAddress: string;
  vaultLocked: () => void;
  vaultOpenHere: boolean;
  vaultStatus: ServerVaultStatus | null;
}) {
  // Which tabs hold an edit not saved yet (each group tells its own).
  const [dirtyTabs, setDirtyTabs] = useState<Record<string, boolean>>({});
  const markDirty = (id: SettingsTabId, dirty: boolean) =>
    setDirtyTabs((tabs) =>
      !!tabs[id] === dirty ? tabs : { ...tabs, [id]: dirty },
    );
  return (
    <>
      {tab === "services" && account && (
        <AutomationPauseControl
          wallet={account.address}
          canResume={signingMode === "vault"}
        />
      )}
      {tab === "services" && (
        <EnginePanel
          view={engine.view}
          onReload={() => void engine.reload()}
          onUnlock={() => setWalletDialog(true)}
          canControl={!!account && signingMode === "vault"}
        />
      )}
      {tab === "services" && <RpcCreditsPanel />}
      {tab === "services" && vaultAddress && (
        <VaultControls
          status={vaultStatus}
          canManage={!!account && signingMode === "vault"}
          onStatus={applyVaultStatus}
          onLocked={vaultLocked}
        />
      )}
      {tab === "services" && (
        <ServicesPanel
          services={servicesPoll}
          wallet={account?.address}
          pools={[...poolList, ...positions.map((p) => p.pool)]}
          hidden={hidden}
          onUnlock={() => setWalletDialog(true)}
          onOperation={(id) => void openExitOperation(id)}
          onAudit={() => setTab("audit")}
        />
      )}
      {tab === "services" && (
        <>
          {performanceMetrics.samples > 0 && (
            <InstrumentStrip label="Confirmação das transações">
              <Instrument
                label="Confirmação p50"
                value={`${number(performanceMetrics.p50Ms! / 1000, 2)} s`}
                sub={`${performanceMetrics.samples} transações`}
              />
              <Instrument
                label="Confirmação p95"
                value={`${number(performanceMetrics.p95Ms! / 1000, 2)} s`}
              />
              <Instrument
                label="Transações economizadas"
                value={String(performanceMetrics.savedTransactions)}
              />
              <Instrument
                label="Reenvios"
                value={String(performanceMetrics.rebroadcasts)}
                sub={`${performanceMetrics.failedAttempts} falhas`}
              />
            </InstrumentStrip>
          )}
          <details className="review-details">
            <summary>{uiText("Diagnóstico de execução")}</summary>
            <ExecutionDiagnostics operations={operations} />
          </details>
        </>
      )}
      {tab === "settings" && (
        <div className="settings-page">
          <LanguageSwitch expanded />
          <div className="config-grid">
            <div>
              <small>{uiText("Rede")}</small>
              <strong>{uiText(config.network)}</strong>
            </div>
            <div>
              <small>{uiText("Persistência")}</small>
              <strong>{uiText(config.storage)}</strong>
            </div>
            <div>
              <small>{uiText("RPC")}</small>
              <strong>
                {config.rpcConfigured
                  ? uiText("Configurado")
                  : uiText("Público padrão")}
              </strong>
            </div>
            <div>
              <small>{uiText("Jupiter")}</small>
              <strong>
                {config.jupiterConfigured
                  ? uiText("Configurado")
                  : uiText("Chave necessária")}
              </strong>
            </div>
          </div>
          <SettingsTabs
            tabs={SETTINGS_TABS.map((item) => ({
              ...item,
              dirty: dirtyTabs[item.id],
              alert: item.id === "connections" && !!connectionError,
            }))}
            active={settingsTab}
            onSelect={(id) => setSettingsTab(id as SettingsTabId)}
          />
          <SettingsGroup
            id="settings-operation"
            tab="operation"
            hint="Tolerância de preço, taxa de prioridade, Modo rápido, limites de entrada"
            active={settingsTab === "operation"}
            onDirtyChange={(dirty) => markDirty("operation", dirty)}
            saveLabel="Salvar"
          >
            <SettingsSectionLink
              label="Limites das operações"
              dirty={() =>
                JSON.stringify({ slippage, priority, depositMinBins }) !==
                JSON.stringify(savedPreferences)
              }
              save={() => {
                storePreferences({ slippage, priority, depositMinBins });
                setSavedPreferences({ slippage, priority, depositMinBins });
              }}
            />
            <SettingsCard
              title={uiText("Limites das operações")}
              status={`${formatNumber(slippage / 100)}% de tolerância`}
            >
              <label className="field-label">
                {uiText("Tolerância de preço (slippage)")}{" "}
                <span>
                  {formatNumber(slippage / 100)}
                  {uiText("% · recomendado")}{" "}
                  {formatNumber(RECOMMENDED_SLIPPAGE_BPS / 100)}%
                </span>
                <input
                  type="range"
                  min="1"
                  max="500"
                  list="slippage-recommended"
                  value={slippage}
                  onChange={(e) => setSlippage(Number(e.target.value))}
                />
              </label>
              <datalist id="slippage-recommended">
                <option value={RECOMMENDED_SLIPPAGE_BPS} />
              </datalist>
              {slippage > RECOMMENDED_SLIPPAGE_BPS && (
                <div className="notice amber" role="note">
                  <Warning size={20} aria-hidden="true" />
                  <span>
                    {uiText(
                      "Acima do recomendado: a operação aceita um preço pior antes de falhar.",
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSlippage(RECOMMENDED_SLIPPAGE_BPS)}
                  >
                    {uiText("Usar")}{" "}
                    {formatNumber(RECOMMENDED_SLIPPAGE_BPS / 100)}%
                  </button>
                </div>
              )}
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={depositMinBins}
                  onChange={(e) => setDepositMinBins(e.target.checked)}
                />
                {uiText("Abrir e adicionar com no mínimo")}{" "}
                {uiText(OPENING_TOLERANCE_BINS)}{" "}
                {uiText("bins de tolerância de preço")}
              </label>
              <HelpLine
                line={`Num depósito ${formatNumber(slippage / 100)}% são ${openingTolerance(slippage, 20, { floor: false }).bins} bin(s) em bin step 20; a revisão mostra o valor usado.`}
              >
                {uiText(
                  "Num depósito a tolerância vira o número de bins que o preço pode andar antes de a transação chegar:",
                )}{" "}
                {formatNumber(slippage / 100)}
                {uiText("% são")}{" "}
                {uiText(openingTolerance(slippage, 20, { floor: false }).bins)}{" "}
                {uiText("bin(s) em bin step 20 e")}{" "}
                {uiText(openingTolerance(slippage, 100, { floor: false }).bins)}{" "}
                {uiText(
                  "bin(s) em bin step 100. A revisão mostra o valor usado, em bins e em percentual.",
                )}
              </HelpLine>
              <label className="field-label">
                {uiText("Taxa de prioridade máx. por transação")}
                <SolAmountInput
                  lamports={priority}
                  maxLamports={1_000_000}
                  onChange={setPriority}
                />
              </label>
            </SettingsCard>
            <SettingsCard
              title={uiText("Fast reshape")}
              status={fastReshapeLabel}
              actions={
                <button
                  type="button"
                  className="button small action-amber"
                  onClick={configureFastReshape}
                >
                  <Lightning size={14} aria-hidden="true" />{" "}
                  {uiText("Configurar")}
                </button>
              }
            >
              <small className="muted">
                {uiText(
                  "A forma e o modo que o Fast reshape usa nas posições.",
                )}
              </small>
            </SettingsCard>
            <OpeningCheckSettings wallet={account?.address} />
          </SettingsGroup>
          <SettingsGroup
            id="settings-security"
            tab="security"
            hint="Pausa global, perdas, alertas, pools em dólar"
            active={settingsTab === "security"}
            onDirtyChange={(dirty) => markDirty("security", dirty)}
            saveLabel="Salvar"
          >
            <AutomationProtectionSettings
              wallet={account?.address}
              canEdit={!!account && signingMode === "vault"}
              onManagePause={() => setTab("services")}
            />
            <SettingsSectionLink
              label="Alertas operacionais"
              dirty={() => JSON.stringify(rules) !== JSON.stringify(savedRules)}
              save={async () => {
                if (account) await api("rules", rules);
                storePreferences({ rules });
                setSavedRules(rules);
              }}
            />
            <SettingsCard
              title={uiText("Alertas operacionais")}
              status={rules.enabled ? "Ligados" : "Desligados"}
            >
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={rules.enabled}
                  onChange={(e) =>
                    setRules({ ...rules, enabled: e.target.checked })
                  }
                />
                {uiText("Monitorar faixa e liquidez")}
              </label>
              <div className="form-grid">
                <label className="field-label">
                  {uiText("Proximidade da borda (%)")}
                  <input
                    type="number"
                    min="0"
                    max="50"
                    value={rules.edgePercent}
                    onChange={(e) =>
                      setRules({
                        ...rules,
                        edgePercent: Number(e.target.value),
                      })
                    }
                  />
                </label>
                <label className="field-label">
                  {uiText("Liquidez mínima (USD)")}
                  <input
                    type="number"
                    min="0"
                    value={rules.minLiquidityUsd}
                    onChange={(e) =>
                      setRules({
                        ...rules,
                        minLiquidityUsd: Number(e.target.value),
                      })
                    }
                  />
                </label>
              </div>
            </SettingsCard>
            <VolumeAlertSettings
              wallet={account?.address}
              canEdit={vaultOpenHere}
              noChannel={
                !!integrationSettings &&
                !integrationSettings.telegramConfigured &&
                !integrationSettings.discordConfigured &&
                !integrationSettings.webhookConfigured
              }
            />
            <UsdcWorldSection canEdit={vaultOpenHere} onState={setUsdcWorld} />
          </SettingsGroup>
          <SettingsGroup
            id="settings-connections"
            tab="connections"
            hint="RPC, Jupiter, envio e chaves"
            active={settingsTab === "connections"}
            onDirtyChange={(dirty) => markDirty("connections", dirty)}
            saveLabel="Salvar"
          >
            <SettingsSectionLink
              label="RPC, Jupiter e envio"
              dirty={() =>
                !!connectionsBase && connectionsKey !== connectionsBase
              }
              save={saveConnections}
            />
            {connectionError && (
              <div className="error-banner settings-wide" role="alert">
                {uiText(connectionError)}
              </div>
            )}
            <SettingsCard
              title={uiText("Nós RPC")}
              status={
                integrationSettings
                  ? `Em uso: ${integrationSettings.rpcHost}${integrationSettings.rpcSource === "environment" ? " · .env.local" : ""}`
                  : undefined
              }
              className="connection-settings"
            >
              <RpcNodeFields
                nodes={rpcNodes}
                onReveal={() =>
                  void loadRpcNodes(
                    integrationSettings?.rpcSource ?? "default",
                    undefined,
                    true,
                  )
                }
              >
                <label className="field-label">
                  {uiText("Principal")}
                  <input
                    type="url"
                    placeholder={uiText(
                      "https://seu-provedor-rpc.com/?api-key=…",
                    )}
                    value={rpcUrlInput}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={savingConnections || defaultRpc}
                    onChange={(e) => setRpcUrlInput(e.target.value)}
                  />
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={defaultRpc}
                    disabled={savingConnections}
                    onChange={(e) => setDefaultRpc(e.target.checked)}
                  />
                  {uiText("Usar RPC público padrão")}
                </label>
                {defaultRpc && (
                  <small className="amber-text">
                    {uiText(
                      "O RPC público limita as consultas e perde transações quando a rede está cheia. Use um RPC próprio para operar.",
                    )}
                  </small>
                )}
                <BackupRpcFields
                  draft={deliveryDraft}
                  onChange={setDeliveryDraft}
                  hosts={integrationSettings?.backupRpcHosts ?? []}
                />
                <label className="field-label">
                  {uiText("Simulação de bundle (Jito)")}
                  <input
                    type="url"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={removeBundleRpc}
                    value={bundleRpcInput}
                    onChange={(e) => setBundleRpcInput(e.target.value)}
                    placeholder={uiText(
                      "https://seu-rpc-com-suporte-a-bundles",
                    )}
                  />
                </label>
                {integrationSettings?.bundleSimulationConfigured && (
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={removeBundleRpc}
                      onChange={(e) => setRemoveBundleRpc(e.target.checked)}
                    />
                    {uiText("Remover RPC de simulação de bundles")}
                  </label>
                )}
              </RpcNodeFields>
              <RpcNodeTest
                drafts={[
                  defaultRpc ? "" : rpcUrlInput,
                  ...deliveryDraft.backupRpcInputs,
                  bundleRpcInput,
                ]}
              />
            </SettingsCard>
            <SettingsCard
              title={uiText("Envio")}
              status={deliveryToday(integrationSettings) || undefined}
              className="connection-settings"
            >
              <details className="settings-help">
                <summary
                  aria-label={uiText("Como funciona cada modo de envio")}
                >
                  {uiText("? Como funciona cada modo")}
                </summary>
                <ul>
                  {DELIVERY_MODES_HELP.map((line) => (
                    <li key={line}>{uiText(line)}</li>
                  ))}
                </ul>
              </details>
              <label className="field-label">
                {uiText("Modo")}
                <select
                  value={transactionTransport}
                  disabled={savingConnections}
                  onChange={(e) =>
                    setTransactionTransport(
                      e.target.value as typeof transactionTransport,
                    )
                  }
                >
                  <option value="rpc">
                    {uiText("RPC · taxas adaptativas")}
                  </option>
                  <option value="jito">
                    {uiText("Jito · bundles e envio direto")}
                  </option>
                  <option value="jupiter">
                    {uiText("Jupiter · envio acelerado")}
                  </option>
                  <option value="sender">
                    {uiText("Helius Sender · envio direto a validadores")}
                  </option>
                </select>
              </label>
              {transactionTransport === "jupiter" && (
                <p className="muted">
                  {uiText(
                    "Requer chave Jupiter. Gorjeta de 0.001 SOL por transação.",
                  )}
                </p>
              )}
              {transactionTransport === "jito" && (
                <>
                  <label className="field-label">
                    {uiText("Gorjeta mínima Jito por transação")}
                    <SolAmountInput
                      lamports={jitoTip}
                      minLamports={1000}
                      maxLamports={1_000_000}
                      onChange={setJitoTip}
                    />
                  </label>
                  <JitoTipFields
                    draft={deliveryDraft}
                    onChange={setDeliveryDraft}
                  />
                  <label className="field-label">
                    {uiText("Região Jito")}
                    <select
                      value={jitoRegion}
                      onChange={(e) =>
                        setJitoRegion(e.target.value as typeof jitoRegion)
                      }
                    >
                      <option value="mainnet">{uiText("Automática")}</option>
                      <option value="ny">{uiText("Nova York")}</option>
                      <option value="amsterdam">{uiText("Amsterdã")}</option>
                      <option value="frankfurt">{uiText("Frankfurt")}</option>
                      <option value="tokyo">{uiText("Tóquio")}</option>
                    </select>
                  </label>
                </>
              )}
              {transactionTransport === "sender" && (
                <SenderFields
                  draft={deliveryDraft}
                  onChange={setDeliveryDraft}
                />
              )}
              <h4 className="settings-section-title">{uiText("Zap Out")}</h4>
              <ZapOutRouteField
                draft={deliveryDraft}
                onChange={setDeliveryDraft}
                disabled={savingConnections}
              />
              {deliveryDraftError(
                deliveryDraft,
                transactionTransport,
                jitoTip,
              ) && (
                <p className="field-error" role="alert">
                  {uiText(
                    deliveryDraftError(
                      deliveryDraft,
                      transactionTransport,
                      jitoTip,
                    ),
                  )}
                </p>
              )}
            </SettingsCard>
            <SettingsCard
              title={uiText("Chaves e carteira")}
              status={
                config.jupiterConfigured ? "Jupiter configurada" : "Sem Jupiter"
              }
              className="connection-settings"
              actions={
                <button
                  className="button small"
                  type="button"
                  onClick={() => {
                    setWalletDialog(true);
                    setError("");
                  }}
                >
                  <Wallet size={14} aria-hidden="true" />{" "}
                  {uiText("Gerenciar carteira")}
                </button>
              }
            >
              <label className="field-label">
                {uiText("Chave API Jupiter")}
                <input
                  type="password"
                  placeholder={
                    config.jupiterConfigured
                      ? uiText("Chave já salva · cole para substituir")
                      : uiText("Cole sua chave Jupiter")
                  }
                  autoComplete="new-password"
                  spellCheck={false}
                  value={jupiterKeyInput}
                  disabled={savingConnections || removeJupiterKey}
                  onChange={(e) => setJupiterKeyInput(e.target.value)}
                />
              </label>
              {config.jupiterConfigured && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={removeJupiterKey}
                    disabled={savingConnections}
                    onChange={(e) => setRemoveJupiterKey(e.target.checked)}
                  />
                  {uiText("Remover chave Jupiter")}
                </label>
              )}
              {!account && (
                <p className="muted">
                  {uiText("Conecte uma carteira para salvar.")}
                </p>
              )}
              {account && !integrationSettings && !connectionError && (
                <p className="muted" role="status">
                  {uiText(
                    "Lendo as conexões salvas… Salvar fica disponível depois.",
                  )}
                </p>
              )}
            </SettingsCard>
            <ConnectionsHealth />
          </SettingsGroup>
          <SettingsGroup
            id="settings-notifications"
            tab="notifications"
            hint="Telegram, Discord e Webhook"
            active={settingsTab === "notifications"}
            onDirtyChange={(dirty) => markDirty("notifications", dirty)}
            saveLabel="Salvar"
          >
            <NotificationSettings
              canEdit={!!account && signingMode === "vault"}
              settings={integrationSettings}
              onSettings={setIntegrationSettings}
            />
          </SettingsGroup>
          <SettingsGroup
            id="settings-scanner"
            tab="scanner"
            hint="Chaves de integração do Scanner"
            active={settingsTab === "scanner"}
            onDirtyChange={(dirty) => markDirty("scanner", dirty)}
            saveLabel="Salvar"
          >
            <ScannerSettings />
          </SettingsGroup>
        </div>
      )}
      {tab === "audit" && (
        <AuditTerminal
          key={account?.address || "locked"}
          wallet={account?.address}
          hidden={hidden}
        />
      )}
    </>
  );
}
