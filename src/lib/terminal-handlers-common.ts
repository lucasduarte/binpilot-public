/** What the panel API's GET and POST handlers share (terminal-handlers.ts
 * and its terminal-handlers-* modules): the JSON answer and the views that
 * both a read and a change answer with. */
import { NextRequest, NextResponse } from "next/server";
import {
  session,
  sessionMode,
  sessionGrant,
  sessionElevatedUntil,
  isTrustedDevice,
} from "@/lib/auth";
import { vaultStatus, engineVaultGrant } from "@/lib/server-wallet";
import { autoUnlockStatus } from "@/lib/auto-unlock";
import { presentOperations } from "@/lib/server-execution";
import { savedUsdcWorld, usdcEnvOn, usdcWorldState } from "@/lib/usdc-flag";
import {
  usdcStrategiesOf,
  type UsdcWorldView,
} from "@/lib/usdc-world-constants";
import type { IntegrationSettings } from "@/lib/types";
import { integrationSettingsStatus } from "@/lib/runtime-config";
import { telegramPairingStatus } from "@/lib/telegram-store";
import { automationSafetyStatus } from "@/lib/automation-safety";

export const json = (data: unknown) =>
  NextResponse.json(presentOperations(data), {
    headers: { "Cache-Control": "no-store" },
  });

/** What a POST handler of the panel API reads: the request, its path, the
 * parsed body and the session's wallet. */
export type PostArgs = {
  request: NextRequest;
  path: string[];
  body: unknown;
  wallet: string;
};
/** GET /vault view: this browser's session plus the engine's vault state. */
export async function vaultView() {
  let wallet: string | undefined;
  let mode: "external" | "vault" | "local" | null = null;
  try {
    wallet = await session();
    mode = await sessionMode();
  } catch {
    /* locked or no session */
  }
  const status = vaultStatus(await sessionGrant(), wallet);
  const engine = engineVaultGrant();
  const trusted = engine
    ? await isTrustedDevice(engine.wallet)
    : status.address
      ? await isTrustedDevice(status.address)
      : false;
  const auto = autoUnlockStatus();
  return {
    ...status,
    mode,
    elevatedUntil: wallet ? await sessionElevatedUntil() : null,
    engine: {
      unlocked: !!engine,
      source: engine?.source ?? null,
      wallet: engine?.wallet ?? null,
    },
    autoUnlock: {
      available: auto.available,
      keystore: auto.keystoreId,
      enabled: auto.enabled,
      invalid: auto.invalid,
      broken: auto.broken?.reason,
      warnings: auto.warnings.length
        ? auto.warnings.map((warning) => warning.message)
        : undefined,
      off: auto.off,
      declined: auto.declined,
      lockedByUser: auto.lockedByUser,
      lastError:
        auto.lastAttempt && !auto.lastAttempt.ok
          ? auto.lastAttempt.message
          : undefined,
    },
    trustedDevice: trusted,
    localSessionAvailable:
      !!engine && trusted && (!status.unlocked || mode === "external"),
  };
}
export async function safetyView(wallet: string) {
  const status = await automationSafetyStatus(wallet);
  const settings = integrationSettingsStatus();
  // Configured flags only: credentials never leave the server.
  return {
    ...status,
    notifications: {
      telegram: !!settings.telegramConfigured,
      discord: !!settings.discordConfigured,
      webhook: !!settings.webhookConfigured,
    },
  };
}
/** The dollar world's setting for the panel: the effective state, the
 * environment switch and what is saved. */
export function usdcWorldView(): UsdcWorldView {
  const state = usdcWorldState();
  const saved = savedUsdcWorld();
  return {
    ...state,
    strategies: [...state.strategies],
    envOn: usdcEnvOn(),
    ...(saved
      ? {
          saved: {
            ...saved,
            strategies: saved.strategies && usdcStrategiesOf(saved.strategies),
          },
        }
      : {}),
  };
}

/** Settings view plus the Telegram pairing (store), never ids or phone. */
export async function settingsView(
  status: IntegrationSettings = integrationSettingsStatus(),
) {
  if (!status.telegramCommands) return status;
  return {
    ...status,
    telegramCommands: {
      ...status.telegramCommands,
      ...(await telegramPairingStatus()),
    },
  };
}
