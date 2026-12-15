import { assertElevated } from "./auth";
import { deactivateKillSwitch } from "./automation-safety";
import { ForbiddenError } from "./http-errors";

/** Lifting the global pause re-arms every automation, so each channel names
 * the permission it acts under:
 * - "panel-elevated": a vault/local panel session with the vault password
 *   entered in this browser within ELEVATION_MS (checked here);
 * - "telegram-owner": the paired owner's private chat, after the ✅ Executar
 *   review (single-use nonce). The phone-bound Telegram is a trusted channel
 *   by the owner's choice: no password there. */
export type ResumePermission = "panel-elevated" | "telegram-owner";

export async function resumeAutomations(
  wallet: string,
  permission: ResumePermission,
) {
  if (permission === "panel-elevated") await assertElevated(wallet);
  else if (permission !== "telegram-owner")
    throw new ForbiddenError("Canal sem permissão para retomar automações.");
  return deactivateKillSwitch(wallet);
}
