"use client";

import { uiText } from "@/lib/i18n";
import { terminalFetch } from "@/lib/browser-key";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { CurrencyDollar } from "@phosphor-icons/react";
import { SOL } from "@/lib/tokens";
import { solanaAddress } from "@/lib/solana-address";
import type { Pool, Token } from "@/lib/types";
import type { TokenMetadata } from "@/lib/token-images";

const cache = new Map<string, { value: TokenMetadata; expires: number }>();
const queued = new Map<
  string,
  { promise: Promise<TokenMetadata>; resolve: (value: TokenMetadata) => void }
>();
let timer: ReturnType<typeof setTimeout> | undefined;
let flushing = false;

const validMint = (mint: string) => solanaAddress(mint) === mint;

async function flush() {
  timer = undefined;
  if (flushing) return;
  flushing = true;
  const mints = [...queued.keys()];
  for (let i = 0; i < mints.length; i += 30) {
    const batch = mints.slice(i, i + 30);
    const values = new Map<string, TokenMetadata>();
    try {
      const response = await terminalFetch(
        `/api/terminal/token-metadata?mints=${batch.join(",")}`,
      );
      if (response.ok) {
        const body = (await response.json()) as { tokens: TokenMetadata[] };
        for (const token of body.tokens) values.set(token.mint, token);
      }
    } catch {
      /* Keep the readable fallback if metadata cannot be loaded. */
    }
    for (const mint of batch) {
      const value = values.get(mint) || { mint };
      cache.set(mint, {
        value,
        expires: Date.now() + (value.image ? 3600000 : 60000),
      });
      queued.get(mint)?.resolve(value);
      queued.delete(mint);
    }
  }
  flushing = false;
  if (queued.size) timer = setTimeout(() => void flush(), 40);
}

export function loadTokenMetadata(mint: string): Promise<TokenMetadata> {
  const cached = cache.get(mint);
  if (cached && cached.expires > Date.now())
    return Promise.resolve(cached.value);
  const existing = queued.get(mint);
  if (existing) return existing.promise;
  let resolve!: (value: TokenMetadata) => void;
  const promise = new Promise<TokenMetadata>((done) => {
    resolve = done;
  });
  queued.set(mint, { promise, resolve });
  if (!timer && !flushing) timer = setTimeout(() => void flush(), 40);
  return promise;
}

function useMetadata(mint: string) {
  const [metadata, setMetadata] = useState<TokenMetadata>();
  useEffect(() => {
    if (!validMint(mint) || mint === SOL) return;
    let active = true;
    const delay = setTimeout(() => {
      void loadTokenMetadata(mint).then((value) => {
        if (active) setMetadata(value);
      });
    }, 200);
    return () => {
      active = false;
      clearTimeout(delay);
    };
  }, [mint]);
  return metadata?.mint === mint ? metadata : undefined;
}

/** Resolve display identity once so the whole card uses the same ticker. */
export function useDisplayPool(pool: Pool): Pool {
  const x = useMetadata(pool.x.mint);
  const y = useMetadata(pool.y.mint);
  const symbol = (token: Token, metadata?: TokenMetadata) =>
    token.mint === SOL ? "SOL" : metadata?.symbol?.trim() || token.symbol;
  const symbolX = symbol(pool.x, x);
  const symbolY = symbol(pool.y, y);
  return {
    ...pool,
    name: `${symbolX}/${symbolY}`,
    x: { ...pool.x, symbol: symbolX },
    y: { ...pool.y, symbol: symbolY },
  };
}

export function TokenAvatar({
  token,
  secondary = false,
}: {
  token: Pick<Token, "mint" | "symbol">;
  secondary?: boolean;
}) {
  const metadata = useMetadata(token.mint);
  const [failed, setFailed] = useState<string[]>([]);
  // Try each provider's image in order; the initial is the last resort.
  const image = (
    metadata?.images ?? (metadata?.image ? [metadata.image] : [])
  ).find((url) => !failed.includes(url));
  const symbol =
    token.mint === SOL ? "SOL" : metadata?.symbol || token.symbol || "?";
  return (
    <span
      className={`token${token.mint === SOL ? " sol" : ""}${secondary ? " secondary" : ""}`}
      aria-hidden="true"
      title={uiText(`${symbol} · ${token.mint}`)}
      data-mint={token.mint}
    >
      {token.mint === SOL ? (
        <svg viewBox="0 0 32 32" width="20" height="20" focusable="false">
          <path fill="#80ecbe" d="M8 6h21l-5 5H3z" />
          <path fill="#9ca5ef" d="M3 13h21l5 5H8z" />
          <path fill="#bf8ff5" d="M8 20h21l-5 5H3z" />
        </svg>
      ) : image ? (
        <img
          src={image}
          alt=""
          width={25}
          height={25}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed((list) => [...list, image])}
        />
      ) : (
        uiText(Array.from(symbol)[0])
      )}
    </span>
  );
}

export function TokenPair({ pool }: { pool: Pick<Pool, "x" | "y"> }) {
  return (
    <span className="token-pair" aria-hidden="true">
      <TokenAvatar token={pool.x} />
      <TokenAvatar token={pool.y} secondary />
    </span>
  );
}

export function TokenLabel({
  token,
}: {
  token: Pick<Token, "mint" | "symbol">;
}) {
  const metadata = useMetadata(token.mint);
  return (
    <span className="token-label">
      <TokenAvatar token={token} />
      {metadata?.symbol || token.symbol}
    </span>
  );
}

/** Keep the exact amount supplied by the caller; icons never affect accounting. */
export function TokenAmount({
  token,
  children,
}: {
  token: Pick<Token, "mint" | "symbol">;
  children: ReactNode;
}) {
  return (
    <span className="token-amount">
      <TokenAvatar token={token} />
      <span>{children}</span>
    </span>
  );
}

export function CurrencyMark({ currency }: { currency: "sol" | "usd" }) {
  return currency === "sol" ? (
    <TokenAvatar token={{ mint: SOL, symbol: "SOL" }} />
  ) : (
    <span
      className="currency-mark usd"
      aria-hidden="true"
      title={uiText("Dólar americano")}
    >
      <CurrencyDollar size={16} weight="bold" />
    </span>
  );
}

export function MintPreview({ mint }: { mint: string }) {
  const metadata = useMetadata(mint);
  if (!validMint(mint)) return null;
  const symbol =
    mint === SOL
      ? "SOL"
      : metadata?.symbol || `${mint.slice(0, 4)}…${mint.slice(-4)}`;
  return (
    <span className="mint-preview">
      <TokenAvatar token={{ mint, symbol }} />
      <span>
        <strong>{symbol}</strong>
        {metadata?.name && <small>{metadata.name}</small>}
      </span>
    </span>
  );
}

type RulePoolSource = { pool: string; mintX?: string; mintY?: string };
const shortMint = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;

/** Ticker pair of an automation rule: from a loaded pool when available,
 * otherwise from the mints stored on the rule (resolved via token metadata).
 * Undefined when neither is known. */
export function useRulePool(
  rule: RulePoolSource,
  pools: Pool[] = [],
): Pick<Pool, "name" | "x" | "y"> | undefined {
  const known = pools.find((p) => p.address === rule.pool);
  const mintX = known?.x.mint ?? rule.mintX ?? "";
  const mintY = known?.y.mint ?? rule.mintY ?? "";
  const x = useMetadata(mintX);
  const y = useMetadata(mintY);
  if (!mintX || !mintY) return undefined;
  const symbol = (mint: string, fallback?: string, metadata?: TokenMetadata) =>
    mint === SOL
      ? "SOL"
      : metadata?.symbol?.trim() || fallback || shortMint(mint);
  const symbolX = symbol(mintX, known?.x.symbol, x);
  const symbolY = symbol(mintY, known?.y.symbol, y);
  const token = (base: Token | undefined, mint: string, symbol: string) =>
    ({ ...(base || { decimals: 0 }), mint, symbol }) as Token;
  return {
    name: `${symbolX}/${symbolY}`,
    x: token(known?.x, mintX, symbolX),
    y: token(known?.y, mintY, symbolY),
  };
}

/** Avatars + pair name of a rule, falling back to the shortened pool. */
export function RulePairLabel({
  rule,
  pools,
}: {
  rule: RulePoolSource;
  pools?: Pool[];
}) {
  const pair = useRulePool(rule, pools);
  return (
    <>
      {pair && <TokenPair pool={pair} />}
      <strong>
        {uiText(
          pair?.name || `Pool ${rule.pool.slice(0, 5)}…${rule.pool.slice(-5)}`,
        )}
      </strong>
    </>
  );
}
