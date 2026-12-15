import { describe, expect, it } from "vitest";
import { isAuthError } from "./ai";

describe("erreurs de connexion des IA", () => {
  it("reconnaît le type auth et les messages des CLI", () => {
    expect(isAuthError("auth", "")).toBe(true);
    expect(
      isAuthError(
        "other",
        "Failed to authenticate: OAuth session expired and could not be refreshed",
      ),
    ).toBe(true);
    expect(isAuthError(null, "Codex CLI n'est pas connecté : lancez « codex login »")).toBe(true);
    expect(isAuthError(null, "Invalid API key · Please run /login")).toBe(true);
    expect(isAuthError("quota", "Limite d'utilisation de l'abonnement atteinte.")).toBe(false);
    expect(isAuthError(null, "Claude Code s'est arrêté sans réponse.")).toBe(false);
  });
});
