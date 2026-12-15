/**
 * Fil d'une conversation : les `AiEvent` enregistrés (et les deltas en cours) deviennent des
 * éléments affichables — bulles, cartes d'outil, lignes de console, approbations, fins de tour.
 */
import { isDelegation } from "@/lib/domain/subchats";
import type {
  AiErrorKind,
  AiEvent,
  ApprovalDecision,
  ApprovalKind,
  ChatEventRow,
  ChatGroup,
  ChatSessionRow,
  ChatState,
  AiQuestion,
  QuestionAnswer,
  FileChange,
  PlanItem,
  ToolSource,
} from "@/lib/types";

export type ChatItem =
  | { kind: "user"; key: string; text: string }
  | { kind: "assistant"; key: string; text: string; streaming: boolean }
  | { kind: "reasoning"; key: string; text: string }
  | {
      kind: "tool";
      key: string;
      name: string;
      source: ToolSource;
      input: unknown;
      status: "running" | "ok" | "error";
      summary: string | null;
    }
  | {
      kind: "command";
      key: string;
      command: string;
      output: string | null;
      exitCode: number | null;
      running: boolean;
    }
  | { kind: "file"; key: string; path: string; change: FileChange }
  | { kind: "plan"; key: string; items: PlanItem[] }
  | {
      kind: "approval";
      key: string;
      approval: ApprovalKind;
      title: string;
      detail: unknown;
      /** Outil de la CLI (`Bash`, `mcp__cadence__<plugin>__<outil>`…), quand elle le donne. */
      tool: string | null;
      /** Ce que couvre « Autoriser pour la session » (« commandes git, python »). */
      scope: string | null;
      decision: ApprovalDecision | null;
      /** Restée sans réponse quand le tour s'est terminé (arrêt) : la carte est close. */
      cancelled: boolean;
    }
  | { kind: "error"; key: string; error: AiErrorKind; message: string }
  | {
      kind: "question";
      key: string;
      text: string;
      /** Questions posées (au moins une : les anciennes questions en donnent une seule). */
      questions: AiQuestion[];
      /** Réponse lisible, une fois répondu. */
      answer: string | null;
      answers: QuestionAnswer[];
      /** Restée sans réponse quand le tour s'est terminé (arrêt) : la carte est close. */
      cancelled: boolean;
    }
  | { kind: "report"; key: string; text: string; progress: number | null; final: boolean }
  /** Modèle annoncé par la CLI (enregistré quand il change) : pas une ligne du fil, il dit
   *  quel modèle a fait les tours suivants (`groupTurns`). */
  | { kind: "model"; key: string; model: string | null }
  | {
      kind: "turn";
      key: string;
      ok: boolean;
      interrupted: boolean;
      error: string | null;
      durationMs: number;
      costUsd: number | null;
      /** Tokens du tour, quand la CLI les donne (absent dans l'historique d'avant). */
      tokens?: TurnTokens | null;
    };

/** Tokens d'un tour (`usage`). `input` compte les lectures du cache (`cached`). */
export interface TurnTokens {
  input: number;
  output: number;
  cached: number;
  /** Taille du contexte à la fin du tour : ce que le prochain message relira. */
  context: number | null;
  /** Fenêtre de contexte du modèle. */
  window: number | null;
}

export interface ChatThread {
  items: ChatItem[];
  /** Coût du tour en cours, reporté sur sa fin de tour. */
  pendingCost: number | null;
  /** Tokens du tour en cours, reportés sur sa fin de tour. */
  pendingTokens?: TurnTokens | null;
}

export const emptyThread: ChatThread = { items: [], pendingCost: null, pendingTokens: null };

function replace(
  items: ChatItem[],
  key: string,
  kind: ChatItem["kind"],
  update: (item: ChatItem) => ChatItem,
) {
  const index = items.findIndex((i) => i.key === key && i.kind === kind);
  if (index < 0) return null;
  const next = items.slice();
  next[index] = update(items[index]!);
  return next;
}

/** Applique un événement ; `key` identifie l'élément quand l'événement n'en porte pas. */
export function applyEvent(thread: ChatThread, event: AiEvent, key: string): ChatThread {
  const { items } = thread;
  const push = (item: ChatItem): ChatThread => ({ ...thread, items: [...items, item] });
  switch (event.type) {
    case "user-message":
      return push({ kind: "user", key, text: event.text });
    case "message-delta": {
      const next = replace(items, event.message, "assistant", (i) =>
        i.kind === "assistant" ? { ...i, text: i.text + event.text } : i,
      );
      return next
        ? { ...thread, items: next }
        : push({ kind: "assistant", key: event.message, text: event.text, streaming: true });
    }
    case "message-completed": {
      const done: ChatItem = {
        kind: "assistant",
        key: event.message,
        text: event.text,
        streaming: false,
      };
      const next = replace(items, event.message, "assistant", () => done);
      return next ? { ...thread, items: next } : push(done);
    }
    case "reasoning":
      return push({ kind: "reasoning", key, text: event.text });
    case "tool-started":
      return push({
        kind: "tool",
        key: event.call,
        name: event.name,
        source: event.source,
        input: event.input,
        status: "running",
        summary: null,
      });
    case "tool-completed": {
      const next = replace(items, event.call, "tool", (i) =>
        i.kind === "tool"
          ? { ...i, status: event.ok ? "ok" : "error", summary: cliMessage(event.summary) }
          : i,
      );
      return next ? { ...thread, items: next } : thread;
    }
    case "command": {
      const item: ChatItem = {
        kind: "command",
        key: event.call,
        command: event.command,
        output: event.output,
        exitCode: event.exitCode,
        running: event.output === null,
      };
      const next = replace(items, event.call, "command", () => item);
      return next ? { ...thread, items: next } : push(item);
    }
    case "file-changed":
      return push({ kind: "file", key, path: event.path, change: event.change });
    case "plan":
      return push({ kind: "plan", key, items: event.items });
    case "approval-requested":
      return push({
        kind: "approval",
        key: event.request,
        approval: event.kind,
        title: event.title,
        detail: event.detail,
        tool: event.tool ?? null,
        scope: event.scope ?? null,
        decision: null,
        cancelled: false,
      });
    case "approval-answered": {
      const next = replace(items, event.request, "approval", (i) =>
        i.kind === "approval" ? { ...i, decision: event.decision } : i,
      );
      return next ? { ...thread, items: next } : thread;
    }
    case "question":
      return push({
        kind: "question",
        key: event.request,
        text: event.text,
        questions: questionsOf(event),
        answer: null,
        answers: [],
        cancelled: false,
      });
    case "question-answered": {
      const next = replace(items, event.request, "question", (i) =>
        i.kind === "question" ? { ...i, answer: event.answer, answers: event.answers ?? [] } : i,
      );
      return next ? { ...thread, items: next } : thread;
    }
    case "report":
      return push({
        kind: "report",
        key,
        text: event.text,
        progress: event.progress,
        final: event.isFinal,
      });
    case "usage": {
      const before = thread.pendingTokens;
      return {
        ...thread,
        pendingCost: event.costUsd,
        pendingTokens: {
          input: (before?.input ?? 0) + event.inputTokens,
          output: (before?.output ?? 0) + event.outputTokens,
          cached: (before?.cached ?? 0) + (event.cachedTokens ?? 0),
          context: event.contextTokens ?? before?.context ?? null,
          window: event.contextWindow ?? before?.window ?? null,
        },
      };
    }
    case "turn-completed": {
      // Un message encore en cours à la fin du tour (interruption) ne bouge plus ; un accord
      // ou une question restés sans réponse sont annulés (recette du 21/10, R05).
      const settled = items.map((i) =>
        i.kind === "assistant" && i.streaming
          ? { ...i, streaming: false }
          : (i.kind === "approval" && i.decision === null) ||
              (i.kind === "question" && i.answer === null)
            ? { ...i, cancelled: true }
            : i,
      );
      return {
        items: [
          ...settled,
          {
            kind: "turn",
            key,
            ok: event.ok,
            interrupted: event.interrupted,
            error: event.error === null ? null : cliMessage(event.error),
            durationMs: event.durationMs,
            costUsd: thread.pendingCost,
            tokens: thread.pendingTokens ?? null,
          },
        ],
        pendingCost: null,
        pendingTokens: null,
      };
    }
    case "error":
      return push({ kind: "error", key, error: event.kind, message: event.message });
    case "session-started":
      return push({ kind: "model", key, model: event.model });
  }
}

/**
 * Messages techniques des CLI montrés en français (recette du 21/10, R05) : refus d'un outil
 * dont l'accord attendait quand le tour a été arrêté, interruption, clé de fin de tour
 * (`Tour en échec (error_during_execution).` des historiques d'avant la traduction côté hôte).
 */
export function cliMessage(text: string): string;
export function cliMessage(text: string | null): string | null;
export function cliMessage(text: string | null): string | null {
  if (text === null) return null;
  const t = text.trim();
  if (/^The user doesn't want to (proceed|take this action)/i.test(t))
    return "Annulé : le tour a été arrêté.";
  if (/^\[?Request interrupted by user/i.test(t)) return "Interrompu par l'utilisateur.";
  const failure = /^Tour en échec \(([a-z_]+)\)\.?$/.exec(t);
  if (failure)
    return (
      {
        error_max_turns: "Le tour s'est arrêté : nombre maximal d'étapes atteint.",
        error_max_budget_usd: "Le tour s'est arrêté : budget maximal atteint.",
        error_during_execution: "Le tour s'est arrêté sur une erreur de Claude Code.",
      }[failure[1]!] ?? "Le tour a échoué."
    );
  return text;
}

/** Fil d'une conversation enregistrée, plus les textes en cours de diffusion. */
export function buildThread(
  events: ChatEventRow[],
  drafts: Record<string, string> = {},
): ChatItem[] {
  let thread = events.reduce((t, row) => applyEvent(t, row.event, `e${row.seq}`), emptyThread);
  for (const [message, text] of Object.entries(drafts)) {
    thread = applyEvent(thread, { type: "message-delta", message, text: "" }, message);
    thread = {
      ...thread,
      items: thread.items.map((i) =>
        i.kind === "assistant" && i.key === message && i.streaming ? { ...i, text } : i,
      ),
    };
  }
  return thread.items;
}

/** Libellé court d'un outil : `Plugin › outil` pour un outil de plugin, sinon son nom. */
export function toolLabel(item: Extract<ChatItem, { kind: "tool" }>): string {
  return item.source.kind === "cadence" ? `${item.source.plugin} › ${item.source.tool}` : item.name;
}

/** Un tour affiché : le message de l'utilisateur, puis tout ce que l'IA a produit. */
export interface ChatTurn {
  key: string;
  user: Extract<ChatItem, { kind: "user" }> | null;
  reply: ChatItem[];
  /** Modèle qui a fait ce tour (dernier annoncé) ; `undefined` : inconnu (ancien historique). */
  model?: string | null;
}

export function groupTurns(items: ChatItem[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  // Modèle en cours : `undefined` tant qu'aucun n'a été annoncé (anciens historiques).
  let model: string | null | undefined;
  for (const item of items) {
    if (item.kind === "model") {
      model = item.model;
      const last = turns.at(-1);
      if (last) last.model = model;
    } else if (item.kind === "user") turns.push({ key: item.key, user: item, reply: [], model });
    else if (turns.length === 0) turns.push({ key: item.key, user: null, reply: [item], model });
    else turns.at(-1)!.reply.push(item);
  }
  return turns;
}

/**
 * Activité d'un tour : commandes shell, appels d'outils (lectures de fichiers comprises) et
 * fichiers modifiés. Masquée par l'interrupteur « Commandes », elle se résume en une ligne.
 */
export function isActivity(item: ChatItem): boolean {
  // Les cartes « Délégué » (sous-chats) restent visibles, commandes masquées ou non.
  return (
    (item.kind === "tool" && !isDelegation(item)) || item.kind === "command" || item.kind === "file"
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

/** `6 commandes · 3 outils · 2 fichiers modifiés` ; chaîne vide sans activité. */
export function activitySummary(items: ChatItem[]): string {
  const commands = items.filter((i) => i.kind === "command").length;
  const tools = items.filter((i) => i.kind === "tool").length;
  const files = new Set(items.flatMap((i) => (i.kind === "file" ? [i.path] : []))).size;
  return [
    commands > 0 ? plural(commands, "commande", "commandes") : null,
    tools > 0 ? plural(tools, "outil", "outils") : null,
    files > 0 ? plural(files, "fichier modifié", "fichiers modifiés") : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** `12 s`, `2 min 08 s`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

/** Arguments d'un outil sur une ligne : `dépôts=tous assignée=@moi`. */
export function compactArgs(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  return Object.entries(input as Record<string, unknown>)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
}

/** Lien `cadence:<plugin>/<vue>?<paramètres>` (plan § 3.4) ; `null` pour un autre lien. */
export function parseCadenceLink(
  href: string,
): { plugin: string; view: string; params: Record<string, string> } | null {
  const m = /^cadence:([a-z0-9-]+)\/([a-z0-9-]+)(?:\?(.*))?$/.exec(href.trim());
  if (!m) return null;
  return {
    plugin: m[1]!,
    view: m[2]!,
    params: Object.fromEntries(new URLSearchParams(m[3] ?? "")),
  };
}

const DAY = 86_400_000;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** Groupe de la colonne des conversations. */
export function conversationGroup(iso: string, now = new Date()): string {
  const days = Math.floor((startOfDay(now) - startOfDay(new Date(iso))) / DAY);
  if (days <= 0) return "Aujourd'hui";
  if (days === 1) return "Hier";
  if (days < 7) return "Cette semaine";
  return "Plus ancien";
}

/** Heure aujourd'hui (`11:20`), jour cette semaine (`mar.`), date sinon (`3 oct.`). */
export function conversationTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const group = conversationGroup(iso, now);
  if (group === "Aujourd'hui" || group === "Hier")
    return date.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  if (group === "Cette semaine") return date.toLocaleDateString("fr-FR", { weekday: "short" });
  return date.toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
}

/** Plugin d'origine d'une conversation ouverte par une action (`action:<plugin>/<action>`). */
export function originPlugin(origin: string): string | null {
  return /^action:([a-z0-9-]+)\//.exec(origin)?.[1] ?? null;
}

/**
 * Plugin de la puce de contexte : celui d'une action (`action:<plugin>/…`) ou de la barre d'où
 * la conversation a été ouverte (`plugin:<plugin>`).
 */
export function contextPlugin(origin: string): string | null {
  return originPlugin(origin) ?? /^plugin:([a-z0-9-]+)$/.exec(origin)?.[1] ?? null;
}

/** Conversations d'un plugin montrées dans sa barre : les siennes, hors groupes cachés. */
export function pluginConversations<T extends Pick<ChatSessionRow, "origin" | "hidden">>(
  rows: T[],
  plugin: string,
  max = 6,
): T[] {
  return rows.filter((row) => !row.hidden && contextPlugin(row.origin) === plugin).slice(0, max);
}

/** Ce qui a ouvert une conversation d'un plugin : le libellé de son action, sinon « Conversation libre ». */
export function conversationOriginLabel(
  origin: string,
  plugin: { actions: { id: string; label: string }[] },
): string {
  const action = /^action:[a-z0-9-]+\/(.+)$/.exec(origin)?.[1];
  if (!action) return "Conversation libre";
  return plugin.actions.find((a) => a.id === action)?.label ?? action;
}

/** Conversations du chat global : sans les conversations cachées (rattachées à un groupe). */
export function globalConversations<T extends Pick<ChatSessionRow, "hidden">>(rows: T[]): T[] {
  return rows.filter((row) => !row.hidden);
}

/**
 * Section de la colonne des conversations ; `attached` : conversations rangées dans un groupe ;
 * `plugin` : catégorie d'un plugin (son id), ou `null` pour le chat global.
 */
export interface ChatBarSection<T> {
  title: string;
  rows: T[];
  attached?: boolean;
  plugin?: string | null;
}

type BarRow = Pick<
  ChatSessionRow,
  "id" | "title" | "hidden" | "group" | "mode" | "state" | "updatedAt" | "origin"
> &
  Partial<Pick<ChatSessionRow, "parent">>;

/**
 * Sections de la colonne du chat. Les conversations rattachées à un groupe (un sprint) restent
 * hors de la liste, même en attente (recette du 21/10, R06 : celle d'un sprint clos y restait
 * indéfiniment), sauf celle ouverte et, pendant une recherche, celles qui correspondent (titre
 * ou nom du groupe) : section « Rattachées », en tête.
 *
 * Les autres conversations sont rangées par catégorie, comme les projets de Claude Code :
 * « Global », puis un plugin par section dans l'ordre du rail (`plugins`), puis les plugins
 * désactivés ou désinstallés qui ont encore des conversations. Chaque section garde l'ordre de
 * la liste (la plus récente d'abord).
 */
export function chatBarSections<T extends BarRow>(
  rows: T[],
  query: string,
  active: string | null,
  plugins: { id: string; name: string }[] = [],
): ChatBarSection<T>[] {
  const q = query.trim().toLowerCase();
  // Les sous-chats se rangent sous leur orchestrateur (arbre de la colonne), pas à part.
  const ids = new Set(rows.map((s) => s.id));
  const isChild = (s: T) => !!s.parent && ids.has(s.parent);
  const own = (s: T) =>
    !q || s.title.toLowerCase().includes(q) || !!s.group?.label.toLowerCase().includes(q);
  const matches = (s: T) => own(s) || rows.some((c) => c.parent === s.id && own(c));
  const top = rows.filter((s) => !isChild(s));
  const attached = top.filter(
    (s) =>
      s.hidden &&
      (q ? matches(s) : s.id === active || rows.some((c) => c.parent === s.id && c.id === active)),
  );
  const listed = globalConversations(top).filter(matches);
  const chats = listed.filter((s) => s.mode !== "background");
  return [
    { title: "Rattachées", rows: attached, attached: true },
    // Exécutions de fond des actions : leur propre groupe (panneau Activité).
    { title: "En fond", rows: listed.filter((s) => s.mode === "background") },
    ...chatCategories(chats, plugins),
  ].filter((section) => section.rows.length > 0);
}

/** Conversations rangées par catégorie : « Global », puis chaque plugin. */
function chatCategories<T extends Pick<ChatSessionRow, "origin">>(
  rows: T[],
  plugins: { id: string; name: string }[],
): ChatBarSection<T>[] {
  const order: (string | null)[] = [null, ...plugins.map((p) => p.id)];
  for (const row of rows) {
    const plugin = contextPlugin(row.origin);
    if (!order.includes(plugin)) order.push(plugin);
  }
  return order.map((plugin) => ({
    title: plugin === null ? "Global" : (plugins.find((p) => p.id === plugin)?.name ?? plugin),
    plugin,
    rows: rows.filter((row) => contextPlugin(row.origin) === plugin),
  }));
}

/** Le plugin donne accès à des dépôts GitHub (`services = ["repos"]`) : sélecteur de dépôts. */
export function usesRepos(plugin: { services: string[] } | null | undefined): boolean {
  return !!plugin?.services.includes("repos");
}

type RepoSettings = {
  trackedRepos: Record<string, string[]>;
  repoSelection: Record<string, string>;
};

/**
 * Dépôts proposés dans le composeur pour une conversation du plugin : ceux qu'il suit, puis
 * ceux des autres plugins (le back n'ouvre qu'un dépôt suivi). Sans doublon, casse ignorée.
 */
export function chatRepoChoices(
  settings: RepoSettings | undefined,
  plugin: string | null,
): { own: string[]; others: string[] } {
  const own = plugin ? (settings?.trackedRepos[plugin] ?? []) : [];
  const seen = new Set(own.map((r) => r.toLowerCase()));
  const others: string[] = [];
  for (const [id, list] of Object.entries(settings?.trackedRepos ?? {})) {
    if (id === plugin) continue;
    for (const repo of list) {
      if (seen.has(repo.toLowerCase())) continue;
      seen.add(repo.toLowerCase());
      others.push(repo);
    }
  }
  return { own, others };
}

/**
 * Dépôts d'une nouvelle conversation du plugin, avant tout choix : le dépôt actif de sa barre
 * (sinon le premier qu'il suit).
 */
export function defaultChatRepos(
  settings: RepoSettings | undefined,
  plugin: string | null,
): string[] {
  if (!plugin) return [];
  const active = settings?.repoSelection[plugin] ?? settings?.trackedRepos[plugin]?.[0];
  return active ? [active] : [];
}

/** Libellé court des dépôts d'une conversation (`owner/nom`, `nom + 1`, `3 dépôts`). */
export function reposLabel(repos: string[]): string {
  if (repos.length === 0) return "Aucun dépôt";
  if (repos.length === 1) return repos[0]!;
  const name = (repo: string) => repo.split("/").pop() ?? repo;
  if (repos.length === 2) return `${name(repos[0]!)} + ${name(repos[1]!)}`;
  return `${repos.length} dépôts`;
}

/** Groupe d'une conversation vu par son plugin : l'id sans le préfixe `<plugin>:` de l'hôte. */
export function localGroup(plugin: string, group: ChatGroup | null): ChatGroup | null {
  if (!group?.id.startsWith(`${plugin}:`)) return null;
  return { id: group.id.slice(plugin.length + 1), label: group.label };
}

/** Lien de retour d'une conversation de groupe vers la vue de son plugin. */
export function groupReturnLabel(group: ChatGroup, pluginName: string): string {
  return /^sprint[:/]/.test(group.id) ? "Retour au sprint" : `Retour à ${pluginName}`;
}

/**
 * Questions d'un événement `question` : les questions détaillées, ou, pour l'historique d'avant
 * les questions multiples, une seule question tirée de `text` et `options`.
 */
export function questionsOf(event: {
  text: string;
  options: string[];
  questions?: AiQuestion[];
}): AiQuestion[] {
  if (event.questions && event.questions.length > 0) return event.questions;
  return [
    {
      id: event.text,
      header: null,
      question: event.text,
      options: event.options.map((label) => ({ label, description: null })),
      multiSelect: false,
      other: true,
    },
  ];
}

/** Réponse d'une question telle que la carte la compose : choix cochés, puis texte « Autre ». */
export function composeAnswer(question: AiQuestion, picked: string[], other: string): string[] {
  const chosen = question.options.map((o) => o.label).filter((label) => picked.includes(label));
  const free = question.other ? other.trim() : "";
  return [...(question.multiSelect ? chosen : chosen.slice(0, 1)), ...(free ? [free] : [])];
}

/**
 * La conversation attend l'utilisateur : un accord ou une question à choix en plein tour
 * (`waiting-approval`), ou une réponse à la question qui a fini le tour (`waiting-reply`,
 * recette du 21/10, N10).
 */
export function awaitsUser(state: ChatState): boolean {
  return state === "waiting-approval" || state === "waiting-reply";
}

/** Conversations du chat global qui attendent l'utilisateur, par type d'attente. */
export interface WaitingCount<T> {
  reply: number;
  approval: number;
  sessions: T[];
}

/**
 * Attentes que signale l'entrée Chat du rail : seulement les conversations du chat global. Une
 * conversation de groupe (un sprint) ne compte jamais, même après la clôture du sprint
 * (recette du 21/10, R06) : sa vue la montre, et un accord en attente s'y signale sur la tuile
 * du plugin (`pluginApprovals`).
 */
export function railWaiting<T extends Pick<ChatSessionRow, "hidden" | "state">>(
  rows: T[],
): WaitingCount<T> {
  const sessions = globalConversations(rows).filter((s) => awaitsUser(s.state));
  const reply = sessions.filter((s) => s.state === "waiting-reply").length;
  return { reply, approval: sessions.length - reply, sessions };
}

/**
 * Infobulle de l'entrée Chat : réponses et accords comptés à part (recette du 21/10, R04 :
 * « 2 conversations attendent votre réponse » alors que l'une attendait un accord).
 */
export function waitingSummary({ reply, approval }: { reply: number; approval: number }): string {
  const total = reply + approval;
  if (total === 0) return "Chat global · tous les plugins";
  const verb = total > 1 ? `${total} conversations attendent` : "1 conversation attend";
  if (approval === 0) return `${verb} votre réponse`;
  if (reply === 0) return `${verb} votre accord`;
  const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? "s" : ""}`;
  return `${verb} votre action · ${plural(reply, "réponse")}, ${plural(approval, "accord")}`;
}

/**
 * Conversations de groupe d'un plugin bloquées sur un accord (un tour en cours attend) : la
 * tuile du plugin le signale. Une réponse attendue (tour fini sur une question) n'y maintient
 * aucune alerte : la vue du plugin la montre, et le groupe peut être clos (sprint terminé).
 */
export function pluginApprovals<T extends Pick<ChatSessionRow, "hidden" | "group" | "state">>(
  rows: T[],
  plugin: string,
): T[] {
  return rows.filter(
    (s) => s.hidden && s.state === "waiting-approval" && !!s.group?.id.startsWith(`${plugin}:`),
  );
}

/** Libellé court d'un état qui attend l'utilisateur (infobulles, pastilles). */
export function waitingLabel(state: ChatState): string | null {
  if (state === "waiting-approval") return "Attend votre accord";
  if (state === "waiting-reply") return "En attente de votre réponse";
  return null;
}

/**
 * Outil d'un plugin servi par la passerelle, tel que la CLI le nomme dans une demande
 * d'accord : `mcp__cadence__<plugin>__<outil>` (Claude Code, Codex), `cadence_<plugin>__<outil>`
 * (OpenCode). `null` pour un outil natif ou un outil du cœur (`cadence__*`).
 */
export function pluginToolOf(tool: string | null): { plugin: string; tool: string } | null {
  if (!tool) return null;
  const exposed = tool.startsWith("mcp__cadence__")
    ? tool.slice("mcp__cadence__".length)
    : tool.startsWith("cadence_")
      ? tool.slice("cadence_".length)
      : null;
  const at = exposed?.indexOf("__") ?? -1;
  if (!exposed || at <= 0 || at + 2 >= exposed.length) return null;
  const plugin = exposed.slice(0, at);
  return plugin === "cadence" ? null : { plugin, tool: exposed.slice(at + 2) };
}
