import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PnlMeme } from "./pnl-card-art";
import type { PnlShareModel } from "./pnl-share-card";
import type { RangePicture } from "./range-picture";
import {
  RANGE_CARD_HEIGHT,
  RANGE_CARD_WIDTH,
  renderRangeCard,
} from "./render-range-card";
import {
  PNL_CARD_HEIGHT,
  PNL_CARD_WIDTH,
  renderPnlCard,
} from "./render-pnl-card";

/** The PnL share card as a PNG, drawn in the engine (Telegram) by the
 * panel's own drawing code on @napi-rs/canvas. The module is imported on the
 * first card only: when it is missing the card fails and nothing else does
 * (the next card tries again). */
type CanvasModule = typeof import("@napi-rs/canvas");
type CanvasImage = Awaited<ReturnType<CanvasModule["loadImage"]>>;
export type PnlCardRender = (
  model: PnlShareModel,
  unit: "usd" | "sol",
  meme?: Pick<PnlMeme, "path" | "caption">,
) => Promise<{ png: Uint8Array; memeDrawn: boolean }>;

/** The picture of a range (range-picture.ts), on the same canvas and in the
 * same queue as the cards. */
export type RangeCardRender = (picture: RangePicture) => Promise<Uint8Array>;

/** The card asks for Orbitron / IBM Plex Mono, which the panel does not
 * ship: the browser draws it in its self-hosted JetBrains Mono. */
const FONT_FAMILY = "JetBrains Mono Variable";
const FONT_FILES = ["latin", "latin-ext"].map((subset) =>
  join(
    "node_modules",
    "@fontsource-variable",
    "jetbrains-mono",
    "files",
    `jetbrains-mono-${subset}-wght-normal.woff2`,
  ),
);
/** Decoded memes kept in memory (~4 MB each). */
const MEME_CACHE = 3;

type RendererOptions = {
  importCanvas?: () => Promise<CanvasModule>;
  /** Where public/ and node_modules/ are (the engine's working dir). */
  root?: string;
};
export const createPnlCardRenderer = (options?: RendererOptions) =>
  createCardRenderers(options).pnl;
export function createCardRenderers(options: RendererOptions = {}): {
  pnl: PnlCardRender;
  range: RangeCardRender;
} {
  const root = options.root ?? /* turbopackIgnore: true */ process.cwd();
  const importCanvas =
    options.importCanvas ?? (() => import("@napi-rs/canvas"));
  let loading: Promise<CanvasModule> | undefined;
  const memes = new Map<string, Promise<CanvasImage>>();
  let queue: Promise<unknown> = Promise.resolve();
  function canvasModule() {
    if (!loading) {
      const current = importCanvas().then((canvas) => {
        for (const file of FONT_FILES) {
          const path = join(/* turbopackIgnore: true */ root, file);
          if (existsSync(/* turbopackIgnore: true */ path))
            canvas.GlobalFonts.registerFromPath(path, FONT_FAMILY);
        }
        return canvas;
      });
      loading = current;
      current.catch(() => {
        if (loading === current) loading = undefined;
      });
    }
    return loading;
  }
  function loadMeme(canvas: CanvasModule, path: string) {
    const cached = memes.get(path);
    if (cached) {
      memes.delete(path);
      memes.set(path, cached);
      return cached;
    }
    const pending = canvas.loadImage(join(root, "public", path));
    memes.set(path, pending);
    while (memes.size > MEME_CACHE) memes.delete(memes.keys().next().value!);
    pending.catch(() => {
      if (memes.get(path) === pending) memes.delete(path);
    });
    return pending;
  }
  // One card at a time: a burst of taps never holds several 1920×1080
  // bitmaps at once.
  const serial = <T>(work: () => Promise<T>) => {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  };
  const range: RangeCardRender = (picture) =>
    serial(async () => {
      const canvas = await canvasModule();
      const target = canvas.createCanvas(RANGE_CARD_WIDTH, RANGE_CARD_HEIGHT);
      renderRangeCard(target, picture);
      return target.encode("png");
    });
  const pnl: PnlCardRender = (model, unit, meme) =>
    serial(async () => {
      const canvas = await canvasModule();
      // A meme that fails to load never blocks the card (like the panel).
      const image = meme
        ? await loadMeme(canvas, meme.path).catch(() => undefined)
        : undefined;
      const target = canvas.createCanvas(PNL_CARD_WIDTH, PNL_CARD_HEIGHT);
      renderPnlCard(
        target,
        model,
        unit,
        false,
        image && meme ? { image, caption: meme.caption } : undefined,
      );
      return { png: await target.encode("png"), memeDrawn: !!image };
    });
  return { pnl, range };
}
