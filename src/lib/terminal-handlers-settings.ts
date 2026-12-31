/** The panel API's settings and preferences changes (POST), split out of
 * handlePOST in terminal-handlers.ts. */
import { tokenSentiment, type TokenSentiment } from "@/lib/token-sentiment";
import { z } from "zod";
import { sessionGrant, assertElevated, sessionElevated } from "@/lib/auth";
import {
  dualPanelControl,
  dualPanelOpen,
  enginePanelDeps,
} from "@/lib/auto-grid-dual-panel";
import { requireLoopback, assertVaultUnlocked } from "@/lib/server-wallet";
import { get, put, appendSystemEvent } from "@/lib/store";
import { saveOpeningSettings } from "@/lib/opening-checks-io";
import { saveVolumeAlert, volumeAlertInputSchema } from "@/lib/volume-alert";
import { maskRpcNode, testRpcNodes } from "@/lib/rpc-nodes";
import { saveUsdcWorldSettings, savedUsdcWorld } from "@/lib/usdc-flag";
import type { UsdcWorldView } from "@/lib/usdc-world-constants";
import {
  saveIntegrationSettings,
  telegramCommandSettings,
} from "@/lib/runtime-config";
import { clearOwner } from "@/lib/telegram-store";
import {
  activateKillSwitch,
  autoTripSchema,
  saveAutoTripConfig,
} from "@/lib/automation-safety";
import { resumeAutomations } from "@/lib/automation-resume";
import { sendTestNotification } from "@/lib/notify";
import {
  assertOwnerSession,
  json,
  type PostArgs,
  safetyView,
  settingsView,
  usdcWorldView,
} from "./terminal-handlers-common";

const usdcWorldSaveSchema = z
  .object({
    enabled: z.boolean().optional(),
    gridEnabled: z.boolean().optional(),
    sellEnabled: z.boolean().optional(),
    // Optional safety nets: 0 removes the cap (= no limit), no ceiling.
    maxOpenUsd: z.number().min(0).finite().optional(),
    maxTotalUsd: z.number().min(0).finite().optional(),
    maxBuyUsd: z.number().min(0).finite().optional(),
    strategies: z
      .array(z.enum(["accumulate", "autogrid"]))
      .min(1)
      .max(2)
      .optional(),
  })
  .strict();
/** Merges the panel's change into the saved file (the file is replaced whole,
 * atomically; keys the panel does not edit, like the phase 3 exits, stay) and
 * saves it through the helper (a cap of 0 is dropped = no limit). */
function saveUsdcWorldFromPanel(body: unknown): UsdcWorldView {
  const change = usdcWorldSaveSchema.parse(body);
  saveUsdcWorldSettings({ ...savedUsdcWorld(), ...change });
  return usdcWorldView();
}
async function unpairTelegram(wallet: string, reason: string) {
  await clearOwner();
  await appendSystemEvent({
    wallet,
    category: "system",
    level: "info",
    message: "Telegram: pareamento removido",
    data: { reason },
  });
}
/** POST of the owner's settings and protections: sentiments, RPC nodes,
 * integration settings, Telegram and the automation safety. Undefined for
 * any other path. */
export async function postSettings({ request, path, body, wallet }: PostArgs) {
  if (path[0] === "sentiments") {
    requireLoopback(request.url, request.headers.get("host"));
    // Spends the owner's paid provider keys: vault/local sessions only.
    assertVaultUnlocked(await sessionGrant(), wallet);
    const { mint, symbol } = z
      .object({
        mint: z.string().min(32).max(44),
        symbol: z.string().regex(/^[A-Za-z0-9_]{1,24}$/),
      })
      .strict()
      .parse(body);
    const report = await tokenSentiment(mint, symbol);
    const previous =
      (await get<TokenSentiment[]>("sentiments", wallet, wallet)) || [];
    await put(
      "sentiments",
      wallet,
      wallet,
      [report, ...previous.filter((r) => r.mint !== mint)].slice(0, 12),
    );
    return json(report);
  }
  if (path[0] === "rpc-nodes" && path[1] === "test") {
    requireLoopback(request.url, request.headers.get("host"));
    assertVaultUnlocked(await sessionGrant(), wallet);
    const input = z
      .object({ urls: z.array(z.string().max(2048)).max(10).optional() })
      .strict()
      .parse(body);
    const tested = await testRpcNodes(input.urls ?? []);
    // Same masking as GET rpc-nodes: results name the saved URLs.
    return json(
      (await sessionElevated(wallet))
        ? tested
        : { ...tested, results: tested.results.map(maskRpcNode) },
    );
  }
  if (path[0] === "settings") {
    requireLoopback(request.url, request.headers.get("host"));
    // RPC, Jupiter key and transport are used by the vault's automations:
    // an external-wallet session must never change them.
    assertVaultUnlocked(await sessionGrant(), wallet);
    // Server connections/keys are sensitive: password within ELEVATION_MS.
    await assertElevated(wallet);
    const before = telegramCommandSettings();
    const status = await saveIntegrationSettings(body);
    const after = telegramCommandSettings();
    // A new phone or turning the commands off ends the current pairing.
    if (
      (before.enabled && !after.enabled) ||
      before.ownerPhone !== after.ownerPhone
    )
      await unpairTelegram(
        wallet,
        after.enabled ? "telefone alterado" : "comandos desativados",
      );
    return json(await settingsView(status));
  }
  if (path[0] === "telegram") {
    requireLoopback(request.url, request.headers.get("host"));
    z.object({ command: z.literal("unpair") })
      .strict()
      .parse(body);
    assertVaultUnlocked(await sessionGrant(), wallet);
    await unpairTelegram(wallet, "desparear no painel");
    return json(await settingsView());
  }
  if (path[0] === "automation-safety") {
    requireLoopback(request.url, request.headers.get("host"));
    const input = z
      .discriminatedUnion("command", [
        z
          .object({
            command: z.literal("pause-all"),
            reason: z.string().trim().max(200).optional(),
          })
          .strict(),
        z.object({ command: z.literal("resume-all") }).strict(),
        z
          .object({
            command: z.literal("save-auto-trip"),
            autoTrip: autoTripSchema,
          })
          .strict(),
        z.object({ command: z.literal("test-notification") }).strict(),
      ])
      .parse(body);
    // Pausing is always allowed with a session (it only reduces risk).
    if (input.command === "pause-all") {
      // Of the wallet the bot runs, not of any key that signs a challenge:
      // the notice goes to the owner's Telegram with this request's text.
      await assertOwnerSession(wallet);
      await activateKillSwitch(
        wallet,
        input.reason || "Pausa acionada por você.",
      );
      return json(await safetyView(wallet));
    }
    // Re-enabling or reconfiguring automations, and using the saved
    // notification credentials, need the unlocked vault (same as settings).
    assertVaultUnlocked(await sessionGrant(), wallet);
    if (input.command === "resume-all") {
      // Removing the global pause re-arms every automation: sensitive.
      await resumeAutomations(wallet, "panel-elevated");
      return json(await safetyView(wallet));
    }
    if (input.command === "save-auto-trip") {
      // Changing the automatic pause protections is sensitive as well.
      await assertElevated(wallet);
      await saveAutoTripConfig(wallet, input.autoTrip);
      return json(await safetyView(wallet));
    }
    return json({ results: await sendTestNotification() });
  }
  return undefined;
}
/** POST of the wallet's preferences: opening settings, alert rules, the
 * dollar world, the Auto Grid dual and the volume alert. Undefined for any
 * other path. */
export async function postPreferences({
  request,
  path,
  body,
  wallet,
}: PostArgs) {
  if (path[0] === "opening-settings") {
    requireLoopback(request.url, request.headers.get("host"));
    return json(await saveOpeningSettings(wallet, body));
  }
  if (path[0] === "rules") {
    const rules = z
      .object({
        edgePercent: z.number().min(0).max(50),
        minLiquidityUsd: z.number().min(0).max(1e12),
        enabled: z.boolean(),
      })
      .parse(body);
    await put("rules", wallet, wallet, rules);
    return json(rules);
  }
  if (path[0] === "usdc-world") {
    requireLoopback(request.url, request.headers.get("host"));
    // Real money switches: the vault's owner only (an external-wallet
    // session never changes them).
    assertVaultUnlocked(await sessionGrant(), wallet);
    // A real-money switch and its caps: a recent password, like the other
    // sensitive settings (the panel asks for it and retries once).
    await assertElevated(wallet);
    return json(saveUsdcWorldFromPanel(body));
  }
  // The Auto Grid dual (auto-grid-dual-panel.ts): the owner's vault session
  // on this machine, like the other real-money commands.
  if (path[0] === "auto-grid-dual" || path[0] === "open-dual") {
    requireLoopback(request.url, request.headers.get("host"));
    assertVaultUnlocked(await sessionGrant(), wallet);
    return json(
      path[0] === "open-dual"
        ? await dualPanelOpen(enginePanelDeps(), wallet, body)
        : await dualPanelControl(enginePanelDeps(), wallet, body),
    );
  }
  // The ladder ("escada", split-ladder-panel.ts): the owner's vault session
  // on this machine, like the Auto Grid dual.
  if (path[0] === "split-ladder") {
    requireLoopback(request.url, request.headers.get("host"));
    assertVaultUnlocked(await sessionGrant(), wallet);
    const { splitLadderPanel, engineSplitLadderPanelDeps } = await import(
      "@/lib/split-ladder-panel"
    );
    return json(
      await splitLadderPanel(engineSplitLadderPanelDeps(), wallet, body),
    );
  }
  // "Próximo andar" (next-floor-panel.ts): the owner's vault session on
  // this machine, like the ladder.
  if (path[0] === "next-floor") {
    requireLoopback(request.url, request.headers.get("host"));
    assertVaultUnlocked(await sessionGrant(), wallet);
    const { nextFloorPanel, engineNextFloorPanelDeps } = await import(
      "@/lib/next-floor-panel"
    );
    return json(await nextFloorPanel(engineNextFloorPanelDeps(), wallet, body));
  }
  if (path[0] === "volume-alert")
    return json(
      await saveVolumeAlert(wallet, volumeAlertInputSchema.parse(body), {
        put,
      }),
    );
  return undefined;
}
