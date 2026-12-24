import type DLMM from "@meteora-ag/dlmm";
import {
  type AccountInfo,
  type Connection,
  type PublicKey,
  SYSVAR_CLOCK_PUBKEY,
} from "@solana/web3.js";
import { ClockLayout, createProgram } from "./sdk";

/** Build-local read coalescing only. A new scope is required for every revision;
 * execution, signatures, blockhashes and simulations are never cached here. */
export function createReshapeAccounts(
  source: Connection,
  extra?: (
    keys: PublicKey[],
    accounts: ReadonlyMap<string, AccountInfo<Buffer> | null>,
  ) => PublicKey[],
) {
  const accounts = new Map<string, AccountInfo<Buffer> | null>();
  const rents = new Map<number, Promise<number>>();
  let firstSlot: number | undefined;
  let latestSlot = 0;
  let tail = Promise.resolve();
  const read = async (keys: PublicKey[]) => {
    // Serialise cache fills, including parallel SDK ATA requests, so duplicate
    // misses do not launch another read against a later bank.
    const job = tail.then(async () => {
      const requested =
        keys.some((k) => !accounts.has(k.toBase58())) && extra
          ? keys.concat(extra(keys, accounts))
          : keys;
      const missing = [
        ...new Map(
          requested
            .filter((key) => !accounts.has(key.toBase58()))
            .map((key) => [key.toBase58(), key]),
        ).values(),
      ];
      for (let offset = 0; offset < missing.length; offset += 100) {
        const batch = missing.slice(offset, offset + 100);
        const result = await source.getMultipleAccountsInfoAndContext(batch, {
          commitment: "confirmed",
          ...(latestSlot ? { minContextSlot: latestSlot } : {}),
        });
        if (
          !Number.isSafeInteger(result.context.slot) ||
          result.context.slot <= 0 ||
          result.context.slot < latestSlot ||
          result.value.length !== batch.length ||
          result.value.some((account) => account === undefined)
        )
          throw new Error(
            "O RPC retornou dados incompletos ou antigos para redistribuição. Atualize a revisão.",
          );
        firstSlot ??= result.context.slot;
        latestSlot = result.context.slot;
        batch.forEach((key, index) =>
          accounts.set(key.toBase58(), result.value[index]),
        );
      }
    });
    tail = job.catch(() => {});
    await job;
    return keys.map((key) => accounts.get(key.toBase58())!);
  };
  const connection = new Proxy(source, {
    get(target, property) {
      if (property === "getMultipleAccountsInfo") return read;
      if (property === "getMultipleAccountsInfoAndContext")
        return async (keys: PublicKey[]) => {
          const value = await read(keys);
          return { context: { slot: firstSlot ?? latestSlot }, value };
        };
      if (property === "getAccountInfo")
        return async (key: PublicKey) => (await read([key]))[0];
      if (property === "getAccountInfoAndContext")
        return async (key: PublicKey) => {
          const value = (await read([key]))[0];
          return { context: { slot: firstSlot ?? latestSlot }, value };
        };
      if (property === "getMinimumBalanceForRentExemption")
        return (size: number) => {
          let pending = rents.get(size);
          if (!pending) {
            pending = source.getMinimumBalanceForRentExemption(
              size,
              "confirmed",
            );
            rents.set(size, pending);
            void pending.catch(() => rents.delete(size));
          }
          return pending;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Connection;
  return {
    source,
    connection,
    read,
    get snapshotSlot() {
      return firstSlot;
    },
    get minimumContextSlot() {
      return latestSlot || undefined;
    },
    clock: () => accounts.get(SYSVAR_CLOCK_PUBKEY.toBase58()),
  };
}

export function createReshapeReadScope(
  original: DLMM,
  scope = createReshapeAccounts(original.program.provider.connection),
) {
  const { connection, read } = scope;
  // Do not mutate a DLMM instance shared by monitoring/execution. Program and
  // account clients must use the scoped connection, not the original provider.
  const client = Object.create(original) as DLMM;
  client.program =
    original.program.provider.connection === connection
      ? original.program
      : createProgram(connection, {
          programId: original.program.programId,
        });
  return {
    client,
    read,
    get snapshotSlot() {
      return scope.snapshotSlot;
    },
    get minimumContextSlot() {
      return scope.minimumContextSlot;
    },
    syncClock() {
      const clock = scope.clock();
      if (clock) client.clock = ClockLayout.decode(clock.data);
    },
  };
}
