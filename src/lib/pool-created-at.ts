/** When a pool was created never changes, so the portfolio keeps it for the
 * life of the process: the data API read that carries it (cached 20 s, only
 * kept warm in the background) may be gone by the next portfolio read, and
 * the panel must not lose the pool's age with it. One entry per pool, no
 * request of its own. */
const LIMIT = 500;
const store = globalThis as unknown as {
  binpilotPoolCreatedAt?: Map<string, string>;
};
const memory = () => (store.binpilotPoolCreatedAt ||= new Map());

export function rememberPoolCreation(
  address: string,
  createdAt: string | undefined,
) {
  if (!createdAt || !Number.isFinite(Date.parse(createdAt))) return;
  const known = memory();
  known.delete(address);
  known.set(address, createdAt);
  while (known.size > LIMIT) known.delete(known.keys().next().value!);
}

export const knownPoolCreation = (address: string): string | undefined =>
  memory().get(address);

/** Test hook. */
export const forgetPoolCreations = () => memory().clear();
