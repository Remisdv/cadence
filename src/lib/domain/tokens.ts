/**
 * Tokens et économie : compteurs d'une conversation, usage de l'abonnement (fenêtres de 5 h et
 * de la semaine), options d'économie de tokens des réglages.
 */
import type { ChatItem, TurnTokens } from "./chat";
import type { ChatWork, TokenSaving, UsageWindow } from "@/lib/types";

/** « 840 », « 12,4 k », « 1,2 M ». */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k.toLocaleString("fr-FR", { maximumFractionDigits: k < 100 ? 1 : 0 })} k`;
  }
  return `${(n / 1_000_000).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} M`;
}

/** Tokens d'un tour, en une ligne courte (« 12,4 k tokens »). */
export function turnTokensLabel(tokens: TurnTokens | null | undefined): string | null {
  if (!tokens) return null;
  const total = tokens.input + tokens.output;
  return total > 0 ? `${formatTokens(total)} tokens` : null;
}

/** Totaux d'une conversation et contexte du dernier tour qui l'a donné. */
export interface ConversationTokens {
  input: number;
  output: number;
  cached: number;
  turns: number;
  context: number | null;
  window: number | null;
}

export function conversationTokens(items: ChatItem[]): ConversationTokens {
  const total: ConversationTokens = {
    input: 0,
    output: 0,
    cached: 0,
    turns: 0,
    context: null,
    window: null,
  };
  for (const item of items) {
    if (item.kind !== "turn" || !item.tokens) continue;
    total.input += item.tokens.input;
    total.output += item.tokens.output;
    total.cached += item.tokens.cached;
    total.turns += 1;
    if (item.tokens.context !== null) total.context = item.tokens.context;
    if (item.tokens.window !== null) total.window = item.tokens.window;
  }
  return total;
}

/** Contexte au-delà duquel le chat propose une nouvelle conversation. */
export const HEAVY_CONTEXT = 120_000;

/**
 * Le contexte est lourd : chaque message relit tout l'historique. Au-delà de 120 k tokens, ou
 * de 60 % de la fenêtre du modèle quand elle est connue.
 */
export function isHeavyContext(context: number | null, window: number | null): boolean {
  if (context === null) return false;
  if (context >= HEAVY_CONTEXT) return true;
  return window !== null && window > 0 && context / window >= 0.6;
}

/* ---------- Usage de l'abonnement ---------- */

export const usageWindowLabels: Record<UsageWindow["kind"], string> = {
  session: "5 h",
  weekly: "sem.",
  "weekly-scoped": "sem.",
};

/** « 5 h », « sem. », « sem. Opus ». */
export function usageWindowLabel(window: UsageWindow): string {
  const base = usageWindowLabels[window.kind];
  return window.scope ? `${base} ${window.scope}` : base;
}

/** Ton d'une fenêtre : vert, ambre dès 70 %, rouge dès 90 %. */
export function usageTone(percent: number): "green" | "amber" | "red" {
  if (percent >= 90) return "red";
  if (percent >= 70) return "amber";
  return "green";
}

/** « dans 2 h 10 », « lundi 9:00 » : remise à zéro d'une fenêtre. */
export function formatReset(iso: string | null, now = new Date()): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const minutes = Math.round((at.getTime() - now.getTime()) / 60_000);
  if (minutes <= 0) return "maintenant";
  if (minutes < 60) return `dans ${minutes} min`;
  if (minutes < 24 * 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m > 0 ? `dans ${h} h ${String(m).padStart(2, "0")}` : `dans ${h} h`;
  }
  const day = at.toLocaleDateString("fr-FR", { weekday: "long" });
  const time = at.toLocaleTimeString("fr-FR", { hour: "numeric", minute: "2-digit" });
  return `${day} ${time}`;
}

/* ---------- Options d'économie ---------- */

export type SavingKey = keyof TokenSaving;

export interface SavingOption {
  key: SavingKey;
  title: string;
  description: string;
  /** Réservée aux conversations hors code. */
  noCodeOnly?: boolean;
  experimental?: boolean;
  /** IA concernées, quand ce ne sont pas toutes. */
  ais?: string;
}

/** Options valables pour toutes les conversations (le code n'est jamais touché). */
export const savingOptions: SavingOption[] = [
  {
    key: "concise",
    title: "Réponses concises",
    description:
      "La prose va droit au but : ni préambule, ni reformulation, ni récapitulatif. Le code, les diffs et les fichiers restent complets.",
  },
  {
    key: "caveman",
    title: "Style télégraphique (caveman)",
    description:
      "Encore plus court que « concises » : phrases sans formules, listes, mots-clés. Pour les études et les résumés ; garde chiffres, négations et noms exacts. Prend le pas sur « Réponses concises ».",
  },
  {
    key: "compactResults",
    title: "Résultats d'outils compacts",
    description:
      "La passerelle compacte les réponses des plugins (JSON sans espaces ni champs vides) et tronque les très longues, avec la consigne de filtrer.",
  },
  {
    key: "suggestNewChat",
    title: "Proposer une nouvelle conversation",
    description:
      "Quand le contexte dépasse 120 k tokens (ou 60 % de la fenêtre du modèle), le chat propose d'en ouvrir une nouvelle : relire tout l'historique à chaque message coûte le plus cher.",
  },
];

/** Options réservées aux conversations hors code. */
export const noCodeSavingOptions: SavingOption[] = [
  {
    key: "cheaperModel",
    title: "Modèle moins cher",
    description:
      "Quand le sélecteur de modèle est sur « Par défaut » : Sonnet pour Claude Code, un modèle « mini » pour Codex. Un modèle choisi dans le composeur reste prioritaire.",
    noCodeOnly: true,
    ais: "Claude Code, Codex",
  },
  {
    key: "lowEffort",
    title: "Réflexion réduite",
    description: "Effort de réflexion bas : moins de tokens de réflexion par réponse.",
    noCodeOnly: true,
    ais: "Claude Code, Codex",
  },
  {
    key: "lightSubagents",
    title: "Sous-agents légers",
    description: "Les sous-agents lancés par Claude Code passent sur Haiku.",
    noCodeOnly: true,
    ais: "Claude Code",
  },
  {
    key: "earlyCompact",
    title: "Compactage plus tôt",
    description:
      "L'historique est résumé vers 60 % du contexte au lieu d'attendre qu'il soit presque plein.",
    noCodeOnly: true,
    ais: "Claude Code, Codex",
  },
];

/** « Petit token » : code mode de la passerelle, expérimental. */
export const codeModeOption: SavingOption = {
  key: "codeMode",
  title: "Petit token (code mode)",
  description:
    "Au lieu d'appeler les outils des plugins un par un, l'IA écrit un script qui les enchaîne dans un bac à sable de Cadence et ne garde que le résultat utile. Les outils en lecture seule seulement : ceux qui écrivent restent des appels directs, avec leur approbation. Toutes les IA.",
  experimental: true,
};

export const chatWorkLabels: Record<ChatWork, { label: string; description: string }> = {
  auto: {
    label: "Automatique",
    description: "Code dès qu'un dépôt est ouvert à la conversation, ou pour une action de plugin.",
  },
  code: { label: "Code", description: "Aucune option réservée au hors code." },
  "no-code": {
    label: "Hors code",
    description: "Études, résumés, discussions : toutes les options d'économie s'appliquent.",
  },
};

/** La conversation fait du code, d'après son choix et ses dépôts. */
export function isCodeConversation(
  work: ChatWork,
  repos: string[],
  origin: string,
  worktrees: string[] = [],
): boolean {
  if (work === "code") return true;
  if (work === "no-code") return false;
  return repos.length > 0 || worktrees.length > 0 || origin.startsWith("action:");
}

/** Nombre d'options actives pour une conversation (pastille « Éco »). */
export function activeSavings(settings: TokenSaving, economy: boolean, code: boolean): number {
  if (!economy) return 0;
  const all = [...savingOptions, ...noCodeSavingOptions, codeModeOption];
  return all.filter((o) => settings[o.key] && !(o.noCodeOnly && code)).length;
}
