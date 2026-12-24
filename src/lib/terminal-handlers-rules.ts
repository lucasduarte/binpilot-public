/** The panel API's automation rule changes (POST), split out of handlePOST
 * in terminal-handlers.ts. */
import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import { sessionGrant } from "@/lib/auth";
import { requireLoopback, assertVaultUnlocked } from "@/lib/server-wallet";
import {
  clearEndedRules,
  removeAutomationRule,
  ruleRemovalSchema,
} from "@/lib/rule-closure";
import { exitTriggerConfigSchema } from "@/lib/position-exit-policy";
import {
  configurePositionExit,
  pausePositionExit,
  resumePositionExit,
  disablePositionExit,
} from "@/lib/position-exit";
import {
  setEdgeFlip,
  setFeesInRange,
  setTpLadder,
} from "@/lib/fees-above-engine";
import { network } from "@/lib/meteora";
import { integrationSettingsStatus } from "@/lib/runtime-config";
import { positionEntryBodySchema } from "@/lib/position-entry";
import { changePositionEntry } from "@/lib/position-entry-io";
import { defaultEntryStore } from "@/lib/position-entry-store";
import { positionUnitBodySchema } from "@/lib/position-unit";
import { setPositionUnit } from "@/lib/position-unit-store";
import { json, type PostArgs } from "./terminal-handlers-common";

/** POST of a position's automations: TP/SL, fees in range, TP em escada, troca de forma na borda, the removal
 * of rules, and its "Entrada" (display only). Undefined for any other path. */
export async function postRules({ request, path, body, wallet }: PostArgs) {
  if (path[0] === "position-exit") {
    requireLoopback(request.url, request.headers.get("host"));
    const input = z
      .object({
        command: z.enum(["save", "pause", "resume", "disable"]),
        pool: z.string().max(44),
        position: z.string().max(44),
        config: exitTriggerConfigSchema.optional(),
      })
      .strict()
      .parse(body);
    new PublicKey(input.pool);
    new PublicKey(input.position);
    if (input.command === "pause")
      return json(await pausePositionExit(wallet, input.position));
    if (input.command === "disable")
      return json(await disablePositionExit(wallet, input.position));
    const grant = await sessionGrant();
    assertVaultUnlocked(grant, wallet);
    if (input.command === "resume")
      return json(await resumePositionExit(wallet, input.position, grant));
    if (!input.config) throw new Error("Informe os percentuais do TP/SL.");
    if (
      network !== "mainnet-beta" ||
      !integrationSettingsStatus().jupiterConfigured
    )
      throw new Error(
        "Configure a chave Jupiter na mainnet para usar a saída automática em SOL.",
      );
    // A ladder's part takes no TP/SL (split-ladder-*.ts).
    await (
      await import("@/lib/split-ladder-store")
    ).assertNotSplitLadderPart(wallet, input.position);
    return json(
      await configurePositionExit(
        wallet,
        grant,
        input.pool,
        input.position,
        input.config,
      ),
    );
  }
  if (path[0] === "fees-in-range") {
    requireLoopback(request.url, request.headers.get("host"));
    const input = z
      .object({
        pool: z.string().max(44),
        position: z.string().max(44),
        minSol: z.string().max(16).nullable(),
        reinvest: z.boolean().optional(),
      })
      .strict()
      .parse(body);
    new PublicKey(input.pool);
    new PublicKey(input.position);
    // Switching it off only reduces what the engine does; on, it signs
    // claims and sales by itself: the unlocked vault.
    if (input.minSol !== null)
      assertVaultUnlocked(await sessionGrant(), wallet);
    return json(
      await setFeesInRange(
        wallet,
        input.pool,
        input.position,
        input.minSol,
        undefined,
        undefined,
        input.reinvest,
      ),
    );
  }
  if (path[0] === "tp-ladder") {
    // "TP em escada" (tp-ladder.ts): the steps are checked by the engine.
    requireLoopback(request.url, request.headers.get("host"));
    const input = z
      .object({
        pool: z.string().max(44),
        position: z.string().max(44),
        ladder: z.unknown(),
      })
      .strict()
      .parse(body);
    new PublicKey(input.pool);
    new PublicKey(input.position);
    // Clearing it only reduces what the engine does; armed, it withdraws
    // and sells by itself: the unlocked vault.
    if (input.ladder !== null)
      assertVaultUnlocked(await sessionGrant(), wallet);
    return json(
      await setTpLadder(
        wallet,
        input.pool,
        input.position,
        input.ladder ?? null,
      ),
    );
  }
  if (path[0] === "edge-flip") {
    // "Troca de forma na borda" (edge-flip.ts): checked by the engine.
    requireLoopback(request.url, request.headers.get("host"));
    const input = z
      .object({
        pool: z.string().max(44),
        position: z.string().max(44),
        flip: z.unknown(),
      })
      .strict()
      .parse(body);
    new PublicKey(input.pool);
    new PublicKey(input.position);
    // Off only reduces what the engine does; on, it reshapes by itself:
    // the unlocked vault.
    if (input.flip !== null) assertVaultUnlocked(await sessionGrant(), wallet);
    return json(
      await setEdgeFlip(wallet, input.pool, input.position, input.flip ?? null),
    );
  }
  if (path[0] === "position-entry") {
    // "Entrada" (position-entry.ts): display only, it moves no funds and no
    // automation reads it, so no unlocked vault is asked.
    requireLoopback(request.url, request.headers.get("host"));
    const input = positionEntryBodySchema.parse(body);
    new PublicKey(input.pool);
    new PublicKey(input.position);
    return json(
      await changePositionEntry(
        wallet,
        input.pool,
        input.position,
        input.entry,
      ),
    );
  }
  if (path[0] === "position-unit") {
    // "Conta em SOL | USD" (position-unit.ts): display only, as the Entrada.
    requireLoopback(request.url, request.headers.get("host"));
    const input = positionUnitBodySchema.parse(body);
    new PublicKey(input.pool);
    new PublicKey(input.position);
    return json(
      await setPositionUnit(wallet, input, await defaultEntryStore()),
    );
  }
  if (path[0] === "automation-rules") {
    requireLoopback(request.url, request.headers.get("host"));
    const input = ruleRemovalSchema.parse(body);
    if (input.command === "clear-ended")
      return json(await clearEndedRules(wallet));
    new PublicKey(input.position);
    // Removing a rule never touches the position or its funds.
    return json(await removeAutomationRule(wallet, input.kind, input.position));
  }
  return undefined;
}
