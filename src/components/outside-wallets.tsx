"use client";
import type { ComponentProps } from "react";
import { uiText } from "@/lib/i18n";
import { ArrowRight, Copy } from "@phosphor-icons/react";
import { cardAmount } from "@/lib/card-format";
import { OUTSIDE_STALE_MS, type OutsideWallet } from "@/lib/outside-wallet";
import { filterWorld, usdStrip } from "@/lib/portfolio-usd-totals";
import { isAged, type ReadState } from "@/lib/data-age";
import type { Position } from "@/lib/types";
import { agedAttr, DataAge, useAgeKind } from "./data-age";
import { OutsideSeal } from "./outside-seal";
import { GuardedPositionCard } from "./position-card";
import { UsdStrip } from "./usd-strip";
import { WatchedSolStrip } from "./wallet-watch";

/** What is known of a wallet's own read, apart from the owner's. */
export const outsideRead = (
  wallet: OutsideWallet | undefined,
  busy: boolean,
): ReadState => ({
  ...(wallet?.updatedAt ? { at: Date.parse(wallet.updatedAt) } : {}),
  ...(busy ? { busy } : {}),
  ...(wallet?.failed ? { failed: wallet.failed } : {}),
});

/** A row of the Tabela. A saved wallet's is as old as that wallet's own
 * read, whatever the age of the list around it (the owner's). */
export function PositionRow({
  owner,
  wallets,
  reading,
  ...row
}: ComponentProps<"tr"> & {
  owner: Position["outside"];
  wallets: readonly OutsideWallet[];
  reading: boolean;
}) {
  const wallet = owner && wallets.find((w) => w.address === owner.wallet);
  const aged = isAged(
    useAgeKind(outsideRead(wallet, reading), OUTSIDE_STALE_MS),
  );
  return (
    <tr
      {...row}
      data-aged={owner && aged ? "" : undefined}
      data-fresh={owner && !aged ? "" : undefined}
    />
  );
}

/** A saved wallet over its cards on the Painel (tabs "Todas" and "De
 * fora"): whose it is, what it holds, how old its read is, and the same
 * summary the owner's tabs have, never added to his. */
function OutsideBand({
  wallet,
  reading,
  hidden,
  solUsd,
  onOpen,
  onCopy,
}: {
  wallet: OutsideWallet;
  reading: boolean;
  hidden: boolean;
  solUsd?: number;
  /** Its page in Carteiras: the history and every movement. */
  onOpen: () => void;
  onCopy: () => void;
}) {
  const read = outsideRead(wallet, reading);
  const aged = agedAttr(useAgeKind(read, OUTSIDE_STALE_MS));
  const positions = wallet.positions ?? [];
  const count = positions.length;
  const dollars = filterWorld(positions, "USDC").length;
  return (
    <section
      className="outside-band"
      data-aged={aged}
      aria-label={`${uiText("Carteira de fora")}: ${wallet.label}`}
    >
      <div className="outside-band-head">
        <OutsideSeal label={wallet.label} />
        <button
          type="button"
          className="text-button position-address"
          title={wallet.address}
          onClick={onCopy}
        >
          {wallet.address.slice(0, 5)}…{wallet.address.slice(-5)}{" "}
          <Copy size={12} />
        </button>
        {wallet.positions && (
          <span className="outside-band-facts fades">
            {count === 0
              ? uiText("Sem posições abertas")
              : `${count} ${uiText(count === 1 ? "posição" : "posições")}`}
            {wallet.sol !== undefined &&
              ` · ${hidden ? "••••••" : cardAmount(wallet.sol, "sol")} ${uiText("na carteira")}`}
          </span>
        )}
        <DataAge read={read} staleMs={OUTSIDE_STALE_MS} every="1 min" />
        <button
          type="button"
          className="text-button outside-band-open"
          onClick={onOpen}
        >
          {uiText("Histórico")} <ArrowRight size={13} aria-hidden="true" />
        </button>
      </div>
      {/* One position's card is its own summary, as in the owner's tabs. */}
      {count >= 2 && count > dollars && (
        <div className="world-strip">
          <WatchedSolStrip
            positions={positions}
            loaded
            hidden={hidden}
            solUsd={solUsd}
          />
        </div>
      )}
      {count >= 2 && dollars > 0 && (
        <div className="world-strip">
          <UsdStrip
            strip={usdStrip(positions, [], true, true, false)}
            hidden={hidden}
            more={false}
            positionCount={dollars}
          />
        </div>
      )}
    </section>
  );
}

export function OutsideBands({
  wallets,
  reading,
  hidden,
  solUsd,
  onOpen,
  onCopy,
}: {
  wallets: readonly OutsideWallet[];
  reading: boolean;
  hidden: boolean;
  solUsd?: number;
  onOpen: (address: string) => void;
  onCopy: (address: string) => void;
}) {
  return wallets.map((wallet) => (
    <OutsideBand
      key={wallet.address}
      wallet={wallet}
      reading={reading}
      hidden={hidden}
      solUsd={solUsd}
      onOpen={() => onOpen(wallet.address)}
      onCopy={() => onCopy(wallet.address)}
    />
  ));
}

/** A saved wallet's position on the Painel: the owner's own card with every
 * figure and both charts, in the outside colour and with nothing to press
 * but copying, sharing and the explorer. */
export function OutsidePositionCard({
  position,
  wallet,
  reading,
  hidden,
  network,
  now,
  showWorldChip,
  embedded = false,
  onCopy,
  onShare,
}: {
  position: Position;
  wallet: OutsideWallet | undefined;
  reading: boolean;
  hidden: boolean;
  network: string;
  now: number;
  showWorldChip: boolean;
  embedded?: boolean;
  onCopy: () => void;
  onShare: (observedAt: string) => void;
}) {
  const kind = useAgeKind(outsideRead(wallet, reading), OUTSIDE_STALE_MS);
  const updatedAt = wallet?.updatedAt ?? "";
  return (
    <GuardedPositionCard
      position={position}
      readOnly
      aged={agedAttr(kind) !== undefined}
      embedded={embedded}
      showWorldChip={showWorldChip}
      hidden={hidden}
      network={network}
      updatedAt={updatedAt}
      now={now}
      onAction={() => {}}
      onFollow={() => {}}
      onCopy={onCopy}
      onShare={() => onShare(updatedAt)}
    />
  );
}
