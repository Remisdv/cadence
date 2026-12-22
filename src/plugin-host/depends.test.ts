/**
 * Dépendances entre plugins, de bout en bout dans le mode mock : installation depuis le
 * catalogue (dépendances d'abord), garde-fous de désinstallation et de désactivation, appels
 * d'outils d'une dépendance et navigation vers un autre plugin depuis l'iframe (`hostApi` de
 * `host.ts` branchée sur les handlers mock, deux variantes du protocole).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// Les handlers mock lisent le scénario dans l'URL : une fenêtre minimale, posée avant les imports.
vi.hoisted(() => {
  Object.assign(globalThis, {
    window: { location: { search: "" }, setTimeout, clearTimeout },
  });
});

import { call } from "@/lib/ipc/transport";
import { mockInstallPlan, enableRefusal, missingDependency } from "@/lib/ipc/mock/plugins";
import { queryClient } from "@/lib/query/client";
import { useNavigation } from "@/stores/navigation";
import { createBridge } from "./bridge";
import { hostApi } from "./host";
import type { Envelope } from "./protocol";

function bridgeFor(plugin: string) {
  const sent: Envelope[] = [];
  const frame = { postMessage: (m: unknown) => sent.push(m as Envelope) };
  const bridge = createBridge({
    frame,
    api: hostApi({ id: plugin, name: plugin }),
    hello: () => ({
      api: 1,
      plugin: { id: plugin, version: "0.1.0" },
      route: { view: "espaces", params: {} },
      theme: {},
      locale: "fr-FR",
      host: { version: "0.5.0" },
    }),
  });
  let n = 0;
  const core = async (method: string, params: unknown) => {
    const id = `c${++n}`;
    await bridge.handle({ source: frame, data: { cadence: 1, kind: "req", id, method, params } });
    return sent.find((m) => (m as { id?: string }).id === id);
  };
  const published = async (method: string, params: unknown) => {
    const id = `p${++n}`;
    await bridge.handle({
      source: frame,
      data: { channel: "cadence", api: 1, kind: "request", id, method, params },
    });
    return sent.find((m) => (m as { id?: string }).id === id) as unknown;
  };
  return { core, published };
}

describe("ordre d'installation (miroir de depends::install_plan)", () => {
  const catalog = [
    { id: "developpement", name: "Développement", depends: ["gestion-projet", "outils-git"] },
    { id: "gestion-projet", name: "Gestion de projet", depends: ["socle"] },
    { id: "outils-git", name: "Outils Git", depends: ["socle"] },
    { id: "socle", name: "Socle", depends: [] },
    { id: "orphelin", name: "Orphelin", depends: ["absent"] },
    { id: "a", name: "A", depends: ["b"] },
    { id: "b", name: "B", depends: ["a"] },
  ];

  it("installe les dépendances manquantes d'abord, une fois chacune", () => {
    expect(mockInstallPlan(catalog, [], "developpement")).toEqual([
      "socle",
      "gestion-projet",
      "outils-git",
      "developpement",
    ]);
    expect(mockInstallPlan(catalog, ["gestion-projet"], "developpement")).toEqual([
      "socle",
      "outils-git",
      "developpement",
    ]);
    expect(() => mockInstallPlan(catalog, [], "orphelin")).toThrow(
      /« absent », absent du catalogue/,
    );
    expect(() => mockInstallPlan(catalog, [], "a")).toThrow(/a → b → a/);
  });

  it("refuse une archive sans ses dépendances et garde les dépendances actives", () => {
    const installed = [
      { id: "gestion-projet", name: "Gestion de projet", enabled: true, depends: [] },
      { id: "developpement", name: "Développement", enabled: true, depends: ["gestion-projet"] },
    ];
    expect(missingDependency(catalog, [], ["gestion-projet"])).toBe(
      "Ce plugin nécessite « Gestion de projet » : installez-le d'abord.",
    );
    expect(missingDependency(catalog, installed, ["gestion-projet"])).toBeNull();
    expect(enableRefusal(installed, "gestion-projet", false)).toBe(
      "« Développement » dépend de ce plugin : désactivez-le d'abord.",
    );
    expect(enableRefusal(installed, "developpement", false)).toBeNull();
  });
});

describe("plugin Développement en mode mock", () => {
  beforeEach(() => queryClient.clear());

  it("s'installe après Gestion de projet et protège sa dépendance", async () => {
    const catalog = await call("catalog_get", { refresh: false });
    const dev = catalog.plugins.find((p) => p.id === "developpement");
    expect(dev?.depends).toEqual(["gestion-projet"]);

    const installed = await call("plugin_install", { id: "developpement" });
    expect(installed.depends).toEqual(["gestion-projet"]);

    await expect(
      call("plugin_uninstall", { id: "gestion-projet", deleteSecrets: false }),
    ).rejects.toThrow("« Développement » dépend de ce plugin : désinstallez-le d'abord.");
    await expect(
      call("plugins_set_enabled", { id: "gestion-projet", enabled: false }),
    ).rejects.toThrow(/désactivez-le d'abord/);
  }, 10_000);

  it("appelle les outils de Gestion de projet depuis son iframe", async () => {
    const { core, published } = bridgeFor("developpement");
    const res = (await core("tools.call", { tool: "gestion-projet__issues_list" })) as {
      result: { issues: { number: number }[] };
    };
    expect(res.result.issues.length).toBeGreaterThan(0);
    expect(await published("tool.call", { tool: "gestion-projet__issues_list" })).toMatchObject({
      ok: true,
      result: { isError: false, structuredContent: { issues: expect.any(Array) } },
    });
    // Documents est installé mais n'est pas une dépendance : refusé comme avant.
    expect(await core("tools.call", { tool: "documents__search" })).toMatchObject({
      error: { code: "invalid_params" },
    });
    // Gestion de projet n'a pas Développement dans ses dépendances.
    expect(
      await bridgeFor("gestion-projet").core("tools.call", { tool: "developpement__x" }),
    ).toMatchObject({ error: { code: "invalid_params" } });
    // Le back (ici le mock) revérifie l'appelant.
    await expect(
      call("plugin_call", {
        plugin: "gestion-projet",
        tool: "issues_list",
        args: null,
        caller: "documents",
      }),
    ).rejects.toThrow(/ne dépend pas/);
  });

  it("ouvre une vue de Gestion de projet", async () => {
    const { core, published } = bridgeFor("developpement");
    await core("nav.go", { view: "issue", params: { number: 151 }, plugin: "gestion-projet" });
    expect(useNavigation.getState().view).toEqual({
      id: "plugin",
      plugin: "gestion-projet",
      view: "issue",
      params: { number: "151" },
    });
    await published("navigate", { view: "espaces" });
    expect(useNavigation.getState().view).toMatchObject({
      plugin: "developpement",
      view: "espaces",
    });
    expect(await published("navigate", { view: "x", plugin: "inconnu" })).toMatchObject({
      ok: false,
      error: { code: "not_found", message: "Le plugin « inconnu » n'est pas installé." },
    });
  });
});
