import { PublicKey, type Connection } from "@solana/web3.js";
import { lbPairActiveId } from "./range-follow-monitor";
import { RpcContextLag, SimulationRejected } from "./transaction-rpc";

/** The final unsigned simulation can return the post-instruction pair in
 * the same bank. A reshape cannot swap. Never expand the signed tolerance. */
export class ReshapeBinMoved extends SimulationRejected {}
type SimulatedPair = { data: string[]; owner: string; executable: boolean };
export function assertReshapeBin(
  account: SimulatedPair | null | undefined,
  program: PublicKey,
  expected: unknown,
) {
  const active =
    account &&
    account.owner === program.toBase58() &&
    account.executable === false &&
    account.data?.[1] === "base64" &&
    typeof account.data[0] === "string"
      ? lbPairActiveId(Buffer.from(account.data[0], "base64"))
      : undefined;
  if (active === undefined || !Number.isSafeInteger(expected))
    throw new Error(
      "Não foi possível validar o bin ativo na simulação. Atualize a posição.",
    );
  if (active !== expected)
    throw new ReshapeBinMoved(
      "O bin ativo mudou antes da assinatura. É necessário recalcular a redistribuição.",
    );
}

/** Some RPCs omit the optional accounts field. Only in this case read
 * the pair separately, at or after the simulation. An explicit missing,
 * foreign or corrupt account in the simulation is always a refusal. */
export async function checkReshapeSimulation(
  c: Pick<Connection, "getAccountInfoAndContext">,
  pool: string,
  program: PublicKey,
  expected: unknown,
  slot: number,
  accounts?: (SimulatedPair | null)[] | null,
) {
  if (!Number.isSafeInteger(slot) || slot <= 0)
    throw new RpcContextLag("Slot da simulação de redistribuição inválido.");
  if (accounts != null) {
    assertReshapeBin(accounts[0], program, expected);
    return slot;
  }
  const { context, value } = await c.getAccountInfoAndContext(
    new PublicKey(pool),
    { commitment: "confirmed", minContextSlot: slot },
  );
  if (!Number.isSafeInteger(context.slot) || context.slot < slot)
    throw new RpcContextLag("Estado da pool anterior à simulação.");
  assertReshapeBin(
    value && {
      owner: value.owner.toBase58(),
      executable: value.executable,
      data: [value.data.toString("base64"), "base64"],
    },
    program,
    expected,
  );
  return context.slot;
}
