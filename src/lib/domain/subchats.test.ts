import { describe, expect, it } from "vitest";
import type { ChatItem } from "@/lib/domain/chat";
import {
  briefTask,
  childrenOf,
  delegatedChildren,
  isBrief,
  lastActivity,
  openApprovals,
  parseReports,
  subchatStatus,
  subchatSummary,
} from "./subchats";

const tool = (key: string, toolName: string, status: "ok" | "error" = "ok"): ChatItem => ({
  kind: "tool",
  key,
  name: `mcp__cadence__cadence__${toolName}`,
  source: { kind: "cadence", plugin: "cadence", tool: toolName },
  input: {},
  status,
  summary: null,
});

describe("sous-chats", () => {
  it("dit l'état d'un sous-chat", () => {
    expect(subchatStatus("running")).toEqual({ label: "En cours", tone: "blue" });
    expect(subchatStatus("waiting-approval").tone).toBe("amber");
    expect(subchatStatus("idle").label).toBe("Terminé");
  });

  it("résume le tableau", () => {
    expect(
      subchatSummary([
        { state: "running" },
        { state: "waiting-approval" },
        { state: "idle" },
        { state: "idle" },
      ]),
    ).toBe("1 en cours · 1 attend · 2 terminés");
    expect(subchatSummary([])).toBe("");
  });

  it("range les sous-chats sous leur parent, du plus ancien au plus récent", () => {
    const rows = [
      { id: "b", parent: "p", createdAt: "2026-12-15T10:02:00Z" },
      { id: "a", parent: "p", createdAt: "2026-12-15T10:01:00Z" },
      { id: "x", parent: null, createdAt: "2026-12-15T10:00:00Z" },
    ];
    expect(childrenOf(rows, "p").map((r) => r.id)).toEqual(["a", "b"]);
    expect(childrenOf(rows, null)).toEqual([]);
  });

  it("lit la tâche dans la consigne du back", () => {
    const brief =
      "Tu es un sous-agent lancé par la conversation « Sprint » (l'orchestrateur), dans Cadence.\n\nTa tâche :\nAjoute la route PDF.\nAvec tests.\n\nTu as ton propre worktree.";
    expect(briefTask(brief)).toBe("Ajoute la route PDF.\nAvec tests.");
    expect(isBrief(brief)).toBe(true);
    expect(isBrief("Bonjour")).toBe(false);
    expect(briefTask("Message libre")).toBe("Message libre");
  });

  it("reconnaît les comptes rendus, même groupés", () => {
    const text =
      "[Compte rendu du sous-chat « API : route PDF » (c1) : terminé]\n\nRoute ajoutée.\n\n[Compte rendu du sous-chat « Revue » (c2) : en échec]\n\nConnexion expirée.";
    expect(parseReports(text)).toEqual([
      { title: "API : route PDF", id: "c1", state: "terminé", body: "Route ajoutée." },
      { title: "Revue", id: "c2", state: "en échec", body: "Connexion expirée." },
    ]);
    expect(parseReports("Bonjour")).toBeNull();
  });

  it("relie les cartes « Délégué » aux sous-chats lancés par l'IA", () => {
    const items = [
      tool("t1", "subchat_start"),
      tool("t2", "subchat_list"),
      tool("t3", "subchat_start", "error"),
      tool("t4", "subchat_start"),
    ];
    const children = [
      { id: "manuel", title: "M", delegation: { code: "own" as const, report: true, byAi: false } },
      { id: "ia1", title: "A", delegation: { code: "own" as const, report: true, byAi: true } },
      { id: "ia2", title: "B", delegation: { code: "none" as const, report: true, byAi: true } },
    ];
    const linked = delegatedChildren(items, children);
    expect(linked.get("t1")?.id).toBe("ia1");
    expect(linked.get("t4")?.id).toBe("ia2");
    expect(linked.has("t3")).toBe(false);
    // Le titre l'emporte sur l'ordre.
    const titled = [{ ...items[0]!, input: { title: "B" } } as ChatItem, items[3]!];
    const byTitle = delegatedChildren(titled, children);
    expect(byTitle.get("t1")?.id).toBe("ia2");
    expect(byTitle.get("t4")?.id).toBe("ia1");
  });

  it("donne la dernière activité et les accords ouverts", () => {
    const approval: ChatItem = {
      kind: "approval",
      key: "r1",
      approval: "command",
      title: "Bash : pnpm add zod",
      detail: null,
      tool: "Bash",
      scope: null,
      decision: null,
      cancelled: false,
    };
    const items: ChatItem[] = [
      {
        kind: "command",
        key: "c",
        command: "pnpm test",
        output: null,
        exitCode: 0,
        running: false,
      },
      approval,
    ];
    expect(lastActivity(items)).toBe("Veut : Bash : pnpm add zod");
    expect(lastActivity(items.slice(0, 1))).toBe("pnpm test");
    expect(openApprovals(items)).toEqual([approval]);
  });
});
