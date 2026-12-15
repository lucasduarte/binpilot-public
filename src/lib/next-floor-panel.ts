import { z } from "zod";
import { HttpError } from "./http-errors";
import { engineVaultGrant } from "./server-wallet";
import { NEXT_FLOOR_MAX_BINS, NEXT_FLOOR_MIN_BINS } from "./next-floor";
import type { NextFloorResult, NextFloorSeen } from "./engine-next-floor";

/** The panel's door to "próximo andar" (`POST /api/terminal/next-floor`):
 * the owner's vault session on this machine, like the ladder's. A floor
 * opens only as the preview the owner saw (engine-next-floor.ts). */

const address = z.string().min(32).max(44);
const width = z
  .number()
  .int()
  .min(NEXT_FLOOR_MIN_BINS)
  .max(NEXT_FLOOR_MAX_BINS);
const bodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("preview"),
      source: address,
      width: width.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("open"),
      source: address,
      width,
      seen: z
        .object({
          minBin: z.number().int(),
          maxBin: z.number().int(),
          lamports: z.string().regex(/^\d{1,30}$/),
        })
        .strict(),
    })
    .strict(),
]);

export type NextFloorPanelDeps = {
  vaultWallet: () => string | null;
  preview: (request: {
    source: string;
    width?: number;
  }) => Promise<NextFloorResult>;
  open: (request: {
    source: string;
    width: number;
    seen: NextFloorSeen;
  }) => Promise<NextFloorResult>;
};

export async function nextFloorPanel(
  deps: NextFloorPanelDeps,
  wallet: string,
  raw: unknown,
): Promise<NextFloorResult> {
  const owner = deps.vaultWallet();
  if (!owner || owner !== wallet)
    throw new HttpError(
      409,
      "O próximo andar roda no cofre do bot: destrave o cofre desta carteira.",
    );
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success)
    throw new HttpError(400, "Pedido do próximo andar inválido.");
  const body = parsed.data;
  const result =
    body.action === "preview"
      ? await deps.preview({
          source: body.source,
          ...(body.width !== undefined ? { width: body.width } : {}),
        })
      : await deps.open({
          source: body.source,
          width: body.width,
          seen: body.seen,
        });
  // A refusal is the engine's own words; something possibly sent is an
  // answer the panel shows as it is (never retried by itself).
  if (!result.ok && !result.pending && !result.preview)
    throw new HttpError(409, result.message);
  return result;
}

/** The panel door with the engine's real dependencies. */
export function engineNextFloorPanelDeps(): NextFloorPanelDeps {
  return {
    vaultWallet: () => engineVaultGrant()?.wallet ?? null,
    preview: async (request) =>
      (await import("./next-floor-engine")).engineNextFloor().preview(request),
    open: async (request) =>
      (await import("./next-floor-engine")).engineNextFloor().open(request),
  };
}
