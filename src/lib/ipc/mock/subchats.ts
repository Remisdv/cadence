/**
 * Sous-chats du mode mock : une conversation orchestratrice (« Sprint 0.5 : export PDF des
 * factures ») et quatre sous-chats dans des états différents — en cours, en attente d'un
 * accord (qui se répond depuis le tableau), terminé (compte rendu déjà rendu), en échec. Le
 * bouton « Déléguer » en lance d'autres (`chat_delegate`) ; leur compte rendu revient à
 * l'orchestrateur quand il est libre, comme le back.
 */
import type {
  AiEvent,
  ChatDelegateInput,
  ChatSessionDetail,
  ChatSessionRow,
  SubCode,
} from "@/lib/types";
import { isSettled, REPORT_PREFIX } from "@/lib/domain/subchats";
import {
  mockSessionRow,
  mockSleep,
  recordMockChatEvent,
  setMockChatState,
  simulateTurn,
  waitMockApproval,
} from "./chat";

type Chats = Map<string, ChatSessionDetail>;

const REPO = "cadence-app/desktop";
export const MOCK_ORCHESTRATOR = "c0";

/** Consigne d'un sous-chat, comme le back (`subchats::brief`). */
export function mockBrief(parentTitle: string, task: string, code: SubCode, repos: string[]) {
  const work =
    code !== "none" && repos.length === 0
      ? "Aucun dépôt n'est ouvert à cette tâche."
      : code === "own"
        ? `Tu as ton propre worktree de ${repos.join(", ")} : crée ta branche dedans (\`sub/<nom-court>\`), commite ton travail, ne pousse pas ; l'orchestrateur rassemblera les branches.`
        : code === "parent"
          ? `Tu partages le worktree de l'orchestrateur (${repos.join(", ")}) : d'autres peuvent y écrire en même temps. Ne change pas de branche et ne touche qu'aux fichiers de ta tâche.`
          : "Aucun dépôt : tâche de recherche, de revue ou de rédaction.";
  return `Tu es un sous-agent lancé par la conversation « ${parentTitle} » (l'orchestrateur), dans Cadence.\n\nTa tâche :\n${task}\n\n${work}\n\nTravaille seul jusqu'au bout, sans demander de confirmation sauf blocage réel. Termine par un compte rendu clair : ce qui est fait, fichiers et branches, tests, ce qui reste ou bloque. Ce dernier message revient à l'orchestrateur.`;
}

const stateLabel: Record<ChatSessionRow["state"], string> = {
  idle: "terminé",
  "waiting-reply": "attend une réponse",
  failed: "en échec",
  interrupted: "arrêté",
  running: "en cours",
  "waiting-approval": "attend un accord de l'utilisateur",
};

function reportText(child: ChatSessionRow, last: string | null) {
  return `${REPORT_PREFIX} « ${child.title} » (${child.id}) : ${stateLabel[child.state]}]\n\n${last?.trim() || "(aucun message)"}`;
}

function lastMessage(chat: ChatSessionDetail): string | null {
  for (let i = chat.events.length - 1; i >= 0; i--) {
    const event = chat.events[i]!.event;
    if (event.type === "message-completed" && event.text.trim()) return event.text;
  }
  return null;
}

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

function detail(row: ChatSessionRow, events: AiEvent[], worktrees: string[] = []) {
  let turn = 0;
  return {
    session: row,
    events: events.map((event, i) => {
      if (event.type === "user-message") turn += 1;
      return { seq: i + 1, turn: Math.max(turn, 1), at: row.updatedAt, event };
    }),
    worktrees,
  } satisfies ChatSessionDetail;
}

const usage = (input: number, output: number, cost: number): AiEvent => ({
  type: "usage",
  inputTokens: input,
  outputTokens: output,
  costUsd: cost,
});

const done = (ms: number, ok = true): AiEvent => ({
  type: "turn-completed",
  ok,
  interrupted: false,
  error: ok ? null : "Le tour a échoué.",
  durationMs: ms,
});

function child(
  id: string,
  title: string,
  ai: ChatSessionRow["ai"],
  model: string,
  state: ChatSessionRow["state"],
  code: SubCode,
  byAi: boolean,
  age: number,
  /** Rang de lancement (ordre des appels de l'orchestrateur). */
  created = 0,
): ChatSessionRow {
  return {
    ...mockSessionRow(id, title, age),
    ai,
    model,
    chosenModel: model,
    state,
    permissions: "ask",
    repos: code === "none" ? [] : [REPO],
    work: code === "none" ? "no-code" : "auto",
    parent: MOCK_ORCHESTRATOR,
    delegation: { code, report: true, byAi },
    createdAt: minutesAgo(20 - created),
  };
}

const ORCHESTRATOR_TITLE = "Sprint 0.5 : export PDF des factures";

const TASKS = {
  api: "Ajoute GET /factures/:id.pdf : génère le PDF depuis la facture et ses lignes, vérifie que la facture appartient au client connecté, tests unitaires du service.",
  front:
    "Dans « Mes factures », ajoute un bouton « Télécharger le PDF » qui appelle GET /factures/:id.pdf, avec un état de chargement et un message d'erreur.",
  secu: "Relis la route PDF prévue : contrôle d'accès (IDOR), fuite d'informations dans le PDF, en-têtes HTTP, taille maximale du fichier.",
  e2e: "Quand l'API est prête : scénario Playwright connexion → Mes factures → télécharger, vérifie que le PDF s'ouvre et contient le numéro de facture.",
};

const SECU_REPORT =
  "Trois remarques sur la route PDF :\n\n1. **IDOR** : vérifier `facture.clientId === session.clientId` avant toute lecture, sinon 404.\n2. **En-têtes** : `Content-Disposition: attachment` et `Cache-Control: no-store`.\n3. **Taille** : refuser au-delà de 500 lignes pour éviter un PDF de plusieurs centaines de pages.";

function delegationCall(call: string, title: string, ai: string, code: SubCode, task: string) {
  return [
    {
      type: "tool-started",
      call,
      source: { kind: "cadence", plugin: "cadence", tool: "subchat_start" },
      name: "mcp__cadence__cadence__subchat_start",
      input: { title, ai, code, task },
    },
    {
      type: "tool-completed",
      call,
      ok: true,
      summary: `Sous-chat lancé : ${title}`,
      output: null,
    },
  ] satisfies AiEvent[];
}

/** Ajoute l'orchestrateur de démonstration et ses sous-chats. */
export function addMockOrchestrator(chats: Chats) {
  const parent: ChatSessionRow = {
    ...mockSessionRow(MOCK_ORCHESTRATOR, ORCHESTRATOR_TITLE, 2),
    model: "claude-opus-5-5",
    chosenModel: "opus",
    repos: [REPO],
  };
  const secu = child("c0c", "Revue de sécurité", "grok", "grok-5", "idle", "none", true, 4, 3);
  chats.set(
    MOCK_ORCHESTRATOR,
    detail(
      parent,
      [
        {
          type: "user-message",
          text: "Développe l'export PDF des factures (issue #142) : API, bouton dans l'espace client, tests. Fais relire la sécurité.",
        },
        {
          type: "message-completed",
          message: "o1:0",
          text: "Je découpe en trois tâches indépendantes et je les confie à des sous-chats. L'API et le front partent en parallèle, chacun dans son worktree ; la revue de sécurité n'a pas besoin du code.",
        },
        ...delegationCall("s1", "API : route /factures/:id.pdf", "claude-code", "own", TASKS.api),
        ...delegationCall(
          "s2",
          "Front : bouton « Télécharger le PDF »",
          "codex",
          "own",
          TASKS.front,
        ),
        ...delegationCall("s3", "Revue de sécurité", "grok", "none", TASKS.secu),
        {
          type: "message-completed",
          message: "o1:1",
          text: "J'attends leurs comptes rendus ; je rassemblerai les branches dans une PR unique.",
        },
        usage(31_200, 820, 0.18),
        done(14_200),
        { type: "user-message", text: reportText(secu, SECU_REPORT) },
        {
          type: "message-completed",
          message: "o2:0",
          text: "La revue de sécurité est rentrée : je transmets le contrôle d'accès et les en-têtes au sous-chat de l'API dès qu'il aura fini son tour.",
        },
        usage(36_900, 240, 0.06),
        done(5_300),
      ],
      [`C:\\Users\\vous\\.cadence\\worktrees\\desktop\\chat-${MOCK_ORCHESTRATOR}`],
    ),
  );

  const api = child(
    "c0a",
    "API : route /factures/:id.pdf",
    "claude-code",
    "claude-sonnet-5-5",
    "running",
    "own",
    true,
    1,
    1,
  );
  chats.set(
    api.id,
    detail(api, [
      { type: "user-message", text: mockBrief(ORCHESTRATOR_TITLE, TASKS.api, "own", [REPO]) },
      {
        type: "tool-started",
        call: "a1",
        source: { kind: "builtin" },
        name: "Read",
        input: { file_path: "apps/api/src/factures/factures.controller.ts" },
      },
      {
        type: "tool-completed",
        call: "a1",
        ok: true,
        summary: "Read factures.controller.ts",
        output: null,
      },
      { type: "file-changed", path: "apps/api/src/factures/pdf.service.ts", change: "added" },
      usage(28_400, 1_900, 0.11),
      { type: "command", call: "a2", command: "pnpm test factures", exitCode: null, output: null },
    ]),
  );

  const front = child(
    "c0b",
    "Front : bouton « Télécharger le PDF »",
    "codex",
    "gpt-5.5-codex",
    "waiting-approval",
    "own",
    true,
    1,
    2,
  );
  const request = "perm-c0b-1";
  chats.set(
    front.id,
    detail(front, [
      { type: "user-message", text: mockBrief(ORCHESTRATOR_TITLE, TASKS.front, "own", [REPO]) },
      {
        type: "command",
        call: "f1",
        command: 'rg -n "Mes factures" apps/web/src',
        exitCode: 0,
        output: "apps/web/src/factures/Factures.tsx:12",
      },
      { type: "file-changed", path: "apps/web/src/factures/Facture.tsx", change: "modified" },
      usage(19_800, 1_100, 0.07),
      {
        type: "approval-requested",
        request,
        kind: "command",
        title: "Bash : pnpm add @react-pdf/renderer",
        detail: { command: "pnpm add @react-pdf/renderer" },
        tool: "Bash",
        scope: "commande pnpm",
      },
    ]),
  );
  void waitMockApproval(front.id, request).then(async (decision) => {
    recordMockChatEvent(chats, front.id, { type: "approval-answered", request, decision });
    setMockChatState(chats, front.id, "running");
    await mockSleep(900);
    if (decision !== "deny")
      recordMockChatEvent(chats, front.id, {
        type: "command",
        call: "f2",
        command: "pnpm add @react-pdf/renderer",
        exitCode: 0,
        output: "+ @react-pdf/renderer 4.2.0",
      });
    await mockSleep(900);
    recordMockChatEvent(chats, front.id, {
      type: "message-completed",
      message: "f:end",
      text:
        decision === "deny"
          ? "Sans la dépendance, le bouton télécharge le PDF rendu par l'API : branche `sub/front-pdf`, 1 fichier modifié, tests du composant passés."
          : "Bouton « Télécharger le PDF » ajouté dans `Facture.tsx`, état de chargement et erreur. Branche `sub/front-pdf`, tests du composant passés.",
    });
    recordMockChatEvent(chats, front.id, usage(24_000, 600, 0.03));
    recordMockChatEvent(chats, front.id, done(4_100));
    setMockChatState(chats, front.id, "idle");
    void deliverMockReport(chats, front.id);
  });

  chats.set(
    secu.id,
    detail(secu, [
      { type: "user-message", text: mockBrief(ORCHESTRATOR_TITLE, TASKS.secu, "none", []) },
      { type: "message-completed", message: "s:end", text: SECU_REPORT },
      usage(112_000, 4_800, 0.52),
      done(540_000),
    ]),
  );

  const e2e = child(
    "c0d",
    "Tests e2e des factures",
    "claude-code",
    "claude-haiku-5-5",
    "failed",
    "parent",
    false,
    6,
    10,
  );
  chats.set(
    e2e.id,
    detail(e2e, [
      { type: "user-message", text: mockBrief(ORCHESTRATOR_TITLE, TASKS.e2e, "parent", [REPO]) },
      {
        type: "command",
        call: "e1",
        command: "pnpm exec playwright test factures",
        exitCode: 1,
        output: "Error: browserType.launch: Executable doesn't exist",
      },
      {
        type: "message-completed",
        message: "e:end",
        text: "Playwright n'a pas de navigateur installé (`pnpm exec playwright install chromium`) : je m'arrête là.",
      },
      usage(9_400, 300, 0.01),
      done(48_000, false),
    ]),
  );
}

/** Compte rendu d'un sous-chat remis à son orchestrateur dès qu'il est libre. */
async function deliverMockReport(chats: Chats, id: string) {
  const sub = chats.get(id);
  const parentId = sub?.session.parent;
  if (!sub || !parentId || !sub.session.delegation?.report) return;
  for (let i = 0; i < 120; i++) {
    const parent = chats.get(parentId);
    if (!parent) return;
    if (parent.session.state !== "waiting-reply" && isSettled(parent.session.state)) {
      const text = reportText(sub.session, lastMessage(sub));
      recordMockChatEvent(chats, parentId, { type: "user-message", text });
      await simulateTurn(chats, parentId, "compte rendu");
      return;
    }
    await mockSleep(1000);
  }
}

/** `chat_delegate` simulé : sous-chat créé, consigne envoyée, tour simulé, compte rendu. */
export function mockDelegate(
  chats: Chats,
  input: ChatDelegateInput,
  fail: (message: string) => never,
): ChatSessionRow {
  const task = input.task.trim();
  if (!task) fail("La tâche du sous-chat est vide.");
  const parent = chats.get(input.parent)?.session;
  if (!parent) fail(`Conversation « ${input.parent} » introuvable.`);
  if (parent.parent) fail("Un sous-chat ne lance pas de sous-chat : demande à l'orchestrateur.");
  const siblings = [...chats.values()].filter((c) => c.session.parent === parent.id);
  if (siblings.filter((c) => !isSettled(c.session.state)).length >= 4)
    fail("4 sous-chats travaillent déjà : attends qu'un d'eux ait fini.");
  const ai = input.ai ?? parent.ai;
  const line = (input.title?.trim() || task.split("\n")[0]!).trim();
  const row: ChatSessionRow = {
    ...mockSessionRow(
      `c${Date.now().toString(36)}`,
      line.length > 60 ? `${line.slice(0, 59)}…` : line,
      0,
    ),
    ai,
    model: null,
    chosenModel:
      input.model === undefined
        ? ai === parent.ai
          ? parent.chosenModel
          : null
        : input.model || null,
    permissions: input.permissions ?? parent.permissions,
    repos: input.code === "none" ? [] : parent.repos,
    work: input.code === "none" ? "no-code" : parent.work,
    parent: parent.id,
    delegation: { code: input.code, report: input.report ?? true, byAi: false },
  };
  const worktrees = row.repos.map(
    (repo) =>
      `C:\\Users\\vous\\.cadence\\worktrees\\${repo.split("/")[1]}\\chat-${input.code === "parent" ? parent.id : row.id}`,
  );
  chats.set(row.id, { session: row, events: [], worktrees });
  recordMockChatEvent(chats, row.id, {
    type: "user-message",
    text: mockBrief(parent.title, task, input.code, row.repos),
  });
  void simulateTurn(chats, row.id, task).then(() => deliverMockReport(chats, row.id));
  return row;
}
