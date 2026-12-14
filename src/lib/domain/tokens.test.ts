import { describe, expect, it } from "vitest";
import type { AiEvent, TokenSaving } from "@/lib/types";
import { buildThread } from "./chat";
import {
  activeSavings,
  conversationTokens,
  formatReset,
  formatTokens,
  isCodeConversation,
  isHeavyContext,
  turnTokensLabel,
  usageTone,
  usageWindowLabel,
} from "./tokens";

const rows = (events: AiEvent[]) =>
  events.map((event, i) => ({ seq: i + 1, turn: 1, at: "", event }));
const done: AiEvent = {
  type: "turn-completed",
  ok: true,
  interrupted: false,
  error: null,
  durationMs: 10,
};

describe("tokens d'une conversation", () => {
  it("reporte les tokens d'un tour sur sa fin et les additionne", () => {
    const items = buildThread(
      rows([
        { type: "user-message", text: "Résume" },
        {
          type: "usage",
          inputTokens: 18_400,
          outputTokens: 210,
          costUsd: 0.04,
          cachedTokens: 15_200,
          contextTokens: 18_610,
          contextWindow: 200_000,
        },
        done,
        { type: "user-message", text: "Et la suite ?" },
        { type: "usage", inputTokens: 1_000, outputTokens: 90, costUsd: null },
        done,
      ]),
    );
    const turns = items.filter((i) => i.kind === "turn");
    expect(turns[0]!.kind === "turn" && turns[0]!.tokens).toEqual({
      input: 18_400,
      output: 210,
      cached: 15_200,
      context: 18_610,
      window: 200_000,
    });
    expect(turns[0]!.kind === "turn" && turnTokensLabel(turns[0]!.tokens)).toBe("18,6 k tokens");
    const total = conversationTokens(items);
    expect(total).toMatchObject({ input: 19_400, output: 300, cached: 15_200, turns: 2 });
    expect(total.context).toBe(18_610);
    expect(total.window).toBe(200_000);
  });

  it("formate et repère un contexte lourd", () => {
    expect(formatTokens(840)).toBe("840");
    expect(formatTokens(12_400)).toBe("12,4 k");
    expect(formatTokens(131_400)).toBe("131 k");
    expect(formatTokens(1_200_000)).toBe("1,2 M");
    expect(turnTokensLabel(null)).toBeNull();
    expect(isHeavyContext(null, null)).toBe(false);
    expect(isHeavyContext(130_000, null)).toBe(true);
    expect(isHeavyContext(70_000, 100_000)).toBe(true);
    expect(isHeavyContext(70_000, 200_000)).toBe(false);
  });
});

describe("usage de l'abonnement", () => {
  it("nomme les fenêtres, donne un ton et une remise à zéro lisible", () => {
    expect(usageWindowLabel({ kind: "session", scope: null, percent: 1, resetsAt: null })).toBe(
      "5 h",
    );
    expect(
      usageWindowLabel({ kind: "weekly-scoped", scope: "Opus", percent: 1, resetsAt: null }),
    ).toBe("sem. Opus");
    expect([usageTone(10), usageTone(75), usageTone(95)]).toEqual(["green", "amber", "red"]);
    const now = new Date("2026-12-14T20:00:00Z");
    expect(formatReset("2026-12-14T22:10:00Z", now)).toBe("dans 2 h 10");
    expect(formatReset("2026-12-14T20:30:00Z", now)).toBe("dans 30 min");
    expect(formatReset("2026-12-14T19:00:00Z", now)).toBe("maintenant");
    expect(formatReset(null, now)).toBeNull();
  });
});

describe("options d'économie", () => {
  const all: TokenSaving = {
    codeMode: true,
    concise: true,
    caveman: false,
    compactResults: true,
    suggestNewChat: true,
    cheaperModel: true,
    lowEffort: true,
    lightSubagents: false,
    earlyCompact: false,
  };

  it("ne compte jamais les options hors code dans une conversation de code", () => {
    expect(activeSavings(all, true, false)).toBe(6);
    expect(activeSavings(all, true, true)).toBe(4);
    expect(activeSavings(all, false, false)).toBe(0);
  });

  it("déduit la nature d'une conversation", () => {
    expect(isCodeConversation("auto", [], "user")).toBe(false);
    expect(isCodeConversation("auto", ["o/r"], "user")).toBe(true);
    expect(isCodeConversation("auto", [], "user", ["C:/wt"])).toBe(true);
    expect(isCodeConversation("auto", [], "action:gestion-projet/implementer")).toBe(true);
    expect(isCodeConversation("no-code", ["o/r"], "user")).toBe(false);
    expect(isCodeConversation("code", [], "user")).toBe(true);
  });
});
