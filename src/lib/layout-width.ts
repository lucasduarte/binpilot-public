/** The panel's width: the whole browser (default) or a centered column. */
export type LayoutWidth = "full" | "narrow";

export const LAYOUT_WIDTH_KEY = "binpilot-community.layout-width";

/** Inlined in the root layout and run before the first paint, so a narrow
 * panel never opens wide and then jumps. A plain module (not "use client"):
 * the server layout needs the string itself, not a client reference. */
export const LAYOUT_WIDTH_BOOT = `try{if(localStorage.getItem(${JSON.stringify(LAYOUT_WIDTH_KEY)})==="narrow")document.documentElement.dataset.width="narrow"}catch(e){}`;

/** Puts the choice on <html>, where the CSS width token reads it. */
export function applyLayoutWidth(root: HTMLElement, value: LayoutWidth) {
  if (value === "narrow") root.dataset.width = "narrow";
  else delete root.dataset.width;
}
