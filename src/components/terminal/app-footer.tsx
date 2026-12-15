"use client";
import { uiText } from "@/lib/i18n";
import { BrandMark } from "../terminal-presentation";

/** The footer of every page. */
export function AppFooter() {
  return (
    <footer className="app-footer">
      <span>
        <BrandMark size={14} /> {uiText("BinPilot · Meteora DLMM")}
      </span>
    </footer>
  );
}
