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
  shortAddress,
} from "./telegram-format";
import {
  DAILY_HOURS,
  NOTIFY_GROUPS,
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
  type PrefsField,
  type PrefsSection,
  TRAIL_CHIPS,
  TRAIL_HEADS,
  menuData,
} from "./telegram-menu-codec";
import { button, check, menuButton, pairs } from "./telegram-menu-common";
import type { Screen } from "./telegram-menu";
import {
  entryLimitLines,
  openingSettingsLines,
} from "./telegram-menu-prefs-chips";
import { trailingChipRows } from "./telegram-menu-tpsl";

// ---- ⚙️ Ajustes -----------------------------------------------------------------
const lamportsText = (lamports: number) => formatSolAmount(lamports / 1e9, 6);
const prefsBack = () => [button("⬅ Ajustes", menuData.prefs()), menuButton()];
const tpslPair = (prefs: TelegramPrefs["tpsl"]) =>
  prefs.takeProfitPercent === undefined && prefs.stopLossPercent === undefined
    ? "off"
    : `${prefs.takeProfitPercent !== undefined ? `+${formatNumber(prefs.takeProfitPercent)}` : "—"}/${prefs.stopLossPercent !== undefined ? `−${formatNumber(prefs.stopLossPercent)}` : "—"}`;
/** What "PnL realizável nas regras novas" does, and what it costs. */
export const REALIZABLE_DEFAULT_HELP = [
  "Julga o stop e o take profit pelo que a venda renderia de verdade (taxa da pool e impacto de preço), não pelo preço de tela. Em pool pequena a posição pode nascer alguns pontos negativa e o stop disparar mais cedo. Usa cotações da Jupiter.",
  "Vale para todo TP/SL novo criado pelo bot. Regras que já existem não mudam: cada uma liga ou desliga na tela 🎯 TP/SL da posição.",
];
/** "⛽ Taxa de prioridade das saídas do TP/SL" (Ajustes → TP/SL). */
export const TPSL_FEE_LABEL = "⛽ Taxa de prioridade das saídas do TP/SL";
const TPSL_FEE_SCOPE =
  "Vale para todo TP/SL novo, do bot e do painel; as regras que já existem mantêm a sua até você tocar em Aplicar às regras abertas.";
/** With the engine's protective priority off (`PROTECTIVE_PRIORITY_FEE_
 * LAMPORTS` unset): every exit bids the market up to the rule's total. */
export const TPSL_FEE_HELP = `O máximo que cada transação de uma saída do TP/SL (stop loss, take profit, trailing, fora da faixa, idade máxima) paga para entrar mais rápido no bloco: o lance segue o mercado, até este valor. ${TPSL_FEE_SCOPE}`;
/** With it on (protective-priority.ts): a protective withdrawal bids at
 * least the rule's whole total, when its proof (the reserve for the other
 * exits) passes. */
export const TPSL_FEE_HELP_PROTECTIVE = `Cada saída de proteção (stop loss, trailing, fora da faixa) paga pelo menos este valor por transação para entrar mais rápido no bloco (se a carteira tiver SOL livre para a reserva das outras saídas; senão, até este valor), e mais se o mercado pedir, até o teto de proteção do engine; take profit e idade máxima pagam até este valor. ${TPSL_FEE_SCOPE}`;
export const TPSL_FEE_APPLY_LABEL = "🔁 Aplicar às regras abertas";
export const tpslFeeText = (lamports: number) =>
  `${lamportsText(lamports)} por saída`;
/** The switch of the trailing for new rules (Ajustes). */
export const TRAILING_DEFAULT_LABEL = "📈 Trailing nas regras novas";
export const TRAILING_DEFAULT_HELP =
  "Ligado, todo TP/SL novo criado pelo bot (junto com uma abertura, ou em uma posição que ainda não tem regra) já nasce com este trailing. Regras que já existem não mudam: cada uma liga, desliga ou ajusta na tela 🎯 TP/SL da posição.";
/** The trailing of new rules as Ajustes shows it. */
const trailingDefaultLines = (tpsl: TelegramPrefs["tpsl"]) => {
  const trailing = tpsl.trailing ?? TRAILING_SUGGESTED;
  return tpsl.trailingOn
    ? [
        `${TRAILING_DEFAULT_LABEL}: on · ${trailingText(trailing)}`,
        ...trailingExplained(trailing, tpsl.takeProfitPercent),
        TRAILING_DEFAULT_HELP,
      ]
    : [
        `${TRAILING_DEFAULT_LABEL}: off`,
        `Ao ligar, começa com ${trailingText(trailing)}. ${TRAILING_DEFAULT_HELP}`,
      ];
};
/** The switch of "taxas ao sair por cima" for new openings (Ajustes). */
export const FEES_ABOVE_DEFAULT_LABEL =
  "💸 Taxas ao sair por cima nas aberturas novas";
/** What it does, and what it leaves alone. */
export const FEES_ABOVE_DEFAULT_HELP = [
  "Ligado, toda abertura nova feita pelo bot já começa com as taxas ao sair por cima ligadas: quando a posição sai da faixa por cima, coleta as taxas e vende o token. Dá para desligar em uma abertura só, na tela dela, sem mudar este ajuste.",
  "Posições que já existem não mudam: cada uma liga ou desliga no cartão da posição.",
];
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
            "O Zap Out, o TP/SL e o Coletar + vender também deixam de vender esses tokens: no stop loss, a liquidez sai da pool mas o token fica na carteira, exposto ao preço.",
            "Toque em um para tirar da lista. Uma saída já em andamento não muda.",
            KEEP_LIST_WALLET,
          ]
        : [
            "📌 Nenhum token marcado para não vender. Para marcar: abra a posição e toque em 🔒 Não vender.",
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
  const head = (title: string, lines: string[]) =>
    [`<b>⚙️ Ajustes · ${title}</b>`, quote(lines)].join("\n");
  if (section === "x")
    return {
      text: head("Execução", [
        `💱 Tolerância de preço ${formatNumber(prefs.slippageBps / 100)}%`,
        `⛽ Taxa de prioridade até ${lamportsText(prefs.priorityFeeLamports)}`,
      ]),
      keyboard: [
        [
          button("💱 Tolerância", menuData.prefs("s")),
          button("⛽ Taxa de prioridade", menuData.prefs("p")),
        ],
        prefsBack(),
      ],
    };
  if (section === "a")
    return {
      text: head("Automações", [
        `🎯 TP/SL na abertura ${tpslPair(prefs.tpsl)}${prefs.tpsl.realizablePnl ? " · realizável" : ""}${prefs.tpsl.trailingOn ? " · trailing" : ""}${prefs.feesAbove ? " · 💸 taxas por cima" : ""}`,
        `📈 Acompanhar: ${followPrefsText(prefs)}`,
        `🧹 ${autoSweepText(prefs)} · ▶️ Zap Out ${prefs.autoResumeZapOut ? "on" : "off"}${keep === null ? " · ⚠️ lista não vender ilegível" : keep !== "locked" && keep.length ? ` · 📌 ${keep.length} não vender` : ""}`,
      ]),
      keyboard: [
        [
          button("🎯 TP/SL", menuData.prefs("t")),
          button("📈 Acompanhar", menuData.prefs("f")),
        ],
        [button("🧹 Varredura automática", menuData.prefs("v"))],
        prefsBack(),
      ],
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
      text: head("Abertura", [
        `🧩 ${MENU_STRATEGY_LABELS[open.strategy]} · ${formatNumber(open.widthPercent)}% abaixo`,
        `💰 ${open.amountSol ? `${open.amountSol} SOL` : "—"} · 📈 Acompanhar ${open.follow ? "on" : "off"}`,
        ...(opening ? openingSettingsLines(opening) : []),
      ]),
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
      text: head(ENTRY_LIMITS_LABEL.replace(/^🛡 /, ""), [
        ...entryLimitLines(opening),
        ENTRY_LIMITS_HELP,
      ]),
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
  if (section === "t")
    return {
      text: head("TP/SL na abertura", [
        `🎯 ${tpslPair(prefs.tpsl)}`,
        `💸 PnL realizável nas regras novas: ${prefs.tpsl.realizablePnl ? "on" : "off"}`,
        ...REALIZABLE_DEFAULT_HELP,
        ...trailingDefaultLines(prefs.tpsl),
        `${FEES_ABOVE_DEFAULT_LABEL}: ${prefs.feesAbove ? "on" : "off"}`,
        ...FEES_ABOVE_DEFAULT_HELP,
        `${TPSL_FEE_LABEL}: ${tpslFeeText(tpslExitFee(prefs))}`,
        options.protectivePriority ? TPSL_FEE_HELP_PROTECTIVE : TPSL_FEE_HELP,
      ]),
      keyboard: [
        [
          ...chips(
            "tt",
            TP_CHIPS,
            (v) => v === prefs.tpsl.takeProfitPercent,
            (v) => `+${v}%`,
          ),
          button(
            check(prefs.tpsl.takeProfitPercent === undefined, "Sem TP"),
            menuData.prefsSet("tt", TP_CHIPS.length),
          ),
        ],
        [
          ...chips(
            "ts",
            SL_CHIPS,
            (v) => v === prefs.tpsl.stopLossPercent,
            (v) => `−${v}%`,
          ),
          button(
            check(prefs.tpsl.stopLossPercent === undefined, "Sem SL"),
            menuData.prefsSet("ts", SL_CHIPS.length),
          ),
        ],
        [
          button(
            `💸 PnL realizável nas regras novas: ${prefs.tpsl.realizablePnl ? "on" : "off"}`,
            menuData.prefsSet("tr", 0),
          ),
        ],
        [
          button(
            `${FEES_ABOVE_DEFAULT_LABEL}: ${prefs.feesAbove ? "on" : "off"}`,
            menuData.prefsSet("tf", 0),
          ),
        ],
        [
          button(
            `${TRAILING_DEFAULT_LABEL}: ${prefs.tpsl.trailingOn ? "on" : "off"}`,
            menuData.prefsSet("tg", 0),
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
  if (section === "n")
    return {
      // Errors pass every mute; TP/SL alerts pass the 🔕 1h of a position
      // unless their group is silenced here.
      text: head("Avisos", [
        groupMuted(prefs, "tpsl")
          ? "Erros sempre chegam."
          : "Erros e alertas de TP/SL sempre chegam.",
      ]),
      keyboard: [
        ...pairs(
          NOTIFY_GROUPS.map((group, i) =>
            button(
              `${groupMuted(prefs, group.key) ? "🔕" : "🔔"} ${group.label}`,
              menuData.prefsSet("nt", i),
            ),
          ),
        ),
        [button("🗓 Resumo", menuData.prefs("d"))],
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
      text: head("Varredura automática", [
        `🧹 ${autoSweepText(prefs)}`,
        AUTO_SWEEP_WARNING,
        "Sem revisão. Ficam: poeira (menos de 0.001 SOL), token em uso por uma operação e token que acabou de chegar.",
        "Antes da primeira venda aviso o que será vendido. Se a rota pagar menos da metade do valor estimado (acima de 0.05 SOL), não vendo sozinho: pergunto. Token preso por mais de uma hora (sem rota, congelado, em uso) vira aviso, uma vez por dia.",
        "Usa a tolerância de preço dos Ajustes; se o mercado recusar o mesmo token em passadas seguidas, sobe um degrau por passada (a escada da venda de proteção).",
        `▶️ Zap Out pausado se retoma sozinho: ${prefs.autoResumeZapOut ? "on" : "off"}`,
        ...keepListLines(keep).map(escapeHtml),
      ]),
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
      text: head("Acompanhar", [
        `📏 Alta para mover: ${percentText(follow.thresholdPercent)} acima do topo da faixa, e sempre com o topo da faixa nova pelo menos ${FOLLOW_MIN_SHIFT_BINS} bins acima do atual (gatilho efetivo em bins: o maior entre a alta e a distância + ${FOLLOW_MIN_SHIFT_BINS}; nunca refaz a faixa nos mesmos bins)`,
        `⏱ Tempo fora da faixa: ${follow.outMinutes ? `move após ${follow.outMinutes} min com o preço ${FOLLOW_MIN_SHIFT_BINS} bins ou mais além de onde um movimento o deixa${follow.glued ? ` (colada: ${followClockBins(1)} bins acima do topo da faixa)` : ""}` : "desligado (só move pela alta)"}`,
        `↕️ Distância depois de mover: ${follow.glued ? "colada no preço (1 bin)" : "a mesma que a faixa tiver do preço ao abrir"}`,
        ...(follow.glued
          ? []
          : [
              `Se a faixa abrir longe do preço (mais que a alta acima), ela move a cada ${FOLLOW_MIN_SHIFT_BINS} bins de alta. A revisão da abertura mostra os bins.`,
            ]),
        ...(plan.warning ? [plan.warning] : []),
        ...(follow.outMinutes
          ? [
              `⏱ Com o tempo ligado a faixa pode mover até ${countOf(Math.max(1, Math.floor(60 / follow.outMinutes)), "vez", "vezes")} por hora só por o preço ficar parado acima dela; o limite de movimentos de cada acompanhamento vale.`,
            ]
          : []),
        "A alta e o tempo valem para acompanhamentos novos. A distância vale para aberturas com acompanhar: ao ligar numa posição que já existe, começa colada (1 bin) ou na que a regra dela já tinha, e dá para escolher na tela 📈 Acompanhar.",
        "Os já ligados mudam na posição: 📈 Acompanhar.",
      ]),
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
  return {
    text: "<b>⚙️ Ajustes</b>",
    keyboard: [
      [
        button("💱 Execução", menuData.prefs("x")),
        button("➕ Abertura", menuData.prefs("o")),
      ],
      [
        button("🤖 Automações", menuData.prefs("a")),
        button("🔔 Avisos", menuData.prefs("n")),
      ],
      // Words only: the cards read the range and the token's value in its
      // market cap or in its price in US$ (telegram-format-range.ts).
      [
        button(
          `📏 Faixa em: ${prefs.valueScale === "usd" ? "Preço USD" : "Market cap"}`,
          menuData.prefsSet("vs", 0),
        ),
      ],
      [
        button("🩺 Status", menuData.status()),
        button("❓ Ajuda", menuData.help()),
      ],
      [menuButton()],
    ],
  };
}
