import type { OutsideWallet } from "./outside-wallet";
import type { TokenValue } from "./market-cap-scale";
import { cardFootLine } from "./telegram-menu-keep";
import {
  accountLink,
  escapeHtml,
  gmgnLink,
  depegLine,
  positionBlock,
  positionPercent,
  quote,
  rangeDot,
  tokenName,
  tokenRangeSide,
  totalsLine,
} from "./telegram-format";
import type { InlineButton } from "./telegram-api";
import type { Position } from "./types";
import { menuData } from "./telegram-menu-codec";
import { button, clip, menuButton, pairs } from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";

/** The saved wallets shown beside the owner's (outside-wallet.ts), in
 * Telegram: a block of their own under his on the home, and a card with no
 * action. 🟣 on every line and button that is theirs: a chat has no other
 * colour. They are in none of his numbers: not in the count, the totals, the
 * typed commands ("/zapout 1") nor the pickers. */
export const OUTSIDE_MARK = "🟣";
/** Buttons and out-of-range lines a wallet gets on the home; the rest are
 * counted (the Painel lists them all). */
const OUTSIDE_BUTTONS_MAX = 8;
const OUTSIDE_OUT_MAX = 3;

/** One wallet on the home, with the ref of each of its positions. */
export type OutsideHome = Pick<OutsideWallet, "label" | "positions"> & {
  refs?: string[];
  /** When it was read ("14:32"). */
  time?: string;
  /** The last read failed: what is shown is the one before. */
  failed?: boolean;
};

const ownerName = (label: string) => escapeHtml(clip(label, 20));
const isOut = (position: Position) => rangeDot(position) === "🔴";

/** The home's text for these wallets, after everything that is the owner's. */
export function outsideLines(wallets: readonly OutsideHome[]): string[] {
  return wallets.flatMap((wallet) => {
    const { positions } = wallet;
    const count = positions?.length ?? 0;
    const out = (positions ?? []).filter(isOut);
    const shown = out.slice(
      0,
      out.length > OUTSIDE_OUT_MAX ? OUTSIDE_OUT_MAX - 1 : undefined,
    );
    return [
      "",
      `${OUTSIDE_MARK} <b>De fora · ${ownerName(wallet.label)}</b>${
        positions
          ? ` · ${count ? `${count} ${count === 1 ? "posição" : "posições"}` : "nenhuma posição aberta"}`
          : ""
      }`,
      ...(!positions
        ? [
            wallet.failed
              ? "Não consegui ler as posições dela agora."
              : "Ainda lendo as posições dela. Toque em 🔄.",
          ]
        : count
          ? [
              quote([
                totalsLine(positions),
                depegLine(positions),
                wallet.time
                  ? `${wallet.failed ? "⚠️ Leitura das" : "Lida às"} ${wallet.time}`
                  : "",
              ]),
            ]
          : []),
      ...shown.map(
        (position) =>
          `🔴 ${escapeHtml(clip(tokenName(position), 12))} ${tokenRangeSide(position)} da faixa`,
      ),
      ...(out.length > shown.length
        ? [`🔴 e mais ${out.length - shown.length} fora da faixa`]
        : []),
      ...(count > OUTSIDE_BUTTONS_MAX
        ? [`<i>e mais ${count - OUTSIDE_BUTTONS_MAX} no painel</i>`]
        : []),
    ];
  });
}

/** Their buttons on the home: under the owner's own, each opening its card. */
export const outsideRows = (
  wallets: readonly OutsideHome[],
): InlineButton[][] =>
  wallets.flatMap(({ positions = [], refs = [] }) =>
    pairs(
      positions
        .slice(0, OUTSIDE_BUTTONS_MAX)
        .map((position, i) =>
          button(
            `${OUTSIDE_MARK}${isOut(position) ? "🔴" : ""} ${clip(tokenName(position), 10)} ${positionPercent(position)}`,
            menuData.outside(refs[i]),
          ),
        ),
    ),
  );

/** One of their positions: the owner's own card, every figure, and the only
 * buttons are reading it again and walking to the next one. */
export function outsideScreen(input: {
  position: Position;
  label: string;
  ref: string;
  marketCapUsd?: TokenValue;
  time?: string;
  around?: {
    previous: { ref: string; name: string };
    next: { ref: string; name: string };
  };
}): Screen {
  const { position, around } = input;
  return {
    text: [
      `${OUTSIDE_MARK} <b>De fora · ${ownerName(input.label)}</b> · só leitura`,
      positionBlock(
        position,
        { followers: [], exits: [] },
        {
          marketCapUsd: input.marketCapUsd,
          extra: [
            cardFootLine({
              kept: [],
              ...(input.time ? { time: input.time } : {}),
              links: `${gmgnLink(position.pool.x.mint)} · ${accountLink(position.address, "Solscan")}`,
            }),
          ],
        },
      ),
    ].join("\n"),
    keyboard: [
      [
        button("🔄", menuData.refresh(menuData.outside(input.ref))),
        ...(around
          ? [
              button(
                `◀ ${clip(around.previous.name, 8)}`,
                menuData.outside(around.previous.ref),
              ),
            ]
          : []),
        menuButton(),
        ...(around
          ? [
              button(
                `${clip(around.next.name, 8)} ▶`,
                menuData.outside(around.next.ref),
              ),
            ]
          : []),
      ],
    ],
  };
}
