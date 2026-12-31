import type { Metadata, Viewport } from "next";
// Self-hosted variable fonts: builds and runs fully offline.
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/jetbrains-mono";
// Design system, in cascade order: tokens + base + primitives, then shell and
// screen styles, then component-scoped sheets.
import "./globals.css";
import "./styles/shell.css";
import "./styles/data-age.css";
import "./styles/dashboard.css";
import "./styles/position.css";
import "./styles/world-panels.css";
import "./styles/outside.css";
import "./styles/auto-grid-dual.css";
import "./styles/split-ladder.css";
import "./styles/scanner.css";
import "./styles/screens.css";
import "./styles/simulator.css";
import "./styles/dialogs.css";
import "./styles/docks.css";
import "./styles/a11y.css";
import "../components/audit-terminal.css";
import "../components/position-exit-control.css";
import "../components/automation-safety.css";
import "../components/engine-status.css";
import "../components/smart-wallets.css";
import { DEFAULT_LANGUAGE } from "@/lib/i18n/default";
import { LAYOUT_WIDTH_BOOT } from "@/lib/layout-width";

export const metadata: Metadata = {
  title: "BinPilot Community · Meteora Terminal",
  description:
    "Personal terminal for Meteora DLMM pools and positions on Solana.",
  // No `icons` here: Next drops the file icons (icon.svg, apple-icon.png in
  // this folder) as soon as metadata sets any, and the tab loses its icon.
};
export const viewport: Viewport = {
  themeColor: "#0B0E13",
  colorScheme: "dark",
};
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    // The boot script may set data-width before React hydrates.
    <html lang={DEFAULT_LANGUAGE} suppressHydrationWarning>
      <body>
        <script dangerouslySetInnerHTML={{ __html: LAYOUT_WIDTH_BOOT }} />
        {children}
      </body>
    </html>
  );
}
