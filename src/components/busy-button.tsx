"use client";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { uiText } from "@/lib/i18n";

/** A button that says what its own tap is doing ("Pausando…", "Lendo a
 * pool…") until `onPress` settles, and takes no second tap meanwhile. What
 * went wrong is the caller's to say. */
export function BusyButton({
  onPress,
  busyText,
  disabled,
  children,
  ...rest
}: Omit<ComponentProps<"button">, "onClick" | "type"> & {
  onPress: () => unknown;
  busyText: string;
}) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (
    <button
      {...rest}
      type="button"
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      onClick={() => {
        setBusy(true);
        void Promise.resolve()
          .then(onPress)
          .catch(() => undefined)
          .finally(() => {
            if (mounted.current) setBusy(false);
          });
      }}
    >
      {busy ? uiText(busyText) : children}
    </button>
  );
}
