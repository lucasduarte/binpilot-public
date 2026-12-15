"use client";

import { uiText } from "@/lib/i18n";
import { useEffect, useState } from "react";
import { ArrowUpRight, Check, Copy } from "@phosphor-icons/react";
import { GmgnLink } from "./gmgn-link";
import { SOL, USDC, USDT } from "@/lib/tokens";
import type { Pool } from "@/lib/types";

export function PoolTokenActions({
  pool,
  network,
  poolAddress,
  compact = false,
}: {
  pool: Pick<Pool, "x" | "y">;
  network: string;
  /** With it, a link to the pool on Meteora comes first. */
  poolAddress?: string;
  /** The positions table's pool cell: one row of small chips, the copy
   *  button reading just "CA" (owner, 12/12: "coloca tudo pequeno"). */
  compact?: boolean;
}) {
  const [copied, setCopied] = useState<string>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 2500);
    return () => clearTimeout(timer);
  }, [copied]);
  const pair = [pool.x, pool.y].filter(
    (token, i, all) => all.findIndex((t) => t.mint === token.mint) === i,
  );
  const assets = pair.filter((t) => ![SOL, USDC, USDT].includes(t.mint));
  const tokens = assets.length ? assets : pair.filter((t) => t.mint !== SOL);
  async function copy(mint: string) {
    setError("");
    setCopied(undefined);
    try {
      await navigator.clipboard.writeText(mint);
      setCopied(mint);
    } catch {
      setError("Não foi possível copiar o CA. Tente novamente.");
    }
  }
  return (
    <div
      className={compact ? "pool-token-actions compact" : "pool-token-actions"}
    >
      {poolAddress && network !== "devnet" && (
        <a
          className="gmgn-link"
          href={`https://app.meteora.ag/dlmm/${encodeURIComponent(poolAddress)}`}
          target="_blank"
          rel="noopener noreferrer"
          title={uiText("Pool na Meteora")}
          aria-label={uiText("Abrir a pool na Meteora")}
          onClick={(e) => e.stopPropagation()}
        >
          {uiText("meteora")}
          <ArrowUpRight size={10} weight="bold" aria-hidden="true" />
        </a>
      )}
      {tokens.map((token) => (
        <div className="pool-token-action" key={token.mint}>
          {tokens.length > 1 && <span>{token.symbol}</span>}
          <GmgnLink token={token} network={network} />
          <button
            type="button"
            className="button small secondary"
            onClick={() => void copy(token.mint)}
            aria-label={uiText(`Copiar CA de ${token.symbol}`)}
            title={token.mint}
          >
            {copied === token.mint ? (
              <Check size={compact ? 11 : 14} />
            ) : (
              <Copy size={compact ? 11 : 14} />
            )}
            {compact ? (
              <span role="status">
                {uiText("CA")}
                {copied === token.mint && (
                  <span className="sr-only"> {uiText("copiado")}</span>
                )}
              </span>
            ) : (
              <span role="status">
                {copied === token.mint
                  ? uiText("CA copiado")
                  : uiText("Copiar CA")}
              </span>
            )}
          </button>
        </div>
      ))}
      {error && (
        <span role="alert" className="amber-text">
          {uiText(error)}
        </span>
      )}
    </div>
  );
}
