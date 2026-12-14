import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { defaultModelHint, modelChipLabel, modelGroups, shortModel } from "./models";
import { buildThread, groupTurns } from "./chat";
import { ChatThread } from "@/components/domain/ChatThread";
import { ChatModelMenu } from "@/components/domain/ChatContextMenus";
import { mockModels } from "@/lib/ipc/mock/chat";
import type { AiEvent } from "@/lib/types";

const claude = mockModels("claude-code");

describe("modèles du chat", () => {
  it("nomme la puce : « Par défaut », le modèle listé, sinon la valeur", () => {
    expect(modelChipLabel(claude, null)).toBe("Par défaut");
    expect(modelChipLabel(claude, "sonnet")).toBe("Sonnet");
    expect(modelChipLabel(claude, "claude-opus-4-5")).toBe("Opus 4.5");
    expect(modelChipLabel(undefined, "gpt-5.2")).toBe("gpt-5.2");
    expect(defaultModelHint(claude)).toBe("Opus (1M context)");
    expect(defaultModelHint(mockModels("opencode"))).toBeNull();
  });

  it("groupe les modèles OpenCode par fournisseur", () => {
    const groups = modelGroups(mockModels("opencode").models);
    expect(groups.map((g) => [g.title, g.models.length])).toEqual([
      ["anthropic", 1],
      ["openai", 1],
      ["openrouter", 1],
    ]);
    expect(modelGroups(claude.models)).toEqual([{ title: null, models: claude.models }]);
  });

  it("raccourcit le modèle annoncé", () => {
    expect(shortModel("claude-opus-5")).toBe("Opus 5");
    expect(shortModel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(shortModel("claude-opus-5[1m]")).toBe("Opus 5 (1M)");
    expect(shortModel("anthropic/claude-sonnet-5")).toBe("Sonnet 5");
    expect(shortModel("openrouter/qwen/qwen3-coder")).toBe("qwen/qwen3-coder");
    expect(shortModel("gpt-5.2-codex")).toBe("gpt-5.2-codex");
  });

  it("garde dans le fil le modèle de chaque tour", () => {
    const events: AiEvent[] = [
      { type: "user-message", text: "a" },
      { type: "session-started", nativeId: "s", model: "claude-sonnet-5" },
      { type: "turn-completed", ok: true, interrupted: false, error: null, durationMs: 0 },
      { type: "user-message", text: "b" },
      { type: "turn-completed", ok: true, interrupted: false, error: null, durationMs: 0 },
      { type: "user-message", text: "c" },
      { type: "session-started", nativeId: "s", model: "claude-opus-5" },
      { type: "turn-completed", ok: true, interrupted: false, error: null, durationMs: 0 },
    ];
    const items = buildThread(events.map((event, i) => ({ seq: i + 1, turn: 1, at: "", event })));
    expect(groupTurns(items).map((t) => t.model)).toEqual([
      "claude-sonnet-5",
      "claude-sonnet-5",
      "claude-opus-5",
    ]);
    // Le modèle n'est pas une ligne du fil ; chaque tour affiche le sien, pas celui de la session.
    const html = renderToStaticMarkup(
      createElement(ChatThread, { items, ai: "Claude Code", model: "claude-haiku-4-5" }),
    );
    expect(html.match(/Sonnet 5/g)).toHaveLength(2);
    expect(html.match(/Opus 5/g)).toHaveLength(1);
    expect(html).not.toContain("Haiku");
    // Ancien historique (aucun modèle annoncé) : celui de la session.
    const old = buildThread([{ seq: 1, turn: 1, at: "", event: events[0]! }]);
    expect(groupTurns(old)[0]!.model).toBeUndefined();
  });

  it("montre le choix dans le composeur", () => {
    const html = renderToStaticMarkup(
      createElement(ChatModelMenu, {
        ai: "Claude Code",
        value: "sonnet",
        models: claude,
        onChange: () => {},
      }),
    );
    expect(html).toContain('aria-label="Modèle de Claude Code : Sonnet"');
    expect(html).toContain(">Sonnet<");
    const fallback = renderToStaticMarkup(
      createElement(ChatModelMenu, { ai: "Codex CLI", value: null, onChange: () => {} }),
    );
    expect(fallback).toContain(">Par défaut<");
  });
});
