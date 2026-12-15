import type { TokenValue } from "./market-cap-scale";
import { totalText } from "./dashboard";
import { type PnlMemeMood } from "./pnl-card-art";
import {
  escapeHtml,
  formatSolAmount,
  portfolioValue,
  quote,
  rangeText,
  usdPortfolioValueText,
} from "./telegram-format";
import { filterWorld, worldOf } from "./portfolio-world";
import { usdText } from "./portfolio-usd-totals";
import type { InlineButton } from "./telegram-api";
import type { Operation, Position } from "./types";
import {
  reshapeEpisodeProgressText,
  reshapeEpisodeTransitWords,
} from "./reshape-episode-view";
import { type CardUnit, menuData } from "./telegram-menu-codec";
import { button, clip, menuButton, pairs } from "./telegram-menu-common";
import { resultKeyboard } from "./telegram-menu-follow";
import type { Screen } from "./telegram-menu";
import { RESOLVE_LABEL, operationResumable } from "./telegram-menu-ops";
import { sendsOf } from "./telegram-menu-position";
import { FAST_ACTIONS_BULK_LINE } from "./telegram-menu-prefs-chips";

/** Buttons of a position notification (opens reviews, never executes). */
export const notificationKeyboard = (
  ref: string,
  input: {
    /** An Auto Grid position refuses Zap Out and Reshape; a notice that
     * only says all is well again does not need them. */
    actions?: boolean;
    /** "🔕 1h" only where it silences what the notice says: never on one
     * that protects the position. */
    mute?: boolean;
  } = {},
): InlineButton[][] => [
  ...(input.actions === false
    ? []
    : [
        [
          button("⚡ Zap Out", menuData.fresh(menuData.zapOut(ref))),
          button("♻️ Reshape", menuData.fresh(menuData.reshape(ref))),
        ],
      ]),
  [
    button("📍 Posição", menuData.fresh(menuData.position(ref))),
    ...(input.mute === false ? [] : [button("🔕 1h", menuData.mute(ref))]),
  ],
];
/** Under a ladder's notice: "🪜 Abrir P{n}" when it is the next part's
 * time (opens it at the tap: the ladder's own checks, in order, the SOL
 * reserve), and always "🪜 Ver escada". */
export const ladderNoticeKeyboard = (ladder: {
  ref: string;
  rebuilds: number;
  openPart?: number;
  sol?: string;
}): InlineButton[][] => [
  ...(ladder.openPart !== undefined
    ? [
        [
          button(
            `🪜 Abrir P${ladder.openPart + 1}${ladder.sol ? ` (${ladder.sol} SOL)` : ""}`,
            menuData.fresh(
              menuData.ladderOpen(ladder.ref, ladder.rebuilds, ladder.openPart),
            ),
          ),
        ],
      ]
    : []),
  [button("🪜 Ver escada", menuData.fresh(menuData.ladder(ladder.ref, 0)))],
];
/** Under the notice of a token the automatic sweep's value lock held: its
 * own review (in a new message), confirmed like any other sale. */
export const sweepForceKeyboard = (mint: string): InlineButton[][] => [
  [button("🧹 Vender mesmo assim", menuData.fresh(menuData.sweepForce(mint)))],
];
/** Buttons of "Operação precisa de atenção" (each opens in a new message
 * and goes through that action's own checks, review and confirmation). A
 * Zap Out is never offered the cancel: with the withdrawal done
 * ("zap-paused") it sells, before that ("zap") it resumes. Anything else
 * resumes first, when it can; resolving what is pending comes after, on its
 * own row, and asks again before it cancels. */
export const attentionKeyboard = (
  ref: string,
  kind: "zap-paused" | "zap" | "other",
  resumable = false,
): InlineButton[][] => [
  ...(kind !== "other" || resumable
    ? [
        [
          button("▶️ Retomar", menuData.fresh(menuData.opResume(ref))),
          ...(kind === "zap-paused"
            ? [
                button(
                  "💱 Revisar conversões",
                  menuData.fresh(menuData.opReview(ref)),
                ),
              ]
            : []),
        ],
      ]
    : []),
  ...(kind === "other"
    ? [[button(RESOLVE_LABEL, menuData.fresh(menuData.opCancel(ref)))]]
    : []),
  [button("🔎 Ver operação", menuData.fresh(menuData.opDetail(ref)))],
];
/** Buttons of "abertura encerrada" (opening-aftermath.ts), each one in a new
 * message and through that action's own review and confirmation: what did
 * not enter (`rest`), or the close of a position left empty (`empty`: the
 * position's own "Encerrar", which returns the rent). */
export const openingEndedKeyboard = (input: {
  /** The opening. */
  opRef: string;
  /** The position, while it exists. */
  ref?: string;
  rest?: boolean;
  empty?: boolean;
}): InlineButton[][] =>
  [
    [
      ...(input.rest
        ? [
            button(
              "➕ Adicionar o restante",
              menuData.fresh(menuData.addRest(input.opRef)),
            ),
          ]
        : []),
      ...(input.empty && input.ref
        ? [
            button(
              "🧹 Fechar posição vazia",
              menuData.fresh(menuData.close(input.ref)),
            ),
          ]
        : []),
    ],
    [
      ...(input.ref && !input.empty
        ? [button("📍 Posição", menuData.fresh(menuData.position(input.ref)))]
        : []),
      button("🔎 Ver operação", menuData.fresh(menuData.opDetail(input.opRef))),
    ],
  ].filter((row) => row.length);
/** What the buttons under the notice do, when the text above did not say. */
export function attentionFooter(op: Operation) {
  if (op.input.zapOut)
    return op.status === "completed"
      ? ""
      : "▶️ Retomar continua a saída (com revisão).";
  return operationResumable(op)
    ? "▶️ Retomar envia só o que falta (com revisão). 🧹 Resolver pendência desiste do restante."
    : "🧹 Resolver pendência desiste do que falta. 🔎 Ver operação mostra o estado.";
}
/** What "🧹 Resolver pendência" gives up, in one sentence. The SOL that
 * stays in the wallet comes from the receipts of the confirmed steps, never
 * from the wallet balance; without them no number is said. */
export function resolveConsequence(op: Operation) {
  const action = op.input.action;
  if (action === "open" || action === "add")
    return "O restante do depósito não será enviado. O que já entrou fica na posição.";
  if (action !== "reposition" && action !== "reshape")
    return "O restante não será enviado. O que já confirmou fica como está.";
  // A reshape in blocks: the blocks that landed stay; what they handed back
  // and no later block took stays in the wallet (its own record, never the
  // wallet's balance).
  if (op.reshapeEpisode)
    return `Os blocos que faltam não serão enviados; os que entraram ficam. Fica na carteira, fora da posição: ${reshapeEpisodeTransitWords(op)}.`;
  // A rebalance cut in two sides: each side withdraws and redeposits its own
  // liquidity in one transaction, so nothing ever stays in the wallet; the
  // side that did not go is simply not rebalanced.
  if (op.input.reshapeMode === "sides")
    return "O lado que falta não será rebalanceado por esta operação. A liquidez continua toda na pool, nada fica na carteira.";
  const confirmed = op.steps.filter((s) => s.status === "confirmed");
  const receipts = confirmed.map((step) =>
    (op.events ?? []).find((event) => event.signature === step.signature),
  );
  const sol = receipts.every((event) => event)
    ? receipts.reduce((sum, event) => sum + Number(event!.solDelta), 0)
    : NaN;
  const tokens = receipts.some((event) =>
    event?.tokens.some((token) => Number(token.delta) > 0),
  );
  const left =
    Number.isFinite(sol) && sol > 0
      ? `≈${formatSolAmount(sol)}${tokens ? " e os tokens retirados" : ""} ficam na carteira, fora da posição`
      : "o que foi retirado fica na carteira, fora da posição";
  return `O redepósito não será feito: ${left}.`;
}
/** The second tap of "🧹 Resolver pendência": what it gives up, and
 * "▶️ Retomar" first when the rest can still be sent. */
export function resolveConfirmScreen(input: {
  label: string;
  op: Operation;
  ref: string;
  resumable: boolean;
}): Screen {
  const { op, ref } = input;
  const confirmed = op.steps.filter((s) => s.status === "confirmed").length;
  return {
    text: [
      `<b>🧹 Resolver pendência · ${escapeHtml(input.label)}</b>`,
      quote([
        op.reshapeEpisode
          ? `♻️ ${reshapeEpisodeProgressText(op.reshapeEpisode)}`
          : `📋 Etapas ${confirmed}/${op.steps.length} confirmadas`,
        `⚠️ ${resolveConsequence(op)}`,
        ...(input.resumable
          ? ["▶️ Retomar envia só o que falta (com revisão)."]
          : []),
        "Nada é assinado ao resolver.",
      ]),
    ].join("\n"),
    keyboard: [
      ...(input.resumable
        ? [[button("▶️ Retomar", menuData.opResume(ref))]]
        : []),
      [button("🧹 Sim, resolver", menuData.opCancelGo(ref))],
      [button("🔎 Ver operação", menuData.opDetail(ref)), menuButton()],
    ],
  };
}
/** Start of the line that says the automations asked for with a partial
 * opening are being turned on over the position as it landed. */
export const ARMING_MARK = "🤖 Ligando sobre a posição parcial:";
/** Below this a position holds nothing worth following or protecting. */
const EMPTY_POSITION_SOL = 0.001;
/** The dollar world's "nothing left worth a deposit". */
const EMPTY_POSITION_USD = 0.01;
/** Below this nothing is left worth a deposit ("Adicionar o restante"). */
const REST_OFFER_MIN_SOL = 0.001;
/** After "🧹 Resolver pendência": how the position stands and what it still
 * lacks. `position` undefined = not in the read of the open positions;
 * null = that read failed. */
export function resolvedScreen(input: {
  head: string;
  position: Position | null | undefined;
  /** SOL the opening asked for ("0.926 de 1 SOL"). */
  requestedSol?: number;
  /** US$ the opening of a dollar-world position asked for ("9,5 de US$ 10"). */
  requestedUsd?: number;
  opening: boolean;
  /** The confirmed part withdrew from the position (a move or a reshape
   * whose redeposit was dropped). */
  withdrew?: boolean;
  ref?: string;
  marketCapUsd?: TokenValue;
  /** Asked for with the opening and going back to arming now: the engine
   * turns them on over the position as it landed, and notifies when it
   * does. */
  arming?: { follow?: boolean; tpsl?: boolean };
  /** The opening (its ref): "➕ Adicionar o restante" is offered when the
   * position holds less than was asked for. */
  restRef?: string;
  /** The engine closes a position left empty by itself (the rent comes
   * back) and tells when it did. */
  emptyCloses?: boolean;
}): Screen {
  const { position, ref } = input;
  // A dollar-world position is read in US$ (its SOL fields do not exist: a
  // SOL read of it made every such position look emptied).
  const dollar = !!position && worldOf(position) === "USDC";
  const money = (value: number) =>
    dollar ? usdText(value) : formatSolAmount(value);
  const amount = (value: number) => money(value).replace(/ SOL$|^US\$ /, "");
  const requested = dollar ? input.requestedUsd : input.requestedSol;
  const emptyBelow = dollar ? EMPTY_POSITION_USD : EMPTY_POSITION_SOL;
  const armingNames = [
    input.arming?.follow ? "📈 Acompanhar" : "",
    input.arming?.tpsl && !dollar ? "🎯 TP/SL" : "",
  ].filter(Boolean);
  const armingLines = armingNames.length
    ? [
        `${ARMING_MARK} ${armingNames.join(" e ")} ${armingNames.length > 1 ? "pedidos" : "pedido"} na abertura. Aviso quando ${armingNames.length > 1 ? "ligarem" : "ligar"}${input.arming?.tpsl && !dollar ? "; o TP/SL começa a avaliar 60 s depois do aviso" : ""}.`,
      ]
    : [];
  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value);
  // What an opening put in is its deposits; anything else is worth what the
  // position holds now (its deposits are the whole history, not what stayed).
  const deposits = dollar
    ? position?.pnl?.depositsUsd
    : position?.pnl?.depositsSol;
  const worth = dollar ? position?.valueUsd : position?.valueSol;
  const held = position
    ? input.opening
      ? [deposits, worth].find(finite)
      : finite(worth)
        ? worth
        : undefined
    : undefined;
  const empty = input.opening
    ? held !== undefined && held < emptyBelow
    : held === undefined || held < emptyBelow;
  const wallet = input.withdrew
    ? ["💰 O que foi retirado ficou na carteira."]
    : [];
  // What an opening asked for and did not get in: only its SOL, while the
  // position holds nothing else.
  const rest =
    input.opening &&
    position &&
    !empty &&
    held !== undefined &&
    requested !== undefined &&
    !(Number(position.amountX) > 0)
      ? requested - held
      : 0;
  // (No "Adicionar o restante" in the dollar world: adding is refused.)
  const offerRest = !!input.restRef && rest > REST_OFFER_MIN_SOL && !dollar;
  const lines =
    position === null
      ? ["⚠️ Não consegui ler a posição agora. Abra a posição para conferir."]
      : !position
        ? ["📍 Não encontrei a posição agora. Confira em 📊 Pools.", ...wallet]
        : [
            input.opening
              ? `📍 Posição aberta${
                  held !== undefined
                    ? ` com ${
                        requested !== undefined
                          ? `${amount(held)} de ${money(requested)}`
                          : money(held)
                      }`
                    : ""
                }`
              : held === undefined
                ? "📍 Posição aberta · valor não lido agora"
                : empty
                  ? `📍 Posição quase vazia: ${money(held)}`
                  : `📍 Posição com ${money(held)} agora`,
            ...wallet,
            `📏 Faixa ${rangeText(position, input.marketCapUsd)}`,
            ...(offerRest
              ? [
                  `💰 Ficou na carteira ≈${money(rest)}. ➕ Adicionar o restante abre a revisão desse valor.`,
                ]
              : []),
            ...(input.opening && empty && input.emptyCloses
              ? [
                  "🧹 Posição vazia: fecho sozinho para devolver o rent assim que nada mais da abertura puder confirmar, e aviso.",
                ]
              : []),
          ];
  return {
    text: [
      input.head,
      quote([
        "🧹 Pendência resolvida: o que não foi enviado foi descartado; o que confirmou fica.",
        ...lines,
        ...armingLines,
      ]),
    ].join("\n"),
    keyboard: [
      ...(offerRest
        ? [
            [
              button(
                "➕ Adicionar o restante",
                menuData.addRest(input.restRef!),
              ),
            ],
          ]
        : []),
      // Nothing to follow or protect in a position left empty.
      ...(position && ref && !empty && !dollar
        ? [
            [
              button("📈 Acompanhar", menuData.follow(ref)),
              button("🎯 TP/SL", menuData.tpsl(ref)),
            ],
          ]
        : []),
      [
        ...(position === undefined
          ? [
              button("📊 Pools", menuData.pools()),
              button("⏳ Operações", menuData.ops()),
            ]
          : ref
            ? [button("📍 Posição", menuData.position(ref))]
            : [button("⏳ Operações", menuData.ops())]),
        menuButton(),
      ],
    ],
  };
}
/** "TP/SL concluído": the closed position's PnL card. */
export const closedNotificationKeyboard = (ref: string): InlineButton[][] => [
  [button("🖼 Card PnL", menuData.card(ref, true))],
];
/** Under a PnL card photo: another meme of its mood (none when neutral),
 * the other unit, hide. */
export function cardKeyboard(input: {
  ref: string;
  closed: boolean;
  unit: CardUnit;
  mood: PnlMemeMood;
  /** The meme drawn (PNL_MEMES index). */
  meme?: number;
}): InlineButton[][] {
  const other: CardUnit = input.unit === "usd" ? "sol" : "usd";
  return [
    [
      ...(input.mood !== "neutral"
        ? [
            button(
              "🔁 Outro meme",
              menuData.cardMeme(input.ref, input.closed, input.unit),
            ),
          ]
        : []),
      button(
        other === "usd" ? "💲 Em $" : "◎ Em SOL",
        menuData.cardUnit(input.ref, input.closed, other, input.meme),
      ),
      button("✖ Ocultar", menuData.cardHide()),
    ],
  ];
}
export const digestKeyboard = (): InlineButton[][] => [
  [button("📊 Pools", menuData.fresh(menuData.pools()))],
];

// ---- ⚠️ Ações ------------------------------------------------------------------
export function actionsScreen(input: {
  positions?: Position[];
  paused: boolean;
  /** ⚡ Modo rápido on: "Coletar + vender todas", the sweep and "Retomar"
   * send without a review ("Zap Out todas" and "Encerrar todas" always
   * show theirs). */
  fast?: boolean;
  /** The dollar world's `sell` switch is on: its positions still stay out of
   * the bulk sales (one at a time, with their own review). */
  dollarSell?: boolean;
}): Screen {
  const positions = input.positions;
  const totals = positions && portfolioValue(positions);
  const sends = sendsOf(input.fast);
  // Two worlds, never summed. Zap Out and "Coletar + vender" sell the token:
  // they only cover the SOL positions (the dollar ones never sell).
  const solCount = positions ? filterWorld(positions, "SOL").length : 0;
  const dollarCount = positions ? filterWorld(positions, "USDC").length : 0;
  return {
    text: [
      "<b>⚠️ Ações</b>",
      quote([
        positions === undefined || !totals
          ? "📊 Posições —"
          : solCount || !dollarCount
            ? `📊 ${solCount} ${solCount === 1 ? "posição" : "posições"} · ~${totalText(totals.sol, formatSolAmount)}`
            : "",
        ...(positions && dollarCount
          ? [
              `💵 ${dollarCount} ${dollarCount === 1 ? "posição" : "posições"} em dólar · ~${usdPortfolioValueText(positions)}`,
              input.dollarSell
                ? "ℹ️ Zap Out e Coletar + vender em lote não incluem as pools em dólar (USDC): venda uma por uma, na posição (vende em USDC)."
                : "ℹ️ Zap Out e Coletar + vender não incluem as pools em dólar (USDC): elas nunca vendem.",
            ]
          : []),
        input.paused ? "🛑 Automações pausadas" : "🤖 Automações liberadas",
        ...(input.fast ? [FAST_ACTIONS_BULK_LINE] : []),
      ]),
    ].join("\n"),
    keyboard: [
      ...(positions?.length
        ? [
            [
              ...(solCount
                ? [button("⚡ Zap Out todas", menuData.bulk("zapout"))]
                : []),
              button("⏹ Encerrar todas", menuData.bulk("close")),
            ],
            ...(solCount
              ? [
                  [
                    button(
                      "💸 Coletar + vender todas",
                      sends(menuData.bulk("claim")),
                    ),
                  ],
                ]
              : []),
          ]
        : []),
      // The wallet's leftover tokens: offered with or without positions.
      [button("🧹 Vender tudo para SOL", sends(menuData.sweep()))],
      [button("📈 Venda na rede", menuData.limitTokens())],
      [
        input.paused
          ? button("▶️ Retomar automações", sends(menuData.resume()))
          : button("🛑 Pausar automações", menuData.pause()),
      ],
      [menuButton()],
    ],
  };
}
/** End of a bulk run: each failed line with an operation opens it (its way
 * out), "🔁 Tentar falhas" re-reviews the positions that failed or did not
 * run. */
export const bulkKeyboard = (
  retryRef?: string,
  failed: { label: string; ref: string }[] = [],
): InlineButton[][] => [
  ...pairs(
    failed.map((row) =>
      button(clip(`❌ ${row.label}`, 24), menuData.opDetail(row.ref)),
    ),
  ),
  ...(retryRef
    ? [
        [
          button("🔁 Tentar falhas", menuData.retry(retryRef)),
          button("📊 Pools", menuData.pools()),
        ],
      ]
    : resultKeyboard({ outcome: "closed" })),
];
/** Sequential bulk run: one line per position. */
export function bulkProgressText(input: {
  title: string;
  emoji: string;
  rows: {
    pair: string;
    state: "waiting" | "running" | "done" | "failed" | "skipped";
    detail?: string;
  }[];
  note?: string;
}) {
  const done = input.rows.filter((r) =>
    ["done", "failed", "skipped"].includes(r.state),
  ).length;
  const icon = {
    waiting: "▫️",
    running: "⏳",
    done: "✅",
    failed: "❌",
    skipped: "⏭",
  };
  return [
    `<b>${input.emoji} ${escapeHtml(input.title)}</b> · ${done}/${input.rows.length}`,
    quote(
      input.rows.map(
        (row) =>
          `${icon[row.state]} ${escapeHtml(row.pair)}${row.detail ? ` · ${escapeHtml(row.detail)}` : ""}`,
      ),
    ),
    ...(input.note ? [escapeHtml(input.note)] : []),
  ].join("\n");
}
