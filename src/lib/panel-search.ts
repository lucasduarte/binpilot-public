import type { AddressKind } from "./address-kind";

/** The panel's "/" search: what one text finds.
 * The owner's own positions first (on the Painel), then where the text
 * leads: the Scanner for a token, a pool or a name; Carteiras for a
 * wallet. */
export type SearchHit =
  | { kind: "position"; address: string; label: string; detail: string }
  | { kind: "scanner"; query: string; label: string; detail: string }
  | { kind: "wallet"; address: string; label: string; detail: string };

type SearchPosition = {
  address: string;
  pool: {
    address: string;
    name: string;
    x: { mint: string };
    y: { mint: string };
  };
  outside?: { label: string };
};

export const isSolanaAddress = (text: string) =>
  /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text.trim());

export const shortAddress = (address: string) =>
  `${address.slice(0, 4)}…${address.slice(-4)}`;

/** The owner's open positions the text names: the pool's name, the
 * position's or the pool's address, a token's mint (the Painel's own
 * search reads the same fields). */
export function ownPositionHits(
  positions: readonly SearchPosition[],
  text: string,
  limit = 5,
): SearchHit[] {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  return positions
    .filter((p) =>
      [
        p.pool.name,
        p.address,
        p.pool.address,
        p.pool.x.mint,
        p.pool.y.mint,
      ].some((value) => value.toLowerCase().includes(q)),
    )
    .slice(0, limit)
    .map((p) => ({
      kind: "position",
      address: p.address,
      label: p.pool.name,
      // A saved wallet's shown there too (outside-wallet.ts): never "sua".
      detail: p.outside
        ? `De fora · ${p.outside.label} · ${shortAddress(p.address)}`
        : `Sua posição ${shortAddress(p.address)} · Painel`,
    }));
}

/** Every hit for the text. `kind`: what the chain says the address is
 * (undefined while it is read, or for a text that is no address). */
export function searchHits(
  text: string,
  positions: readonly SearchPosition[],
  kind?: AddressKind,
): SearchHit[] {
  const t = text.trim();
  if (!t) return [];
  const own = ownPositionHits(positions, t);
  if (!isSolanaAddress(t))
    return [
      ...own,
      {
        kind: "scanner",
        query: t,
        label: `Buscar “${t}” no Scanner`,
        detail: "Pools pelo nome ou símbolo do token",
      },
    ];
  // The owner's own position: the Painel is the answer.
  if (positions.some((p) => p.address === t)) return own;
  if (!kind) return own;
  const short = shortAddress(t);
  switch (kind.kind) {
    case "pool":
      return [
        ...own,
        {
          kind: "scanner",
          query: t,
          label: `Pool ${short}`,
          detail: "Ver a pool no Scanner",
        },
      ];
    case "mint":
      return [
        ...own,
        {
          kind: "scanner",
          query: t,
          label: `Token ${short}`,
          detail: "Ver as pools do token no Scanner",
        },
      ];
    case "position":
      return [
        ...own,
        {
          kind: "scanner",
          query: kind.pool,
          label: `Pool da posição ${short}`,
          detail: `Ver a pool ${shortAddress(kind.pool)} no Scanner`,
        },
        {
          kind: "wallet",
          address: kind.owner,
          label: `Dona da posição ${shortAddress(kind.owner)}`,
          detail: "Ver a carteira em Carteiras",
        },
      ];
    case "wallet":
      return [
        ...own,
        {
          kind: "wallet",
          address: t,
          label: `Carteira ${short}`,
          detail: "Ver a carteira em Carteiras",
        },
      ];
    default:
      return [
        ...own,
        {
          kind: "scanner",
          query: t,
          label: `Buscar ${short} no Scanner`,
          detail: "O endereço não é uma pool, um token nem uma carteira",
        },
      ];
  }
}

/** "/" opens the search unless the owner is typing or a dialog is open. */
export function slashOpensSearch(
  event: {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    target: unknown;
  },
  dialogOpen: boolean,
) {
  if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey)
    return false;
  if (dialogOpen) return false;
  const target = event.target as {
    tagName?: string;
    isContentEditable?: boolean;
  } | null;
  const tag = target?.tagName?.toLowerCase();
  return !(
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    target?.isContentEditable
  );
}
