"use client";
import { uiText } from "@/lib/i18n";
import type { ReactNode } from "react";
import { CaretRight, Check } from "@phosphor-icons/react";
import { compactUsd } from "@/lib/display-format";
import { poolVolume } from "@/lib/pool-volume";
import type { Pool } from "@/lib/types";
import { number } from "./terminal/terminal-helpers";
import { FeeTokenSeal } from "./fee-token-seal";
import { TokenPair } from "./token-avatar";

/** One pool of a search list, as Nova posição and the Simulador offer it:
 * the pair, its bin step, fee and TVL, and the 24 h volume at the right.
 * `children`: a line of its own under those (why it is out of the filters).
 */
export function PoolChoice({
  pool,
  selected,
  reading = false,
  onPick,
  children,
}: {
  pool: Pool;
  selected: boolean;
  /** Tapped: its read on the network is running. */
  reading?: boolean;
  onPick: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={selected ? "pool-choice selected" : "pool-choice"}
      onClick={onPick}
    >
      <TokenPair pool={pool} />
      <span>
        <strong>{pool.name}</strong>
        <small>
          {uiText(
            `bs ${pool.binStep} · taxa ${number(pool.fee)}% · TVL ${compactUsd(pool.tvl)}`,
          )}{" "}
          <FeeTokenSeal pool={pool} />
        </small>
        {reading && (
          <small className="appears-late" role="status">
            {uiText("Lendo a pool na rede…")}
          </small>
        )}
        {children}
      </span>
      <span className="pool-volume">
        {/* A missing 24h window is "—", not $0. */}
        {compactUsd(poolVolume(pool, "24h"))}
        <small>{uiText("volume 24h")}</small>
      </span>
      {selected ? <Check size={20} /> : <CaretRight size={17} />}
    </button>
  );
}
