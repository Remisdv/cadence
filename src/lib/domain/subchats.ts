/**
 * Sous-chats d'une conversation orchestratrice (maquette « Chat orchestrateur », variante A ·
 * Tableau) : état affiché, puces d'IA, consigne et comptes rendus. Le back les lance
 * (`chat_delegate`, `cadence__subchat_start`) et renvoie leurs comptes rendus à l'orchestrateur
 * par un message qui commence par `REPORT_PREFIX` (`src-tauri/src/chat/subchats.rs`).
 */
import type { ChatItem } from "@/lib/domain/chat";
import type { AiId, ChatSessionRow, ChatState, SubCode } from "@/lib/types";

/** Sous-chats d'une conversation qui travaillent en même temps, au plus (comme le back). */
export const MAX_RUNNING_SUBCHATS = 4;

export type SubchatTone = "blue" | "amber" | "green" | "red" | "neutral";

/** État d'un sous-chat dans le tableau, la colonne et les cartes « Délégué ». */
export function subchatStatus(state: ChatState): { label: string; tone: SubchatTone } {
  switch (state) {
    case "running":
      return { label: "En cours", tone: "blue" };
    case "waiting-approval":
      return { label: "Attend ton accord", tone: "amber" };
    case "waiting-reply":
      return { label: "Attend ta réponse", tone: "amber" };
    case "failed":
      return { label: "En échec", tone: "red" };
    case "interrupted":
      return { label: "Arrêté", tone: "neutral" };
    case "idle":
      return { label: "Terminé", tone: "green" };
  }
}

/** Classes des tons : texte, pastille, barre. */
export const subchatToneText: Record<SubchatTone, string> = {
  blue: "text-blue",
  amber: "text-amber",
  green: "text-green",
  red: "text-red",
  neutral: "text-tx3",
};

export const subchatToneDot: Record<SubchatTone, string> = {
  blue: "bg-blue",
  amber: "bg-amber",
  green: "bg-green",
  red: "bg-red",
  neutral: "bg-tx3",
};

/** Puce courte d'une IA (CC, CX…) et ses couleurs (texte sur fond `-d`). */
export const aiBadges: Record<AiId, { short: string; className: string }> = {
  "claude-code": { short: "CC", className: "bg-clay-d text-clay" },
  codex: { short: "CX", className: "bg-green-d text-green" },
  opencode: { short: "OC", className: "bg-purple-d text-purple" },
  antigravity: { short: "AG", className: "bg-blue-d text-blue" },
  copilot: { short: "CP", className: "bg-blue-d text-blue" },
  grok: { short: "GK", className: "bg-purple-d text-purple" },
};

/** Où travaille un sous-chat. */
export const subCodeLabels: Record<SubCode, { title: string; detail: string; short: string }> = {
  own: {
    title: "Worktree propre",
    detail: "Ses propres worktrees des dépôts de l'orchestrateur : il y crée sa branche.",
    short: "worktree propre",
  },
  parent: {
    title: "Worktree de l'orchestrateur",
    detail: "Le même dossier que l'orchestrateur, partagé : pour une petite tâche liée.",
    short: "worktree du parent",
  },
  none: {
    title: "Sans code",
    detail: "Recherche, revue ou rédaction : aucun dépôt ouvert.",
    short: "sans code",
  },
};

/** Sous-chats d'une conversation, du plus ancien au plus récent. */
export function childrenOf<T extends Pick<ChatSessionRow, "parent" | "createdAt">>(
  rows: T[],
  parent: string | null | undefined,
): T[] {
  if (!parent) return [];
  return rows
    .filter((row) => row.parent === parent)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Le sous-chat a fini son tour (le compte rendu est parti ou partira). */
export function isSettled(state: ChatState): boolean {
  return state !== "running" && state !== "waiting-approval";
}

/** « 1 en cours · 1 attend · 2 terminés » (en-tête du tableau). */
export function subchatSummary(children: Pick<ChatSessionRow, "state">[]): string {
  const count = (states: ChatState[]) => children.filter((c) => states.includes(c.state)).length;
  const running = count(["running"]);
  const waiting = count(["waiting-approval", "waiting-reply"]);
  const done = count(["idle"]);
  const failed = count(["failed", "interrupted"]);
  return [
    running > 0 ? `${running} en cours` : null,
    waiting > 0 ? `${waiting} attend${waiting > 1 ? "ent" : ""}` : null,
    done > 0 ? `${done} terminé${done > 1 ? "s" : ""}` : null,
    failed > 0 ? `${failed} arrêté${failed > 1 ? "s" : ""}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Le message est la consigne d'un sous-chat (premier message, écrit par le back). */
export function isBrief(text: string): boolean {
  return text.startsWith("Tu es un sous-agent lancé par la conversation");
}

/** Tâche d'un sous-chat lue dans sa consigne (premier message, écrit par le back). */
export function briefTask(text: string): string {
  const match = /Ta tâche :\n([\s\S]*?)\n\n/.exec(text);
  return (match?.[1] ?? text).trim();
}

/** Début du message qui rapporte un compte rendu à l'orchestrateur. */
export const REPORT_PREFIX = "[Compte rendu du sous-chat";

export interface SubchatReport {
  title: string;
  id: string;
  /** « terminé », « en échec »… */
  state: string;
  body: string;
}

/**
 * Comptes rendus d'un message de l'orchestrateur (plusieurs quand des sous-chats ont fini
 * pendant son tour) ; `null` pour un message ordinaire.
 */
export function parseReports(text: string): SubchatReport[] | null {
  if (!text.startsWith(REPORT_PREFIX)) return null;
  const head = /^\[Compte rendu du sous-chat « (.*) » \(([^)]+)\) : ([^\]]+)\]$/gm;
  const heads = [...text.matchAll(head)];
  if (heads.length === 0) return null;
  return heads.map((m, i) => {
    const start = m.index + m[0].length;
    const end = heads[i + 1]?.index ?? text.length;
    return { title: m[1]!, id: m[2]!, state: m[3]!, body: text.slice(start, end).trim() };
  });
}

/** L'élément du fil est un appel à `cadence__subchat_start` (carte « Délégué »). */
export function isDelegation(item: ChatItem): item is Extract<ChatItem, { kind: "tool" }> {
  return (
    item.kind === "tool" &&
    item.source.kind === "cadence" &&
    item.source.plugin === "cadence" &&
    item.source.tool === "subchat_start"
  );
}

/**
 * Sous-chat lancé par chaque carte « Délégué » du fil, parmi ceux lancés par l'IA : celui du
 * même titre, sinon le suivant dans l'ordre de création (les appels réussis, dans l'ordre).
 */
export function delegatedChildren<T extends Pick<ChatSessionRow, "id" | "title" | "delegation">>(
  items: ChatItem[],
  children: T[],
): Map<string, T> {
  const free = children.filter((c) => c.delegation?.byAi);
  const calls = items.filter(isDelegation).filter((i) => i.status === "ok");
  const out = new Map<string, T>();
  for (const call of calls) {
    const input = (call.input ?? {}) as { title?: unknown; task?: unknown };
    const wanted = typeof input.title === "string" ? input.title.trim() : null;
    const at = Math.max(wanted ? free.findIndex((c) => c.title === wanted) : -1, 0);
    const child = free[at];
    if (!child) break;
    free.splice(at, 1);
    out.set(call.key, child);
  }
  return out;
}

/** Dernière activité lisible d'un sous-chat (ligne mono de sa carte). */
export function lastActivity(items: ChatItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "approval" && !item.decision && !item.cancelled)
      return `Veut : ${item.title}`;
    if (item.kind === "command") return item.command;
    if (item.kind === "tool") return item.summary ?? item.name.replace(/^mcp__/, "");
    if (item.kind === "file") return `${item.change === "added" ? "Crée" : "Modifie"} ${item.path}`;
    if (item.kind === "assistant" && item.text.trim())
      return item.text.trim().split("\n")[0]!.slice(0, 120);
  }
  return null;
}

/** Demandes d'accord encore ouvertes d'un sous-chat. */
export function openApprovals(items: ChatItem[]): Extract<ChatItem, { kind: "approval" }>[] {
  return items.filter(
    (i): i is Extract<ChatItem, { kind: "approval" }> =>
      i.kind === "approval" && !i.decision && !i.cancelled,
  );
}
