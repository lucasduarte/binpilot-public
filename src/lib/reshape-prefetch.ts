import type Client from "@meteora-ag/dlmm";
import type {
  LbPosition,
  PositionInfo,
  LbPair,
  PositionV2,
} from "@meteora-ag/dlmm";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, type Connection } from "@solana/web3.js";
import BN from "bn.js";
import DLMM, {
  createProgram,
  decodeAccount,
  deriveBinArray,
  LBCLMM_PROGRAM_IDS,
} from "./sdk";
import { binArrayOf } from "./bin-array-rule";
import { createReshapeAccounts } from "./reshape-read-scope";

// Only addresses are carried between builds. A hint never supplies account
// contents, ownership, price, amount, token program or the execution slot.
type Layout = {
  arrays: number[];
  inputs: PublicKey[];
  keys: PublicKey[];
};
const layouts = new WeakMap<Connection, Map<string, Layout>>();
const builds = new WeakMap<Client, ReturnType<typeof createReshapeAccounts>>();
const keyOf = (wallet: PublicKey, pool: PublicKey, position: PublicKey) =>
  [wallet, pool, position].map((k) => k.toBase58()).join(":");

function binIndexes(lower: number, upper: number, active: number) {
  if (
    ![lower, upper, active].every(Number.isSafeInteger) ||
    upper < lower ||
    upper - lower >= 1400
  )
    return [];
  const start = binArrayOf(lower);
  // Non-extended PositionV2 reads two arrays even on a narrow range.
  const end = Math.max(start + 1, binArrayOf(upper));
  const indexes = new Set([binArrayOf(active)]);
  for (let i = start; i <= end; i++) indexes.add(i);
  return [...indexes];
}

const binKeys = (pool: PublicKey, program: PublicKey, indexes: number[]) =>
  indexes.map((i) => deriveBinArray(pool, new BN(i), program)[0]);

export function rememberReshapeLayout(
  c: Connection,
  wallet: PublicKey,
  group: Pick<PositionInfo, "publicKey" | "lbPair" | "tokenX" | "tokenY">,
  position: LbPosition,
  program: PublicKey,
) {
  const d = position.positionData;
  if (
    !d.owner?.equals(wallet) ||
    !group.publicKey ||
    !group.tokenX?.owner ||
    !group.tokenY?.owner
  )
    return;
  const pair = group.lbPair;
  const arrays = binIndexes(d.lowerBinId, d.upperBinId, pair.activeId);
  if (!arrays.length) return;
  const tokens = [group.tokenX, group.tokenY];
  const rewards = (pair.rewardInfos ?? []).flatMap((r) => [r.mint, r.vault]);
  const inputs = [
    program,
    ...tokens.flatMap((t) => [t.publicKey, t.reserve, t.owner]),
    ...rewards,
  ];
  if (inputs.some((k) => !k)) return;
  const map = layouts.get(c) ?? new Map<string, Layout>();
  const key = keyOf(wallet, group.publicKey, position.publicKey);
  const previous = map.get(key);
  // A monitor tick can cover many wallets. A change of balance or a move
  // inside the same bin array does not require deriving any address again.
  if (
    previous &&
    arrays.length === previous.arrays.length &&
    arrays.every((index, i) => index === previous.arrays[i]) &&
    inputs.length === previous.inputs.length &&
    inputs.every((k, i) => k.equals(previous.inputs[i]))
  )
    return;
  const keys = binKeys(group.publicKey, program, arrays);
  for (const t of tokens) {
    keys.push(
      t.reserve,
      t.publicKey,
      getAssociatedTokenAddressSync(t.publicKey, wallet, true, t.owner),
    );
  }
  keys.push(...rewards);
  layouts.set(c, map);
  map.delete(key);
  map.set(key, { arrays, inputs, keys });
  if (map.size > 256) map.delete(map.keys().next().value!);
}

/** DLMM.create reads the pair first, then the mints and reserves. Fetch
 * the position alongside the pair and its bins alongside the reserves.
 * On a warm start known accounts fit in the first request. The SDK still
 * fetches missing addresses if a range, oracle or reward changed. */
export async function reshapePool(
  c: Connection,
  pool: PublicKey,
  position: PublicKey,
  wallet: PublicKey,
  opt: { cluster: "mainnet-beta" | "devnet" },
) {
  const programId = new PublicKey(LBCLMM_PROGRAM_IDS[opt.cluster]);
  const hint = layouts.get(c)?.get(keyOf(wallet, pool, position));
  let seeded = false,
    expanded = false;
  const scope = createReshapeAccounts(c, (_keys, accounts) => {
    if (!seeded) {
      seeded = true;
      return [position, ...(hint?.keys ?? [])];
    }
    if (expanded) return [];
    expanded = true;
    const raw = accounts.get(position.toBase58()),
      pair = accounts.get(pool.toBase58());
    if (!raw?.owner.equals(programId) || !pair?.owner.equals(programId))
      return [];
    const program = createProgram(c, opt);
    const p = decodeAccount<PositionV2>(program, "positionV2", raw.data);
    if (!p.lbPair.equals(pool) || !p.owner.equals(wallet)) return [];
    const lb = decodeAccount<LbPair>(program, "lbPair", pair.data);
    return binKeys(
      pool,
      programId,
      binIndexes(p.lowerBinId, p.upperBinId, lb.activeId),
    );
  });
  const client = await DLMM.create(scope.connection, pool, {
    ...opt,
    skipSolWrappingOperation: true,
  });
  if (client.program.provider.connection === scope.connection) {
    const [lb, p] = await scope.read([pool, position]);
    if (!lb?.owner.equals(programId) || !p?.owner.equals(programId))
      throw new Error("Pool ou posição ausente ou fora do programa DLMM.");
    builds.set(client, scope);
  }
  return client;
}

export function takeReshapeSnapshot(
  client: Client,
  position: LbPosition,
  wallet: PublicKey,
) {
  const scope = builds.get(client);
  builds.delete(client);
  if (scope)
    rememberReshapeLayout(
      scope.source,
      wallet,
      {
        publicKey: client.pubkey,
        lbPair: client.lbPair,
        tokenX: client.tokenX,
        tokenY: client.tokenY,
      },
      position,
      client.program.programId,
    );
  return scope;
}
