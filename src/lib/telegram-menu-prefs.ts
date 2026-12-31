import { countOf } from "./plural";
import { compactUsd, formatNumber } from "./display-format";
import {
  activeBinTolerance,
  FOLLOW_MIN_SHIFT_BINS,
  followClockBins,
} from "./range-follow-policy";
import {
  FOLLOW_MINUTES_CHOICES,
  FOLLOW_PERCENT_CHOICES,
  followPlan,
  percentText,
} from "./range-follow-trigger";
import {
  OPENING_TOLERANCE_BINS,
  slippageBpsForBins,
} from "./opening-tolerance";
import {
  escapeHtml,
  formatSolAmount,
  quote,
  quoteFold,
  shortAddress,
} from "./telegram-format";
import {
  DAILY_HOURS,
  NOTIFY_GROUPS,
  NOTICE_MODE_EMOJI,
  dailyMode,
  groupMode,
  groupMuted,
  OPEN_AMOUNT_CHOICES,
  OPEN_WIDTH_CHOICES,
  AUTO_SWEEP_MINUTES,
  PNL_ALERT_CHOICES,
  HOLD_ALERT_HOURS,
  PRIORITY_CHOICES,
  SL_CHIPS,
  SLIPPAGE_CHOICES,
  STRATEGY_CHOICES,
  TP_CHIPS,
  TPSL_FEE_CHOICES,
  tpslExitFee,
  VOLUME_ALERT_FLOOR_CHOICES,
  VOLUME_ALERT_HOURS_CHOICES,
  type TelegramPrefs,
} from "./telegram-prefs";
import {
  VOLUME_ALERT_DEFAULTS,
  volumeAlertRule,
  type VolumeAlertConfig,
} from "./volume-alert";
import {
  ENTRY_HOLDERS_CHOICES,
  ENTRY_LIMITS_HELP,
  ENTRY_LIMITS_LABEL,
  ENTRY_TVL_CHOICES,
  FAST_OPEN_LABEL,
  MARKET_PRICE_CHECK_LABEL,
  RECENT_EXIT_HOUR_CHOICES,
  type OpeningSettings,
} from "./opening-checks";
import {
  keepSymbol,
  SWEEP_KEEP_MAX,
  sweepAlwaysProtected,
  type SweepKeepToken,
} from "./wallet-sweep";
import {
  TRAILING_SUGGESTED,
  trailingExplained,
  trailingText,
} from "./telegram-trailing";
import {
  MENU_STRATEGY_LABELS,
  SHORT_STRATEGY,
  type PrefsField,
  type PrefsSection,
  TRAIL_CHIPS,
  TRAIL_HEADS,
  menuData,
} from "./telegram-menu-codec";
import {
  button,
  check,
  menuButton,
  moreButton,
  pairs,
} from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import {
  entryLimitLines,
  OPENING_SETTINGS_HELP,
  openingSettingsLines,
} from "./telegram-menu-prefs-chips";
import { trailingChipRows } from "./telegram-menu-tpsl";

// ---- ⚙️ Ajustes -----------------------------------------------------------------
const lamportsText = (lamports: number) => formatSolAmount(lamports / 1e9, 6);
/** The groups of 🔔 Avisos as the screen shows them: what the owner acts on
 * and what fills the chat first. */
const NOTICE_ORDER = [
  "range",
  "pnl",
  "follow",
  "updates",
  "triggerAdvice",
  "volume",
  "sweep",
  "feesAbove",
  "tpsl",
  "jupiter",
  "engine",
] as const;
const prefsBack = () => [button("⬅ Ajustes", menuData.prefs()), menuButton()];
const tpslPair = (prefs: TelegramPrefs["tpsl"]) =>
  prefs.takeProfitPercent === undefined && prefs.stopLossPercent === undefined
    ? "off"
    : `${prefs.takeProfitPercent !== undefined ? `+${formatNumber(prefs.takeProfitPercent)}` : "—"}/${prefs.stopLossPercent !== undefined ? `−${formatNumber(prefs.stopLossPercent)}` : "—"}`;
/** "+30% / −15%", "+30%, sem SL", "desligado". */
const tpslWords = (prefs: TelegramPrefs["tpsl"]) => {
  const tp = prefs.takeProfitPercent;
  const sl = prefs.stopLossPercent;
  if (tp === undefined && sl === undefined) return "Sem TP e sem SL";
  if (sl === undefined) return `+${formatNumber(tp!)}%, sem SL`;
  if (tp === undefined) return `−${formatNumber(sl)}%, sem TP`;
  return `+${formatNumber(tp)}% / −${formatNumber(sl)}%`;
};
/** What each option of new TP/SL rules does and costs (folded). */
export const REALIZABLE_DEFAULT_HELP =
  "<b>PnL realizável:</b> julga pelo que a venda renderia de verdade. Em pool pequena o stop pode disparar antes.";
/** "⛽ Taxa de prioridade das saídas do TP/SL" (the engine's log and the
 * typed value say it whole; the screen says "Prioridade"). */
export const TPSL_FEE_LABEL = "⛽ Taxa de prioridade das saídas do TP/SL";
export const TPSL_FEE_APPLY_LABEL = "🔁 Aplicar ⛽ às abertas";
const TPSL_FEE_SCOPE =
  "Vale para todo TP/SL novo, do bot e do painel; os que já existem mantêm a sua até você tocar em Aplicar ⛽ às abertas.";
/** With the engine's protective priority off (`PROTECTIVE_PRIORITY_FEE_
 * LAMPORTS` unset): every exit bids the market up to the rule's total. */
export const TPSL_FEE_HELP = `<b>Prioridade:</b> o máximo pago por transação para sair mais rápido: o lance segue o mercado, até este valor. ${TPSL_FEE_SCOPE}`;
/** With it on (protective-priority.ts): a protective withdrawal bids at
 * least the rule's whole total, when its proof (the reserve for the other
 * exits) passes. */
export const TPSL_FEE_HELP_PROTECTIVE = `<b>Prioridade:</b> uma saída de proteção (stop loss, trailing, fora da faixa) paga pelo menos este valor por transação, se a carteira tiver SOL livre para a reserva das outras saídas (senão, até este valor), e mais se o mercado pedir, até o teto de proteção do engine; take profit e idade máxima pagam até este valor. ${TPSL_FEE_SCOPE}`;
/** "0.0005 SOL por saída": the fee of a rule, as the TP/SL screens say it. */
export const tpslFeeText = (lamports: number) =>
  `${lamportsText(lamports)} por saída`;
export const TRAILING_DEFAULT_HELP =
  "<b>Trailing:</b> protege parte do lucro quando ele recua.";
/** The trailing of new rules as Ajustes shows it: its numbers while on. */
const trailingDefaultLines = (tpsl: TelegramPrefs["tpsl"]) => {
  const trailing = tpsl.trailing ?? TRAILING_SUGGESTED;
  return tpsl.trailingOn
    ? trailingExplained(trailing, tpsl.takeProfitPercent)
    : [];
};
/** The switch of "taxas ao sair por cima" for new openings, and what it
 * leaves alone. */
export const FEES_ABOVE_DEFAULT_LABEL = "Taxas ao sair por cima";
export const FEES_ABOVE_DEFAULT_HELP =
  "<b>Taxas ao sair por cima:</b> coleta e vende o token quando a posição sai da faixa por cima. Dá para desligar em uma abertura só, na tela dela.";
/** The line of an opening's review when the setting is on and this
 * opening was switched off on its own screen. */
export const FEES_ABOVE_OFF_HERE =
  "💸 Taxas ao sair por cima: desligado nesta abertura (o ajuste continua ligado para as próximas)";
/** "🪙 Coletar" and a close without Zap Out leave the tokens in the wallet
 * on purpose. With the automatic sweep on they do not stay there: the
 * review says so, and for how long at most (a token is sold at the second
 * pass that sees it: it must sit a whole interval). */
export const TOKENS_STAY = "🪙 Os tokens ficam na carteira";
export function tokensStayLine(
  prefs: Pick<TelegramPrefs, "autoSweepMinutes"> & {
    /** The wallet's "🔒 Não vender" list (keep-list.ts). */
    keepTokens?: readonly SweepKeepToken[];
  },
  /** The mints this action brings to the wallet. With them the line knows
   * which ones the automatic sweep would sell: none (SOL, stables and the
   * tokens marked "🔒 Não vender") means they do stay. */
  mints?: readonly string[],
) {
  if (!(prefs.autoSweepMinutes > 0)) return TOKENS_STAY;
  const keep = prefs.keepTokens ?? [];
  const brought = [...new Set(mints ?? [])].filter(
    (mint) => !sweepAlwaysProtected(mint),
  );
  const marked = keep.filter((token) => brought.includes(token.mint));
  const names = marked.map((token) => token.symbol).join(", ");
  if (mints && brought.length === marked.length)
    return marked.length
      ? `${TOKENS_STAY}: ${names} ${marked.length === 1 ? "está marcado" : "estão marcados"} para não vender, a varredura automática não ${marked.length === 1 ? "o" : "os"} vende`
      : TOKENS_STAY;
  return `🪙 Os tokens vão para a carteira, mas não ficam: a varredura automática está ligada e os vende para SOL em até ${prefs.autoSweepMinutes * 2} min (menos USDC, USDT e SOL${marked.length ? `; ${names} fica: você marcou para não vender` : ""}). Para ficar com eles, desligue-a antes em Ajustes${brought.length > marked.length && mints ? " ou marque 🔒 Não vender na posição" : ""}.`;
}
/** What the automatic sweep sells, in the owner's words (Ajustes). */
export const AUTO_SWEEP_WARNING =
  "Vende qualquer token da carteira, menos USDC, USDT e SOL.";
/** The owner's list in Ajustes: one line per token, symbol and short mint
 * (the mint is the token; a symbol can be imitated). */
const keepLabel = (token: SweepKeepToken) =>
  `${keepSymbol(token.symbol, token.mint)} (${shortAddress(token.mint)})`;
/** The list is the wallet's, not the pairing's. */
export const KEEP_LIST_WALLET =
  "A lista é desta carteira: se o cofre trocar de carteira, a nova começa sem nenhum token marcado e a desta fica guardada.";
/** The list could not be read: nothing is sold on it, and the way out. */
export const KEEP_LIST_BROKEN =
  "⚠️ Não consegui ler a lista de tokens que você marcou para não vender. Enquanto isso a varredura, o Zap Out e o TP/SL não vendem nada (a saída não começa). Se continuar, toque em 🗑 Refazer a lista: ela recomeça só com o token de cada Auto Grid em andamento, e você marca de novo os outros na posição.";
/** What Ajustes shows of the list: the tokens; null when it cannot be
 * read; "locked" without a wallet (vault locked). */
export type KeepShown = readonly SweepKeepToken[] | null | "locked";
export const keepListLines = (keep: KeepShown) =>
  keep === null
    ? [KEEP_LIST_BROKEN]
    : keep === "locked"
      ? [
          "📌 Tokens marcados para não vender: destrave o cofre para ver a lista da carteira.",
        ]
      : keep.length
        ? [
            `📌 Marcados para não vender (${keep.length}/${SWEEP_KEEP_MAX}), também em 🧹 Vender tudo:`,
            ...keep.map((token) => `• ${keepLabel(token)}`),
            "⚠️ Nem o stop loss vende estes: a liquidez sai da pool e o token fica na carteira, exposto ao preço.",
            "Toque em um para tirar da lista.",
          ]
        : [
            "📌 Nenhum token marcado para não vender. Para marcar: abra a posição e toque em 🔒 Não vender.",
          ];
/** What the list does, folded under it. */
export const keepListHelp = (keep: KeepShown) =>
  keep === null || keep === "locked"
    ? []
    : [
        ...(keep.length
          ? [
              "O Zap Out, o TP/SL e o Coletar + vender também deixam de vender os tokens marcados. Uma saída já em andamento não muda.",
            ]
          : []),
        KEEP_LIST_WALLET,
      ];
/** "📉 Alerta de volume: 24h abaixo de $10K por 2 h" / "… off". */
export const volumeAlertLine = (volume: VolumeAlertConfig) =>
  volume.enabled
    ? `📉 Alerta de volume: ${volumeAlertRule(volume)}`
    : "📉 Alerta de volume off";
/** A chip of the volume alert (index already validated by the codec): a
 * floor turns it on, past the last floor is "off"; the hours keep the
 * switch as it is. */
export function applyVolumeAlertChip(
  volume: VolumeAlertConfig,
  field: "va" | "vh",
  index: number,
): VolumeAlertConfig {
  if (field === "vh")
    return { ...volume, hours: VOLUME_ALERT_HOURS_CHOICES[index] };
  const floorUsd = VOLUME_ALERT_FLOOR_CHOICES[index];
  return floorUsd === undefined
    ? { ...volume, enabled: false }
    : { ...volume, enabled: true, floorUsd };
}
export const isVolumeAlertField = (field: PrefsField): field is "va" | "vh" =>
  field === "va" || field === "vh";
const autoSweepText = (prefs: Pick<TelegramPrefs, "autoSweepMinutes">) =>
  prefs.autoSweepMinutes
    ? `Varredura automática a cada ${prefs.autoSweepMinutes} min`
    : "Varredura automática desligada";
/** "alta de 5% · tempo off · distância da abertura". */
const followPrefsText = (prefs: Pick<TelegramPrefs, "followTrigger">) =>
  `alta de ${percentText(prefs.followTrigger.thresholdPercent)} · ${prefs.followTrigger.outMinutes ? `${prefs.followTrigger.outMinutes} min fora` : "tempo off"} · ${prefs.followTrigger.glued ? "colada" : "distância da abertura"}`;
export function prefsScreen(
  prefs: TelegramPrefs,
  section?: PrefsSection,
  /** The wallet's "🔒 Não vender" list (its own record, keep-list.ts). */
  keep: KeepShown = [],
  /** The wallet's volume alert (its own record, volume-alert.ts). */
  volume: VolumeAlertConfig = VOLUME_ALERT_DEFAULTS,
  /** The wallet's opening checks (their own record); absent: not shown. */
  opening?: OpeningSettings,
  /** The engine's protective priority is on (the TP/SL fee help says what
   * a protective exit then pays). */
  options: { protectivePriority?: boolean } = {},
): Screen {
  const open = prefs.open;
  const chips = <T>(
    field: PrefsField,
    values: readonly T[],
    selected: (value: T) => boolean,
    label: (value: T) => string,
  ) =>
    values.map((value, i) =>
      button(check(selected(value), label(value)), menuData.prefsSet(field, i)),
    );
  /** A section: how it is, and what explains it folded under it. */
  const head = (title: string, lines: string[], help: string[] = []) =>
    [
      `<b>⚙️ Ajustes · ${title}</b>`,
      quote(lines),
      ...(help.length ? [quoteFold(help)] : []),
    ].join("\n");
  /** A group of notices, with how it arrives now; a chip carries the
   * group's own index, whatever its place on the screen. */
  const noticeChip = (key: string) => {
    const i = NOTIFY_GROUPS.findIndex((group) => group.key === key);
    return button(
      `${NOTICE_MODE_EMOJI[groupMode(prefs, key)]} ${NOTIFY_GROUPS[i].label}`,
      menuData.prefsSet("nt", i),
    );
  };
  if (section === "s")
    return {
      text: head("Tolerância de preço (slippage)", [
        `💱 Atual ${formatNumber(prefs.slippageBps / 100)}%`,
        // In a deposit the slippage is how many bins the price may move:
        // the same percentage is fewer bins the larger the bin step.
        prefs.depositMinBins
          ? `🎚 Abrir e adicionar: mín. ${OPENING_TOLERANCE_BINS} bins (${formatNumber(slippageBpsForBins(OPENING_TOLERANCE_BINS, 100) / 100)}% em bin step 100)`
          : `🎚 Abrir e adicionar: só a tolerância (${countOf(activeBinTolerance(prefs.slippageBps, 100), "bin", "bins")} em bin step 100)`,
      ]),
      keyboard: [
        chips(
          "sl",
          SLIPPAGE_CHOICES,
          (v) => v === prefs.slippageBps,
          (v) => `${formatNumber(v / 100)}%`,
        ),
        [
          button(
            `🎚 Mínimo de ${OPENING_TOLERANCE_BINS} bins: ${prefs.depositMinBins ? "on" : "off"}`,
            menuData.prefsSet("sb", 0),
          ),
        ],
        prefsBack(),
      ],
    };
  if (section === "p")
    return {
      text: head("Taxa de prioridade", [
        `⛽ Até ${lamportsText(prefs.priorityFeeLamports)} por transação`,
      ]),
      keyboard: [
        ...pairs(
          chips(
            "pf",
            PRIORITY_CHOICES,
            (v) => v === prefs.priorityFeeLamports,
            (v) => formatNumber(v / 1e9, { maximumFractionDigits: 6 }),
          ),
        ),
        prefsBack(),
      ],
    };
  if (section === "o")
    return {
      text: head(
        "Abertura",
        [
          `🧩 ${MENU_STRATEGY_LABELS[open.strategy]} · ${formatNumber(open.widthPercent)}% abaixo`,
          `💰 ${open.amountSol ? `${open.amountSol} SOL` : "—"} · 📈 Acompanhar ${open.follow ? "on" : "off"}`,
          ...(opening ? openingSettingsLines(opening) : []),
        ],
        opening ? OPENING_SETTINGS_HELP : [],
      ),
      keyboard: [
        ...pairs(
          chips(
            "os",
            STRATEGY_CHOICES,
            (v) => v === open.strategy,
            (v) => MENU_STRATEGY_LABELS[v],
          ),
        ),
        chips(
          "ow",
          OPEN_WIDTH_CHOICES,
          (v) => v === open.widthPercent,
          (v) => `${v}%`,
        ),
        chips(
          "oa",
          OPEN_AMOUNT_CHOICES,
          (v) => v === open.amountSol,
          (v) => `${v} SOL`,
        ),
        [
          button(
            `📈 Acompanhar: ${open.follow ? "on" : "off"}`,
            menuData.prefsSet("of", 0),
          ),
        ],
        ...(opening
          ? [
              [
                ...chips(
                  "ox",
                  RECENT_EXIT_HOUR_CHOICES,
                  (v) => v === opening.recentExitHours,
                  (v) => `🕒 ${v} h`,
                ),
                button(
                  check(opening.recentExitHours === 0, "off"),
                  menuData.prefsSet("ox", RECENT_EXIT_HOUR_CHOICES.length),
                ),
              ],
              [
                button(
                  `${MARKET_PRICE_CHECK_LABEL}: ${opening.marketPriceOff ? "off" : "on"}`,
                  menuData.prefsSet("om", 0),
                ),
              ],
              [
                button(
                  `${FAST_OPEN_LABEL}: ${opening.fastOpen ? "on" : "off"}`,
                  menuData.prefsSet("oq", 0),
                ),
              ],
            ]
          : []),
        ...(opening ? [[button(ENTRY_LIMITS_LABEL, menuData.prefs("e"))]] : []),
        prefsBack(),
      ],
    };
  if (section === "e" && opening)
    return {
      text: head(
        ENTRY_LIMITS_LABEL.replace(/^🛡 /, ""),
        [...entryLimitLines(opening)],
        [ENTRY_LIMITS_HELP],
      ),
      keyboard: [
        [
          ...chips(
            "et",
            ENTRY_TVL_CHOICES,
            (v) => v === opening.minTvlUsd,
            (v) => `🏦 ${compactUsd(v)}`,
          ),
          button(
            check(opening.minTvlUsd === undefined, "off"),
            menuData.prefsSet("et", ENTRY_TVL_CHOICES.length),
          ),
        ],
        [
          ...chips(
            "eh",
            ENTRY_HOLDERS_CHOICES,
            (v) => v === opening.maxTopHoldersPercent,
            (v) => `👥 ${v}%`,
          ),
          button(
            check(opening.maxTopHoldersPercent === undefined, "off"),
            menuData.prefsSet("eh", ENTRY_HOLDERS_CHOICES.length),
          ),
        ],
        [
          button(
            `🚩 Pool suspeita/fora do índice: ${opening.blockFlagged ? "bloqueia" : "off"}`,
            menuData.prefsSet("ef", 0),
          ),
        ],
        [
          button(
            `🔑 Mint/freeze ativo: ${opening.blockAuthorities ? "bloqueia" : "off"}`,
            menuData.prefsSet("ea", 0),
          ),
        ],
        [
          button(
            `❔ Sem dado: ${opening.blockUnknown ? "bloqueia" : "só avisa"}`,
            menuData.prefsSet("eu", 0),
          ),
        ],
        prefsBack(),
      ],
    };
  if (section === "t") {
    const { takeProfitPercent: tp, stopLossPercent: sl } = prefs.tpsl;
    const trailing = trailingDefaultLines(prefs.tpsl);
    return {
      text: [
        "<b>🎯 TP/SL das posições novas</b>",
        `${tpslWords(prefs.tpsl)} · as abertas não mudam`,
        // A typed value: no chip shows it.
        ...((TPSL_FEE_CHOICES as readonly number[]).includes(tpslExitFee(prefs))
          ? []
          : [`⛽ ${tpslFeeText(tpslExitFee(prefs))}`]),
        ...(trailing.length ? [quote(trailing)] : []),
        quoteFold([
          REALIZABLE_DEFAULT_HELP,
          // Off: what a tap starts it with.
          prefs.tpsl.trailingOn
            ? TRAILING_DEFAULT_HELP
            : `${TRAILING_DEFAULT_HELP} Ao ligar, começa com ${trailingText(prefs.tpsl.trailing ?? TRAILING_SUGGESTED)}.`,
          FEES_ABOVE_DEFAULT_HELP,
          options.protectivePriority ? TPSL_FEE_HELP_PROTECTIVE : TPSL_FEE_HELP,
        ]),
      ].join("\n"),
      keyboard: [
        // The first chip of each row says which one it is.
        [
          ...chips(
            "tt",
            TP_CHIPS,
            (v) => v === tp,
            (v) => `${v === TP_CHIPS[0] ? "TP " : ""}+${v}%`,
          ),
          button(
            check(tp === undefined, "off"),
            menuData.prefsSet("tt", TP_CHIPS.length),
          ),
        ],
        [
          ...chips(
            "ts",
            SL_CHIPS,
            (v) => v === sl,
            (v) => `${v === SL_CHIPS[0] ? "SL " : ""}−${v}%`,
          ),
          button(
            check(sl === undefined, "off"),
            menuData.prefsSet("ts", SL_CHIPS.length),
          ),
        ],
        [
          button(
            `PnL realizável: ${prefs.tpsl.realizablePnl ? "on" : "off"}`,
            menuData.prefsSet("tr", 0),
          ),
          button(
            `Trailing: ${prefs.tpsl.trailingOn ? "on" : "off"}`,
            menuData.prefsSet("tg", 0),
          ),
        ],
        [
          button(
            `${FEES_ABOVE_DEFAULT_LABEL}: ${prefs.feesAbove ? "on" : "off"}`,
            menuData.prefsSet("tf", 0),
          ),
        ],
        ...(prefs.tpsl.trailingOn
          ? trailingChipRows(
              prefs.tpsl.trailing ?? TRAILING_SUGGESTED,
              (field, value) =>
                menuData.prefsSet(
                  TRAIL_HEADS[field],
                  value === null
                    ? TRAIL_CHIPS[field].length
                    : TRAIL_CHIPS[field].indexOf(value),
                ),
            )
          : []),
        chips(
          "tx",
          TPSL_FEE_CHOICES,
          (v) => v === tpslExitFee(prefs),
          (v) => `⛽ ${formatNumber(v / 1e9, { maximumFractionDigits: 6 })}`,
        ),
        [
          button("✏️ Digitar taxa", menuData.prefsSet("ty", 0)),
          button(TPSL_FEE_APPLY_LABEL, menuData.prefsSet("tz", 0)),
        ],
        prefsBack(),
      ],
    };
  }
  if (section === "n")
    return {
      // Errors pass every mute; TP/SL alerts pass the 🔕 1h of a position
      // unless their group is silenced here.
      text: [
        "<b>🔔 Avisos e som</b>",
        "🔔 com som · 🔕 sem som · ✖ desligado",
        groupMuted(prefs, "tpsl")
          ? "Erros sempre chegam com som."
          : "Erros e TP/SL sempre chegam com som.",
      ].join("\n"),
      keyboard: [
        ...pairs([
          ...NOTICE_ORDER.slice(0, 5).map(noticeChip),
          button(
            `${NOTICE_MODE_EMOJI[dailyMode(prefs)]} Resumo diário`,
            menuData.prefsSet("ds", 0),
          ),
          ...NOTICE_ORDER.slice(5).map(noticeChip),
        ]),
        [button("🗓 Horário do resumo e alertas", menuData.prefs("d"))],
        prefsBack(),
      ],
    };
  if (section === "d")
    return {
      text: head("Resumo e alertas", [
        `🗓 Resumo diário ${prefs.dailyHour !== undefined ? `${String(prefs.dailyHour).padStart(2, "0")}:00` : "off"}`,
        `📊 Alerta de PnL ${prefs.pnlAlertPercent !== undefined ? `±${formatNumber(prefs.pnlAlertPercent)}%` : "off"}`,
        `⏰ Aviso de posição aberta ${prefs.holdAlertHours !== undefined ? `há mais de ${prefs.holdAlertHours} h` : "off"}`,
        volumeAlertLine(volume),
      ]),
      keyboard: [
        [
          ...chips(
            "dh",
            DAILY_HOURS,
            (v) => v === prefs.dailyHour,
            (v) => `${String(v).padStart(2, "0")}h`,
          ),
          button(
            check(prefs.dailyHour === undefined, "off"),
            menuData.prefsSet("dh", DAILY_HOURS.length),
          ),
        ],
        [
          ...chips(
            "pa",
            PNL_ALERT_CHOICES,
            (v) => v === prefs.pnlAlertPercent,
            (v) => `±${v}%`,
          ),
          button(
            check(prefs.pnlAlertPercent === undefined, "off"),
            menuData.prefsSet("pa", PNL_ALERT_CHOICES.length),
          ),
        ],
        [
          ...chips(
            "ha",
            HOLD_ALERT_HOURS,
            (v) => v === prefs.holdAlertHours,
            (v) => `⏰ ${v}h`,
          ),
          button(
            check(prefs.holdAlertHours === undefined, "off"),
            menuData.prefsSet("ha", HOLD_ALERT_HOURS.length),
          ),
        ],
        [
          ...chips(
            "va",
            VOLUME_ALERT_FLOOR_CHOICES,
            (v) => volume.enabled && v === volume.floorUsd,
            (v) => compactUsd(v),
          ),
          button(
            check(!volume.enabled, "off"),
            menuData.prefsSet("va", VOLUME_ALERT_FLOOR_CHOICES.length),
          ),
        ],
        chips(
          "vh",
          VOLUME_ALERT_HOURS_CHOICES,
          (v) => v === volume.hours,
          (v) => `${v} h`,
        ),
        prefsBack(),
      ],
    };
  if (section === "v")
    return {
      text: head(
        "Varredura automática",
        [
          `🧹 ${autoSweepText(prefs)}`,
          AUTO_SWEEP_WARNING,
          `▶️ Zap Out pausado se retoma sozinho: ${prefs.autoResumeZapOut ? "on" : "off"}`,
          ...keepListLines(keep).map(escapeHtml),
        ],
        [
          "Sem revisão. Ficam: poeira (menos de 0.001 SOL), token em uso por uma operação e token que acabou de chegar.",
          "Antes da primeira venda aviso o que será vendido. Se a rota pagar menos da metade do valor estimado (acima de 0.05 SOL), não vendo sozinho: pergunto. Token preso por mais de uma hora (sem rota, congelado, em uso) vira aviso, uma vez por dia.",
          "Usa a tolerância de preço dos Ajustes; se o mercado recusar o mesmo token em passadas seguidas, sobe um degrau por passada (a escada da venda de proteção).",
          ...keepListHelp(keep).map(escapeHtml),
        ],
      ),
      keyboard: [
        [
          ...chips(
            "sv",
            AUTO_SWEEP_MINUTES,
            (v) => v === prefs.autoSweepMinutes,
            (v) => `${v} min`,
          ),
          button(
            check(prefs.autoSweepMinutes === 0, "off"),
            menuData.prefsSet("sv", AUTO_SWEEP_MINUTES.length),
          ),
        ],
        [
          button(
            `▶️ Retomar Zap Out: ${prefs.autoResumeZapOut ? "on" : "off"}`,
            menuData.prefsSet("zr", 0),
          ),
        ],
        ...(keep === null
          ? [[button("🗑 Refazer a lista", menuData.keepReset())]]
          : pairs(
              (keep === "locked" ? [] : keep).map((token) =>
                button(
                  `🔓 ${keepLabel(token)}`,
                  menuData.keepRemove(token.mint),
                ),
              ),
            )),
        prefsBack(),
      ],
    };
  if (section === "f") {
    const follow = prefs.followTrigger;
    // Bin step 100 as the example, as the slippage screen does: the bins
    // of each pool are shown where the rule is turned on.
    const plan = followPlan(
      {
        thresholdPercent: follow.thresholdPercent,
        outMinutes: follow.outMinutes,
        gap: 1,
      },
      100,
    );
    return {
      text: head(
        "Acompanhar",
        [
          `📈 ${followPrefsText(prefs)}`,
          ...(plan.warning ? [plan.warning] : []),
        ],
        [
          `📏 Alta para mover: ${percentText(follow.thresholdPercent)} acima do topo da faixa, e sempre com o topo da faixa nova pelo menos ${FOLLOW_MIN_SHIFT_BINS} bins acima do atual (gatilho efetivo em bins: o maior entre a alta e a distância + ${FOLLOW_MIN_SHIFT_BINS}; nunca refaz a faixa nos mesmos bins)`,
          `⏱ Tempo fora da faixa: ${follow.outMinutes ? `move após ${follow.outMinutes} min com o preço ${FOLLOW_MIN_SHIFT_BINS} bins ou mais além de onde um movimento o deixa${follow.glued ? ` (colada: ${followClockBins(1)} bins acima do topo da faixa)` : ""}` : "desligado (só move pela alta)"}`,
          `↕️ Distância depois de mover: ${follow.glued ? "colada no preço (1 bin)" : "a mesma que a faixa tiver do preço ao abrir"}`,
          ...(follow.glued
            ? []
            : [
                `Se a faixa abrir longe do preço (mais que a alta acima), ela move a cada ${FOLLOW_MIN_SHIFT_BINS} bins de alta. A revisão da abertura mostra os bins.`,
              ]),
          ...(follow.outMinutes
            ? [
                `⏱ Com o tempo ligado a faixa pode mover até ${countOf(Math.max(1, Math.floor(60 / follow.outMinutes)), "vez", "vezes")} por hora só por o preço ficar parado acima dela; o limite de movimentos de cada acompanhamento vale.`,
              ]
            : []),
          "A alta e o tempo valem para acompanhamentos novos. A distância vale para aberturas com acompanhar: ao ligar numa posição que já existe, começa colada (1 bin) ou na que a regra dela já tinha, e dá para escolher na tela 📈 Acompanhar.",
          "Os já ligados mudam na posição: 📈 Acompanhar.",
        ],
      ),
      keyboard: [
        chips(
          "fp",
          FOLLOW_PERCENT_CHOICES,
          (v) => v === follow.thresholdPercent,
          (v) => `${v}%`,
        ),
        [
          ...chips(
            "fm",
            FOLLOW_MINUTES_CHOICES,
            (v) => v === follow.outMinutes,
            (v) => `${v} min`,
          ),
          button(
            check(follow.outMinutes === 0, "off"),
            menuData.prefsSet("fm", FOLLOW_MINUTES_CHOICES.length),
          ),
        ],
        [
          button(
            `📎 Colada no preço: ${follow.glued ? "on" : "off"}`,
            menuData.prefsSet("fg", 0),
          ),
        ],
        prefsBack(),
      ],
    };
  }
  // The whole of it on one screen, each button with how it is now. "x" and
  // "a" are the groups of screens sent before (💱 Execução, 🤖 Automações).
  const strategy = SHORT_STRATEGY[open.strategy];
  return {
    text: [
      "<b>⚙️ Ajustes</b>",
      "Toque para mudar.",
      ...(keep === null
        ? ["⚠️ Lista de tokens para não vender ilegível: abra 🧹 Varredura."]
        : []),
    ].join("\n"),
    keyboard: [
      [
        button(
          `💱 Tolerância ${formatNumber(prefs.slippageBps / 100)}%`,
          menuData.prefs("s"),
        ),
        button(
          `⛽ Prioridade ${formatNumber(prefs.priorityFeeLamports / 1e9, { maximumFractionDigits: 6 })}`,
          menuData.prefs("p"),
        ),
      ],
      [
        button(
          `➕ Abertura: ${strategy} ${formatNumber(open.widthPercent)}%`,
          menuData.prefs("o"),
        ),
        button(`🎯 TP/SL ${tpslPair(prefs.tpsl)}`, menuData.prefs("t")),
      ],
      [
        button(
          `📈 Acompanhar ${percentText(prefs.followTrigger.thresholdPercent)}`,
          menuData.prefs("f"),
        ),
        button(
          `🧹 Varredura ${prefs.autoSweepMinutes ? `${prefs.autoSweepMinutes} min` : "off"}`,
          menuData.prefs("v"),
        ),
      ],
      // The switch on the right, where neither "⚙️ Ajustes" of ☰ Mais nor
      // "⬅ Ajustes" of a section was (telegram-double-tap-layout.test.ts).
      // Words only: the cards read the range and the token's value in its
      // market cap or in its price in US$ (telegram-format-range.ts).
      [
        button("🔔 Avisos e som", menuData.prefs("n")),
        button(
          `📏 Faixa em ${prefs.valueScale === "usd" ? "US$" : "MC"}`,
          menuData.prefsSet("vs", 0),
        ),
      ],
      [moreButton()],
    ],
  };
}
