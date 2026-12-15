export const terminalRoutes = {
  board: "/",
  scanner: "/scanner",
  simulator: "/simulator",
  performance: "/performance",
  wallets: "/wallets",
  smart: "/smart",
  alerts: "/alerts",
  ledger: "/history",
  services: "/services",
  settings: "/settings",
  audit: "/terminal",
} as const;

export type TerminalTab = keyof typeof terminalRoutes;

export type TerminalGroup = {
  label: string;
  pages: readonly { tab: TerminalTab; label: string }[];
};
/** The tab bar: five groups, each one's pages as its sub-tabs (the first page
 * opens with the group). Every page keeps its own URL, so old links still
 * land on it. Alertas is in no group: it is the bell of the header. */
export const terminalGroups: readonly TerminalGroup[] = [
  { label: "Painel", pages: [{ tab: "board", label: "Painel" }] },
  {
    label: "Scanner",
    pages: [
      { tab: "scanner", label: "Scanner" },
      { tab: "simulator", label: "Simulador" },
    ],
  },
  {
    label: "Desempenho",
    pages: [
      { tab: "performance", label: "Resultado" },
      { tab: "ledger", label: "Histórico" },
    ],
  },
  {
    label: "Carteiras",
    pages: [
      { tab: "smart", label: "Smart" },
      { tab: "wallets", label: "Salvas" },
    ],
  },
  {
    label: "Sistema",
    pages: [
      { tab: "services", label: "Serviços" },
      { tab: "settings", label: "Configurações" },
      { tab: "audit", label: "Logs" },
    ],
  },
];

export const terminalGroupOf = (tab: TerminalTab) =>
  terminalGroups.find((group) => group.pages.some((p) => p.tab === tab));

const legacyPaths: Record<string, string> = {
  "/simulador": "/simulator",
  "/desempenho": "/performance",
  "/carteiras": "/wallets",
  "/alertas": "/alerts",
  "/historico": "/history",
  "/servicos": "/services",
  "/configuracoes": "/settings",
};

export function terminalTabForPath(pathname: string): TerminalTab {
  const route = pathname.replace(/\/+$/, "") || "/";
  const path = legacyPaths[route] ?? route;
  return (
    (Object.keys(terminalRoutes) as TerminalTab[]).find(
      (tab) => terminalRoutes[tab] === path,
    ) ?? "board"
  );
}
