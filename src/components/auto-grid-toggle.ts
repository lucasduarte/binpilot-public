import {
  AUTO_GRID_SHAPES,
  autoGridStrategy,
  gridName,
  withAutoGridShape,
  type AutoGridSettings,
  type AutoGridShape,
} from "@/lib/auto-grid-policy";
import { headroomPercent, type OpeningRangeMode } from "@/lib/headroom";
import type { Strategy } from "@/lib/types";

export type RangeMode = OpeningRangeMode;

/** The opening wizard's fields that turning the Auto Grid on sets. */
export type GridOpeningFields<Draft> = {
  rangeMode: RangeMode;
  lower: number;
  strategy: Strategy;
  followRange: boolean;
  exitDraft: Draft;
  parallelOpening: boolean;
  amountX: string;
  /** The width above the price ("ask") and the SOL field of a SOL-TOKEN
   * pool, where the grid's SOL is token X above the price (grid-mirror.ts).
   * Absent where the wizard does not keep them. */
  upper?: number;
  amountY?: string;
};

export type GridToggle<Draft> = {
  /** The opening's Auto Grid (null: a plain opening). */
  grid: AutoGridSettings | null;
  /** The fields as they were right before the Auto Grid was turned on. */
  saved: GridOpeningFields<Draft> | null;
  fields: GridOpeningFields<Draft>;
  /** Turned on by a `?autogrid=` / `?accumulate=` link: the wizard opened
   * on the amount step, so the range it replaced was never on screen. */
  linked?: true;
  /** The range kind the grid sets: "ask" in a SOL-TOKEN pool (its SOL is
   * token X, above the price), else "bid" (absent). */
  gridMode?: "ask";
};

/** The range kind the wizard shows while this grid is on: only SOL below the
 * price ("ask" in a SOL-TOKEN pool), or, with room above the price
 * (headroom.ts), only SOL with bins on both sides. */
export const gridRangeMode = (
  state: Pick<GridToggle<unknown>, "grid" | "gridMode">,
): RangeMode =>
  headroomPercent(state.grid) ? "room" : (state.gridMode ?? "bid");

/** The width below the pool's price that spans the same bins as a rise of
 * `percent` of the token of a SOL-TOKEN pool: 1 − 1 / (1 + p). */
export const fallPercentOf = (percent: number) =>
  Math.round((percent / (100 + percent)) * 10000) / 100;

/** The width above the price ("ask", %) that spans the same bins as a range
 * `widthPercent` below it: 1 + u = 1 / (1 − w). */
export const askPercentOf = (widthPercent: number) =>
  Math.round((widthPercent / (100 - widthPercent)) * 10000) / 100;

export function toggleAutoGrid<Draft>(
  state: GridToggle<Draft>,
  value: AutoGridSettings | null,
  emptyExitDraft: Draft,
  options: { linked?: boolean; solFirst?: boolean } = {},
): GridToggle<Draft> {
  if (!value)
    return {
      grid: null,
      saved: null,
      fields: state.grid && state.saved ? state.saved : state.fields,
    };
  const linked = state.grid ? state.linked : options.linked;
  // A SOL-TOKEN pool: SOL is token X, so the grid is SOL only ABOVE the
  // price there (grid-mirror.ts), the same bins as its width below.
  const solFirst = state.grid ? state.gridMode === "ask" : options.solFirst;
  const above = headroomPercent(value);
  return {
    grid: value,
    saved: state.grid && state.saved ? state.saved : state.fields,
    fields: {
      ...state.fields,
      strategy: autoGridStrategy(value),
      followRange: true,
      exitDraft: emptyExitDraft,
      parallelOpening: false,
      ...(solFirst
        ? {
            rangeMode: above ? ("room" as const) : ("ask" as const),
            upper: askPercentOf(value.widthPercent),
            ...(above ? { lower: fallPercentOf(above) } : {}),
            amountY: "",
          }
        : {
            rangeMode: above ? ("room" as const) : ("bid" as const),
            lower: value.widthPercent,
            ...(above ? { upper: above } : {}),
            amountX: "",
          }),
    },
    ...(linked ? { linked: true as const } : {}),
    ...(solFirst ? { gridMode: "ask" as const } : {}),
  };
}

/** The step the wizard shows once the Auto Grid of `state` is turned off at
 * `step`. One turned on by a link was turned on past the range step: the
 * range it gives back has never been on screen, so the wizard goes back to
 * that step (2) before anything can be sent. */
export function stepAfterGridOff(
  state: Pick<GridToggle<unknown>, "grid" | "linked">,
  step: number,
) {
  return state.grid && state.linked && step > 2 ? 2 : step;
}

/** What the owner changed on the steps before the amount: the distribution
 * (step 1), the kind of range or its width below the price (step 2). */
export type OpeningEdit = Partial<
  Pick<GridOpeningFields<unknown>, "strategy" | "rangeMode" | "lower" | "upper">
>;

/** The distribution as a grid's shape, or null (Spot, Curve, nothing). */
const gridShapeOf = (strategy: Strategy | undefined): AutoGridShape | null =>
  AUTO_GRID_SHAPES.find((shape) => shape === strategy) ?? null;

export type GridOffCause = "strategy" | "range" | "pool" | "link";
/** The wizard's notice when the Auto Grid (`name`) was turned
 * off for the owner. */
export function gridOffNotice(cause: GridOffCause, name = "Auto Grid") {
  if (cause === "link")
    return `${name} desligado: confira a faixa e a distribuição antes de enviar (o link abriu direto no valor).`;
  const what =
    cause === "strategy"
      ? "mudou a distribuição"
      : cause === "pool"
        ? "trocou a pool"
        : "mudou a faixa";
  return `${name} desligado: você ${what}. O resto voltou ao que era antes dele.`;
}

export function editOpening<Draft>(
  state: GridToggle<Draft>,
  edit: OpeningEdit,
  emptyExitDraft: Draft,
): { state: GridToggle<Draft>; notice?: string } {
  const changes = (Object.keys(edit) as (keyof OpeningEdit)[]).filter(
    (key) => edit[key] !== undefined && edit[key] !== state.fields[key],
  );
  const patch = Object.fromEntries(
    changes.map((key) => [key, edit[key]]),
  ) as OpeningEdit;
  // The width above the price is the grid's own only in a SOL-TOKEN pool
  // (gridMode "ask") or with room above the price; elsewhere it does not
  // touch the grid.
  const gridChanges = changes.filter(
    (key) =>
      key !== "upper" ||
      state.gridMode === "ask" ||
      !!headroomPercent(state.grid),
  );
  if (!state.grid || !gridChanges.length)
    return { state: { ...state, fields: { ...state.fields, ...patch } } };
  const shape = gridChanges.length === 1 ? gridShapeOf(patch.strategy) : null;
  if (shape)
    return {
      state: {
        ...state,
        grid: withAutoGridShape(state.grid, shape),
        fields: { ...state.fields, ...patch, strategy: shape },
      },
    };
  const off = toggleAutoGrid(state, null, emptyExitDraft);
  const rangeMode =
    patch.rangeMode ??
    (patch.lower !== undefined ||
    (patch.upper !== undefined && state.fields.rangeMode === "room")
      ? state.fields.rangeMode
      : off.fields.rangeMode);
  // The one token of a `room` range: SOL, token X in a SOL-TOKEN pool.
  const roomX = rangeMode === "room" && state.gridMode === "ask";
  return {
    state: {
      ...off,
      fields: {
        ...off.fields,
        ...patch,
        rangeMode,
        // The other token's field is disabled below the price: an amount of
        // it given back from a two-sided range would block the opening.
        amountX:
          (rangeMode === "bid" || (rangeMode === "room" && !roomX)) &&
          off.fields.rangeMode !== rangeMode
            ? "0"
            : off.fields.amountX,
        ...(roomX && off.fields.rangeMode !== "room" ? { amountY: "0" } : {}),
      },
    },
    notice: gridOffNotice(
      changes.includes("strategy") ? "strategy" : "range",
      gridName(state.grid && { settings: state.grid }),
    ),
  };
}
