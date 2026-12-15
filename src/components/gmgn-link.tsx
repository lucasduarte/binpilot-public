"use client";

import { uiText } from "@/lib/i18n";
import { ArrowUpRight } from "@phosphor-icons/react";
import type { Token } from "@/lib/types";

/** Minimal external link to the token on GMGN (mainnet only). */
export function GmgnLink({
  token,
  network = "mainnet-beta",
}: {
  token: Pick<Token, "mint" | "symbol">;
  network?: string;
}) {
  if (network === "devnet") return null;
  return (
    <a
      className="gmgn-link"
      href={`https://gmgn.ai/sol/token/${encodeURIComponent(token.mint)}`}
      target="_blank"
      rel="noopener noreferrer"
      title={uiText(`${token.symbol} no GMGN`)}
      aria-label={uiText(`Abrir ${token.symbol} no GMGN`)}
      onClick={(e) => e.stopPropagation()}
    >
      {uiText("gmgn")}
      <ArrowUpRight size={10} weight="bold" aria-hidden="true" />
    </a>
  );
}
