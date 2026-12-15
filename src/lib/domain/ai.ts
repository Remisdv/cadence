/** IA de code pilotées par Cadence 2 : libellés affichés (plan § 4). */
import type { AiErrorKind, AiId, ToolInfo } from "@/lib/types";

export const aiLabels: Record<AiId, { name: string }> = {
  "claude-code": { name: "Claude Code" },
  codex: { name: "Codex CLI" },
  opencode: { name: "OpenCode" },
  antigravity: { name: "Antigravity CLI" },
  copilot: { name: "Copilot CLI" },
  grok: { name: "Grok Build" },
};

export const aiOrder: AiId[] = [
  "claude-code",
  "codex",
  "opencode",
  "antigravity",
  "copilot",
  "grok",
];

/**
 * État de l'IA par défaut montré dans le rail, lu dans le même rapport d'outils que l'onboarding
 * et les réglages (`tools_list`) : « connectée » dès que la CLI est détectée et connectée, même
 * si la session de test n'a pas été lancée (recette du 21/10, P02).
 */
export function aiRailState(
  ai: AiId | null,
  tool: Pick<ToolInfo, "status"> | undefined,
): { label: string; tone: "green" | "amber" | "neutral" } {
  if (!ai) return { label: "à choisir", tone: "neutral" };
  if (!tool) return { label: "détection…", tone: "neutral" };
  switch (tool.status) {
    case "ready":
      return { label: "connectée", tone: "green" };
    case "not-connected":
      return { label: "à connecter", tone: "amber" };
    case "missing":
      return { label: "non installée", tone: "amber" };
    case "outdated":
      return { label: "à mettre à jour", tone: "amber" };
    case "error":
      return { label: "détection en échec", tone: "amber" };
  }
}

const AUTH_WORDS = [
  "authenticat",
  "oauth",
  "not logged in",
  "/login",
  " login",
  "log in",
  "session expired",
  "token expired",
  "unauthorized",
  "invalid api key",
  "n'est pas connecté",
];

/** Erreur due à une connexion de la CLI expirée ou absente (type, sinon mots du message). */
export function isAuthError(kind: AiErrorKind | null | undefined, message?: string | null) {
  if (kind === "auth") return true;
  const text = (message ?? "").toLowerCase();
  return AUTH_WORDS.some((w) => text.includes(w));
}
