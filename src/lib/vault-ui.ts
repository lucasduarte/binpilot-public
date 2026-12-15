import type { ServerVaultStatus } from "./types";

/** "Always open": attach this browser to the engine's open vault without a
 * click. The server still requires loopback, same origin, the browser-key
 * binding and a trusted device; this only decides when to ask. */
export function shouldAttachLocalSession(
  status: ServerVaultStatus,
  signingMode: "vault" | "external",
) {
  return (
    !!status.localSessionAvailable &&
    !!status.engine?.unlocked &&
    signingMode !== "external"
  );
}

/** Toast after a password unlock/import in the panel. */
export function unlockNotice(setup: ServerVaultStatus["autoUnlockSetup"]) {
  if (setup === "unavailable")
    return "Cofre aberto. Abertura automática indisponível: após reiniciar o engine, abra com a senha.";
  if (setup === "failed")
    return "Cofre aberto. Não foi possível ativar a abertura automática (veja Serviços).";
  if (setup === "off-after-emergency")
    return "Cofre aberto. A abertura automática continua desligada depois do bloqueio de emergência. Para ligar de novo: Serviços → Cofre → Abrir sozinho ao iniciar o engine.";
  if (setup === "off-after-import")
    return "Cofre aberto com a nova chave. A abertura automática foi desligada. Para ligar de novo: Serviços → Cofre → Abrir sozinho ao iniciar o engine.";
  if (setup === "broken")
    return "Cofre aberto. A abertura automática está ligada mas não vai funcionar: veja o motivo em Serviços → Cofre e ligue de novo.";
  if (setup === "declined")
    return "Cofre aberto. Abertura automática desligada em Serviços.";
  return "Cofre aberto. Ele abre sozinho ao iniciar o engine.";
}

/** The vault notice of the panel. Two separate facts: the engine's own
 * vault (open by password or automatically at start, whatever this browser
 * does) and whether this browser has a session. A browser without one never
 * says "Cofre fechado" while the engine holds the vault open. */
export function vaultNotice(view: {
  /** The engine's vault; absent: unknown (read as closed). */
  engine?: { unlocked: boolean; source?: "auto" | "password" | null };
  /** This browser has a session. */
  session: boolean;
  /** The engine holds the vault of this session's wallet. */
  sessionUnlocked?: boolean;
}): { text: string; action: string; tone: "info" | "warn" } | null {
  if (view.session && view.sessionUnlocked) return null;
  if (!view.engine?.unlocked)
    return { text: "Cofre fechado.", action: "Abrir cofre", tone: "warn" };
  if (view.session)
    return {
      text: "Cofre do servidor aberto para outra carteira · as automações desta não executam.",
      action: "Abrir cofre",
      tone: "warn",
    };
  return {
    text: `Cofre aberto ${view.engine.source === "auto" ? "automaticamente " : ""}no servidor. Este navegador ainda não entrou.`,
    action: "Entrar neste navegador",
    tone: "info",
  };
}
