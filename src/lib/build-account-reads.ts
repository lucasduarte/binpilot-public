import { AsyncLocalStorage } from "node:async_hooks";
import {
  Connection,
  type AccountInfo,
  type GetAccountInfoConfig,
  type PublicKey,
  type RpcResponseAndContext,
  type Commitment,
} from "@solana/web3.js";
import { captureRpcMeasurement } from "./rpc-measurement";
import { currentRpcReadLane } from "./rpc-scheduler";

type Accounts = RpcResponseAndContext<(AccountInfo<Buffer> | null)[]>;
type Item = {
  keys: PublicKey[];
  resolve: (result: Accounts) => void;
  reject: (error: unknown) => void;
};
type Batch = { items: Item[]; keys: Map<string, PublicKey> };
type Scope = {
  active: boolean;
  connections: WeakMap<Connection, Map<string, Batch>>;
};
const runtime = globalThis as typeof globalThis & {
  binpilotBuildReads?: AsyncLocalStorage<Scope>;
};
const context = () =>
  (runtime.binpilotBuildReads ??= new AsyncLocalStorage<Scope>());

/** Coalesce only concurrent reads in the same build. No settled value is
 * retained, including across a reshape refresh or a later simulation. */
export function withBuildReads<T>(run: () => Promise<T>) {
  const scope: Scope = { active: true, connections: new WeakMap() };
  return context().run(scope, async () => {
    try {
      return await run();
    } finally {
      scope.active = false;
    }
  });
}

type Config = Commitment | GetAccountInfoConfig | undefined;
export class BuildConnection extends Connection {
  override async getAccountInfoAndContext(key: PublicKey, config?: Config) {
    const job = this.queueRead([key], config, async () => {
      const read = await super.getAccountInfoAndContext(key, config);
      return { context: read.context, value: [read.value] };
    });
    if (!job) return super.getAccountInfoAndContext(key, config);
    const { context, value } = await job;
    return { context, value: value[0] };
  }
  override async getMultipleAccountsInfoAndContext(
    keys: PublicKey[],
    config?: Config,
  ) {
    return (
      this.queueRead(keys, config, () =>
        super.getMultipleAccountsInfoAndContext(keys, config),
      ) ?? super.getMultipleAccountsInfoAndContext(keys, config)
    );
  }
  private queueRead(
    keys: PublicKey[],
    config: Config,
    single: () => Promise<Accounts>,
  ) {
    const scope = context().getStore();
    if (!scope?.active || !keys.length || keys.length > 100) return;
    const options =
      typeof config === "string" ? { commitment: config } : (config ?? {});
    if (
      Object.keys(options).some(
        (k) => !["commitment", "minContextSlot", "dataSlice"].includes(k),
      )
    )
      return;
    const key = JSON.stringify([
      currentRpcReadLane(),
      options.commitment ?? this.commitment,
      options.minContextSlot,
      options.dataSlice,
    ]);
    let buckets = scope.connections.get(this);
    if (!buckets) scope.connections.set(this, (buckets = new Map()));
    let group = buckets.get(key);
    const ids = keys.map((k) => k.toBase58());
    if (
      !group ||
      group.items.length >= 100 ||
      new Set([...group.keys.keys(), ...ids]).size > 100
    ) {
      const batch: Batch = { items: [], keys: new Map() };
      buckets.set(key, (group = batch));
      queueMicrotask(() => {
        if (buckets.get(key) === batch) buckets.delete(key);
        const accounts = [...batch.keys.values()];
        const read = async () => {
          if (batch.items.length === 1) {
            batch.items[0].resolve(await single());
            return;
          }
          const metrics = captureRpcMeasurement();
          if (metrics)
            metrics.combinedReads =
              (metrics.combinedReads ?? 0) + batch.items.length - 1;
          const result = await super.getMultipleAccountsInfoAndContext(
            accounts,
            config,
          );
          if (
            !Number.isSafeInteger(result.context.slot) ||
            result.context.slot < (options.minContextSlot ?? 0) ||
            result.value.length !== accounts.length ||
            result.value.some((account) => account === undefined)
          )
            throw new Error(
              "Resposta RPC incompleta ou anterior ao slot exigido.",
            );
          const index = new Map([...batch.keys.keys()].map((k, i) => [k, i]));
          for (const item of batch.items) {
            item.resolve({
              context: { ...result.context },
              value: item.keys.map((k) => {
                const account = result.value[index.get(k.toBase58())!];
                return (
                  account && { ...account, data: Buffer.from(account.data) }
                );
              }),
            });
          }
        };
        void read().catch((error) => {
          for (const item of batch.items) item.reject(error);
        });
      });
    }
    const batch = group;
    ids.forEach((id, i) => batch.keys.set(id, keys[i]));
    return new Promise<Accounts>((resolve, reject) =>
      batch.items.push({ keys, resolve, reject }),
    );
  }
}
