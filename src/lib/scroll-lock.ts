// One page scroll lock for every dialog. Each dialog used to save
// body.style.overflow, set "hidden" and put the saved value back on close;
// two dialogs closing out of order (the wallet window is the app's Modal and
// the terminal locked it again) left the page stuck on "hidden" until a
// reload. A count makes the order irrelevant: the page scrolls again when
// the last lock goes.
let locks = 0;
let saved = "";

/** Locks the page's scroll; the returned function unlocks (once). */
export function lockPageScroll(): () => void {
  const body = document.body;
  if (locks++ === 0) {
    saved = body.style.overflow;
    body.style.overflow = "hidden";
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--locks === 0) body.style.overflow = saved;
  };
}
