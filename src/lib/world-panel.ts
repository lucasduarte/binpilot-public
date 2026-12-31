import {
  positionList,
  type PositionFilter,
  type PositionSort,
} from "./dashboard";
import type { Position } from "./types";
import type { Quote } from "./quote";
import {
  filterWorld,
  worldOf,
  type ClosedWorldCarrier,
} from "./portfolio-world";
import { usdWorldVisible } from "./portfolio-usd-totals";
import {
  allManual,
  type KindOf,
  type ListedKind,
  type PanelKind,
  type PositionKind,
} from "./position-kind";

/** localStorage key of the open panel (a per-browser convenience). */
export const WORLD_TAB_KEY = "binpilot-community:world-tab";

/** The value of `data-world` on a panel, a strip and the tab of a world; the
 * CSS custom properties of each world are scoped by it (globals.css). */
export const worldAttr = (world: Quote): "sol" | "usd" =>
  world === "USDC" ? "usd" : "sol";

/** A stored choice, or undefined for anything that is not a world. */
export function parseWorldTab(value: unknown): Quote | undefined {
  return value === "SOL" || value === "USDC" ? value : undefined;
}

/** The remembered panel; undefined when nothing valid is stored or the
 * browser storage is unavailable (private window, blocked site data). */
export function readWorldTab(
  storage?: Pick<Storage, "getItem">,
): Quote | undefined {
  try {
    return parseWorldTab((storage ?? localStorage).getItem(WORLD_TAB_KEY));
  } catch {
    return undefined;
  }
}

/** Remembers the open panel; false when the browser refused (the panel still
 * changes for this visit). */
export function saveWorldTab(
  world: Quote,
  storage?: Pick<Storage, "setItem">,
): boolean {
  try {
    (storage ?? localStorage).setItem(WORLD_TAB_KEY, world);
    return true;
  } catch {
    return false;
  }
}

/** Whether the dollar panel exists: the dollar world has a position or a
 * closed record (the same test that shows its strip, `usdWorldVisible`), or
 * the owner turned the world on (a tab with 0 is then shown). */
export function dollarTabVisible(
  positions: readonly Position[],
  closed: readonly ClosedWorldCarrier[],
  worldEnabled: boolean,
): boolean {
  return worldEnabled || usdWorldVisible(positions, closed);
}

/** A tab of the board: a world and a type ("SOL · Auto Grid"), the manual
 * positions of both worlds ("Manuais", id "manual"), those of the saved
 * wallets shown from outside ("De fora", id "outside") or every position of
 * both worlds ("Todas", id "all"). */
export type PanelTabId =
  | "all"
  | "SOL:auto-grid"
  | "SOL:dual"
  | "USDC:auto-grid"
  | "USDC:dual"
  | "manual"
  | "outside";
/** A tab that spans both worlds (no world of its own). */
export const bothWorldsKind = (
  kind: PanelKind,
): kind is "manual" | "all" | "outside" =>
  kind === "manual" || kind === "all" || kind === "outside";
export const panelTabId = (world: Quote, kind: PanelKind): PanelTabId =>
  bothWorldsKind(kind) ? kind : `${world}:${kind}`;

export type WorldTabItem = {
  id: PanelTabId;
  /** The world of the tab; none for "Manuais", "De fora" and "Todas" (both
   * worlds). */
  world?: Quote;
  kind: PanelKind;
  label: string;
  /** Open positions of the tab; undefined while they are not read. */
  count: number | undefined;
  /** Of those, the ones out of their range: the tab says so, so a position
   * out of the range is never hidden behind another tab. */
  outside: number | undefined;
};

export const OUTSIDE_LABEL = "De fora";
export const KIND_LABEL = {
  "auto-grid": "Auto Grid",
  dual: "Auto Grid dual",
} as const;

/** The positions a tab lists: the world's of that type; "Manuais" (no
 * world) lists the manual ones of both worlds, "Todas" every one. */
export function panelPositions(
  positions: readonly Position[],
  world: Quote | undefined,
  kind: PanelKind,
  kindOf: KindOf<ListedKind> = allManual,
): Position[] {
  const listed = world ? filterWorld(positions, world) : [...positions];
  return kind === "all"
    ? listed
    : listed.filter((p) => kindOf(p.address) === kind);
}

/** The tab that shows `position` ("Ver posição" of an alert): the open one
 * when it lists it, else the position's own world and type ("Manuais" lists
 * both worlds). */
export function tabShowing(
  position: Position,
  open: { world: Quote; kind: PanelKind },
  kindOf: KindOf<ListedKind> = allManual,
): { world: Quote; kind: PanelKind } {
  const listed = panelPositions(
    [position],
    bothWorldsKind(open.kind) ? undefined : open.world,
    open.kind,
    kindOf,
  );
  if (listed.length) return open;
  return { world: worldOf(position), kind: kindOf(position.address) };
}

/** The tabs in order: "Todas" (every position of both worlds) first, only
 * when there are two other tabs or more (with one it would repeat it); SOL ·
 * Auto Grid always and SOL · Auto Grid dual while the dual is on
 * (`dualEnabled`; off, only when a dual position is still listed); the
 * Dólar pair only when the dollar panel exists; "Manuais" (both worlds)
 * only once read and with at least one manual position; "De fora" while a
 * saved wallet is shown (`outside`; its positions count in "Todas" too). */
export function worldTabs(
  positions: readonly Position[],
  dollarVisible: boolean,
  loaded: boolean,
  kindOf: KindOf = allManual,
  dualEnabled = true,
  outside?: { positions: readonly Position[]; loaded: boolean },
): WorldTabItem[] {
  const listed = (world: Quote | undefined, kind: PanelKind) =>
    kind === "outside"
      ? outside?.loaded
        ? [...outside.positions]
        : undefined
      : !loaded
        ? undefined
        : kind === "all" && outside
          ? [...positions, ...outside.positions]
          : panelPositions(positions, world, kind, kindOf);
  const tab = (
    id: PanelTabId,
    kind: PanelKind,
    label: string,
    world?: Quote,
  ): WorldTabItem => {
    const own = listed(world, kind);
    return {
      id,
      ...(world ? { world } : {}),
      kind,
      label,
      count: own?.length,
      outside: own?.filter((p) => !p.inRange).length,
    };
  };
  const pair = (world: Quote): WorldTabItem[] =>
    (["auto-grid", "dual"] as const)
      .map((kind) =>
        tab(
          panelTabId(world, kind),
          kind,
          `${world === "USDC" ? "Dólar" : "SOL"} · ${KIND_LABEL[kind]}`,
          world,
        ),
      )
      .filter((t) => t.kind !== "dual" || dualEnabled || (t.count ?? 0) > 0);
  const manualTab = tab("manual", "manual", "Manuais");
  const manual = manualTab.count;
  const own = [
    ...pair("SOL"),
    ...(dollarVisible ? pair("USDC") : []),
    ...(manual ? [manualTab] : []),
    ...(outside ? [tab("outside", "outside", OUTSIDE_LABEL)] : []),
  ];
  return own.length >= 2 ? [tab("all", "all", "Todas"), ...own] : own;
}

/** The open type. A choice wins while its tab exists ("Manuais" goes away at
 * 0); one only `stored` (remembered by the browser, not picked in this
 * visit) also needs a position there, so a new visit never opens on an
 * empty tab while the positions are in another. Without one: Auto Grid of
 * the open world if it has any, else its Auto Grid dual if it has any, else
 * Manuais if it exists, else De fora if it has any, else Auto Grid (the
 * empty tab says so). */
export function activeKind(input: {
  choice: PanelKind | undefined;
  world: Quote;
  tabs: readonly WorldTabItem[];
  stored?: boolean;
}): PanelKind {
  const tab = (id: PanelTabId) => input.tabs.find((t) => t.id === id);
  const chosen = input.choice && tab(panelTabId(input.world, input.choice));
  if (input.choice && chosen && !(input.stored && chosen.count === 0))
    return input.choice;
  if ((tab(panelTabId(input.world, "auto-grid"))?.count ?? 0) > 0)
    return "auto-grid";
  if ((tab(panelTabId(input.world, "dual"))?.count ?? 0) > 0) return "dual";
  if (tab("manual")) return "manual";
  // Only once his own were read: a read of his that is late or failed keeps
  // his tab, where that is said.
  if (
    (tab("outside")?.count ?? 0) > 0 &&
    input.tabs.some((t) => t.id !== "outside" && t.count !== undefined)
  )
    return "outside";
  return "auto-grid";
}

/** The panel that is open. `choice` is what the owner (or a stored choice, an
 * opening link, a new dollar position) picked. Without a choice: SOL, unless
 * there are dollar positions and no SOL one. A dollar choice while the dollar
 * panel does not exist falls back to SOL. */
export function activeWorld(input: {
  choice: Quote | undefined;
  solCount: number;
  dollarCount: number;
  dollarVisible: boolean;
}): Quote {
  if (!input.dollarVisible) return "SOL";
  if (input.choice) return input.choice;
  return input.solCount === 0 && input.dollarCount > 0 ? "USDC" : "SOL";
}

/** The positions a panel lists: its own world's, in their order. */
export const positionsOfWorld = (
  positions: readonly Position[],
  world: Quote,
): Position[] => filterWorld(positions, world);

/** The tab that a keyboard key moves to (arrows wrap, Home / End jump);
 * undefined for any other key or a single tab. */
export function tabAfterKey(
  tabs: readonly WorldTabItem[],
  current: PanelTabId,
  key: string,
): WorldTabItem | undefined {
  if (tabs.length < 2) return undefined;
  const index = Math.max(
    0,
    tabs.findIndex((t) => t.id === current),
  );
  const last = tabs.length - 1;
  const target =
    key === "ArrowRight" || key === "ArrowDown"
      ? index === last
        ? 0
        : index + 1
      : key === "ArrowLeft" || key === "ArrowUp"
        ? index === 0
          ? last
          : index - 1
        : key === "Home"
          ? 0
          : key === "End"
            ? last
            : undefined;
  return target === undefined ? undefined : tabs[target];
}

/** How long after the owner sends a dollar opening its new position may still
 * open the dollar panel by itself. */
export const DOLLAR_OPENING_WINDOW_MS = 10 * 60_000;

/** The mark left when the owner CONFIRMS (sends) a dollar opening: when, and
 * every position address the panel knew at that moment, of both worlds. */
export type DollarOpeningMark = {
  at: number;
  known: ReadonlySet<string>;
  /** The type the opening asked for (openingKind). The rule itself reaches
   * the panel only with the next services read, after the position does, so
   * the tab comes from here, never from the rules at switch time. */
  kind?: PositionKind;
};

/** The type an opening creates: an Auto Grid dual opening, an Auto Grid
 * opening, or a plain (manual) one. */
export function openingKind(input: {
  autoGrid?: unknown;
  autoGridDual?: { kind?: string };
}): PositionKind {
  if (input.autoGridDual && (input.autoGridDual.kind ?? "open") === "open")
    return "dual";
  return input.autoGrid ? "auto-grid" : "manual";
}

/** The type an automatic switch may remember: never "Manuais" (the tab can
 * vanish and a stored manual choice would hide the world's automations).
 * The owner's own click remembers whatever he chose ("Todas" included). */
export const kindToRemember = (
  kind: PanelKind,
  ownerClick: boolean,
): PanelKind | undefined =>
  ownerClick || kind !== "manual" ? kind : undefined;

export function isDollarOpening(op: {
  quote?: Quote;
  input: { action: string; quote?: Quote };
}): boolean {
  return (
    op.input.action === "open" &&
    (op.quote === "USDC" || op.input.quote === "USDC")
  );
}

/** The mark of a dollar opening the owner just confirmed. */
export function markDollarOpening(
  positions: readonly Position[],
  now: number,
  kind?: PositionKind,
): DollarOpeningMark {
  return {
    at: now,
    known: new Set(positions.map((p) => p.address)),
    ...(kind ? { kind } : {}),
  };
}

/** What a new position reading does to the open panel. `switchToDollar` only
 * when a mark exists, is still fresh, and a dollar position appears whose
 * address the owner did not have when he confirmed the opening. The mark is
 * returned cleared after that one switch, when it is stale, and never
 * created here; a rebuild or any dollar address that was already known does
 * not switch. */
export function dollarSwitchAfterRead(
  mark: DollarOpeningMark | undefined,
  positions: readonly Position[],
  now: number,
): {
  switchToDollar: boolean;
  mark: DollarOpeningMark | undefined;
  /** On a switch: the type tab the opening asked for (from the mark). */
  kind?: PositionKind;
} {
  if (!mark) return { switchToDollar: false, mark: undefined };
  if (now - mark.at >= DOLLAR_OPENING_WINDOW_MS || now < mark.at)
    return { switchToDollar: false, mark: undefined };
  const appeared = filterWorld(positions, "USDC").some(
    (p) => !mark.known.has(p.address),
  );
  return appeared
    ? {
        switchToDollar: true,
        mark: undefined,
        ...(mark.kind ? { kind: mark.kind } : {}),
      }
    : { switchToDollar: false, mark };
}

export function worldListing(
  positions: readonly Position[],
  world: Quote,
  query: string,
  filter: PositionFilter,
  sort: PositionSort,
  previous: readonly string[] = [],
  /** The open type tab: its positions only ("manual", "outside", "all":
   * both worlds'). */
  type?: { kind: PanelKind; kindOf: KindOf<ListedKind> },
) {
  const own = type
    ? panelPositions(
        positions,
        bothWorldsKind(type.kind) ? undefined : world,
        type.kind,
        type.kindOf,
      )
    : positionsOfWorld(positions, world);
  return { own, ...positionList(own, query, filter, sort, previous) };
}

/** Title of an empty panel (pt-BR). `both`: the board shows two panels, so
 * the title names the world. `kind`: the open type tab, named too. */
export function emptyWorldTitle(
  world: Quote,
  both: boolean,
  state: { monitored: boolean; loaded: boolean },
  kind?: PanelKind,
): string {
  if (kind === "outside") return "Sem posições abertas";
  if (!state.monitored) return "Sem carteira conectada";
  if (!state.loaded) return "Consultando posições…";
  if (kind === "all") return "Sem posições abertas";
  if (kind === "manual") return "Sem posições manuais abertas";
  if (kind)
    return `Sem posições ${KIND_LABEL[kind]} abertas ${world === "USDC" ? "em dólar" : "em SOL"}`;
  if (!both) return "Sem posições abertas";
  return world === "USDC"
    ? "Sem posições abertas em dólar"
    : "Sem posições abertas em SOL";
}
