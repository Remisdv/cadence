/**
 * Pont entre le shell et l'iframe d'un plugin (plan § 3.3).
 *
 * - Un message n'est accepté que s'il vient de l'iframe que le shell a créée pour ce plugin
 *   (`event.source`) : l'identité du plugin vient de l'iframe, jamais du message.
 * - Les réponses partent vers cette fenêtre précise (`postMessage(msg, "*")`, origine opaque).
 * - `tools.call` vise les outils du plugin lui-même (nom sans préfixe) ; un nom préfixé
 *   `<dep>__<outil>` n'est accepté que si `<dep>` figure dans les `depends` du plugin, installé
 *   et activé : l'appel part au serveur de `<dep>`. Tout autre préfixe est refusé.
 * - `nav.go` accepte `plugin` : ouvre la vue d'un autre plugin installé et activé.
 *
 * Le pont ne touche ni au DOM ni à l'IPC : tout passe par `HostApi`, ce qui le rend testable
 * sans navigateur.
 *
 * Deux variantes de l'enveloppe sont comprises : celle du cœur (`{ cadence: 1, kind: "req" }`)
 * et celle du SDK publié `@cadence/plugin-sdk` (`published.ts`) ; chaque réponse part dans la
 * variante de la requête, les événements dans celle de la dernière poignée de main.
 */
import type {
  AiId,
  ConversationDetail,
  ConversationInfo,
  InstalledPluginView,
  PluginSettingsView,
  PluginToolResult,
} from "@/lib/types";
import { CommandError } from "@/lib/ipc/errors";
import { aiOrder } from "@/lib/domain/ai";
import {
  BridgeError,
  PROTOCOL_VERSION,
  asRequest,
  codeOfKind,
  type Envelope,
  type HelloResult,
  type SdkError,
} from "./protocol";
import { conversationHandlers } from "./conversations";
import {
  asPublishedRequest,
  publishedEvent,
  publishedHandlers,
  publishedResponse,
} from "./published";

/** Fenêtre de l'iframe (son `contentWindow`). */
/** Image collée dans un plugin et jointe à une action IA (base64, sans préfixe `data:`). */
export interface PastedImage {
  name: string | null;
  mime: string;
  data: string;
}

/** Au plus 10 images de 20 Mo (base64 ≈ 4/3 de la taille) par action. */
const MAX_IMAGES = 10;
const MAX_IMAGE_CHARS = Math.ceil((20 * 1024 * 1024 * 4) / 3) + 4;

/** `images` d'une demande d'action, validées (absentes = aucune). */
export function pastedImages(value: unknown): PastedImage[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value))
    throw new BridgeError("invalid_params", "« images » doit être une liste.");
  if (value.length > MAX_IMAGES)
    throw new BridgeError("invalid_params", `${MAX_IMAGES} images au plus par action.`);
  return value.map((raw) => {
    const image = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const { mime, data, name } = image;
    if (typeof mime !== "string" || !mime.startsWith("image/"))
      throw new BridgeError("invalid_params", "Chaque image doit avoir un type « image/… ».");
    if (typeof data !== "string" || data.length === 0)
      throw new BridgeError("invalid_params", "Image vide.");
    if (data.length > MAX_IMAGE_CHARS)
      throw new BridgeError("invalid_params", "L'image dépasse 20 Mo.");
    return { name: typeof name === "string" && name ? name : null, mime, data };
  });
}

export interface FrameTarget {
  postMessage(message: unknown, targetOrigin: string): void;
}

export type NotifyKind = "info" | "success" | "warning" | "error";

/** Ce que le pont lit d'un plugin installé. */
export type InstalledInfo = Pick<InstalledPluginView, "id" | "name" | "enabled" | "depends">;

/** Ce que l'hôte sait faire pour un plugin (déjà lié à ce plugin). */
export interface HostApi {
  call(tool: string, args: Record<string, unknown> | null): Promise<PluginToolResult>;
  /**
   * Outil d'un plugin dont celui-ci dépend (`depends`), déjà vérifié par le pont ; le back le
   * revérifie (`plugin_call` avec `caller`).
   */
  callDependency(
    plugin: string,
    tool: string,
    args: Record<string, unknown> | null,
  ): Promise<PluginToolResult>;
  /** Plugin installé, lu à jour ; `null` s'il ne l'est pas. */
  installedPlugin(id: string): Promise<InstalledInfo | null>;
  /** Vue de ce plugin, ou de `plugin` (autre plugin installé, vérifié par le pont). */
  navigate(view: string, params: Record<string, string>, plugin?: string): void;
  notify(message: string, kind: NotifyKind): void;
  openExternal(url: string): void;
  shortcut(key: string): void;
  settingsGet(): Promise<PluginSettingsView>;
  settingsSet(value: Record<string, unknown>): Promise<PluginSettingsView>;
  secretSet(id: string, value: string): Promise<void>;
  secretHas(id: string): Promise<boolean>;
  storageGet(key: string): unknown;
  storageSet(key: string, value: unknown): void;
  runAction(
    id: string,
    context: Record<string, unknown> | null,
    ai: string | null,
    images?: PastedImage[],
  ): Promise<{ runId: string; sessionId: string | null; mode: string }>;
  pickFiles(options: {
    title?: string;
    multiple: boolean;
    directory: boolean;
    filters: { name: string; extensions: string[] }[];
  }): Promise<string[]>;
  /** Dépôts suivis par le plugin (service `repos`). */
  reposList(): Promise<string[]>;
  /** Modifie la liste des dépôts suivis ; renvoie la nouvelle liste. */
  reposSet(update: (repos: string[]) => string[]): Promise<string[]>;
  /** Dépôt actif choisi dans la barre du plugin ; `null` quand le plugin n'en suit aucun. */
  reposSelection(): Promise<string | null>;
  /** Rend un dépôt actif : suivi (en tête des récents) et sélectionné ; renvoie la liste suivie. */
  reposSelect(repo: string): Promise<string[]>;
  /** Clone local de chaque dépôt suivi (`owner/nom` en minuscules → dossier), s'il existe. */
  reposLocalPaths(): Promise<Record<string, string>>;
  /** Clone au besoin et prépare le worktree de la tâche ; renvoie son chemin. */
  reposCheckout(repo: string, task: string | null): Promise<string>;
  /** État d'un outil externe ; `ensure` propose son installation s'il manque. */
  toolStatus(
    tool: string,
    ensure: boolean,
  ): Promise<{ installed: boolean; version: string | null; authenticated: boolean | null }>;
  /**
   * Conversations ouvertes par les actions du plugin ; avec `group` (id vu par lui), celles du
   * groupe, cachées comprises.
   */
  conversationsList(group: string | null): Promise<ConversationInfo[]>;
  /** Une conversation du plugin, sans sorties d'outils ; celle d'un autre plugin est introuvable. */
  conversationGet(id: string): Promise<ConversationDetail>;
  /** Ouvre la vue Chat sur une conversation du plugin (refusée si elle n'est pas à lui). */
  conversationOpen(id: string): Promise<void>;
}

export interface BridgeOptions {
  frame: FrameTarget;
  api: HostApi;
  /** Réponse à `hello`, lue au moment de la poignée de main (route et thème à jour). */
  hello: () => Omit<HelloResult, "methods">;
}

/** Message tel que reçu par `window.addEventListener("message")`. */
export interface IncomingMessage {
  source: unknown;
  data: unknown;
}

const TOOL_NAME = /^[a-z0-9_]{1,40}$/;
const PLUGIN_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Appel d'outil depuis l'iframe de `self`. Sans préfixe : outil du plugin. Préfixé
 * `<dep>__<outil>` : outil d'une dépendance déclarée, installée et activée. `refuse` rend
 * l'erreur de la variante pour un nom refusé (préfixe non autorisé, nom invalide).
 */
export async function callTool(
  api: HostApi,
  self: string,
  name: string,
  args: Record<string, unknown> | null,
  refuse: (reason: "prefixed" | "invalid") => BridgeError,
): Promise<PluginToolResult> {
  const sep = name.indexOf("__");
  if (sep < 0) {
    if (!TOOL_NAME.test(name)) throw refuse("invalid");
    return api.call(name, args);
  }
  const [dep, tool] = [name.slice(0, sep), name.slice(sep + 2)];
  const me = PLUGIN_ID.test(dep) && dep !== self ? await api.installedPlugin(self) : null;
  if (!me?.depends.includes(dep)) throw refuse("prefixed");
  if (!TOOL_NAME.test(tool)) throw refuse("invalid");
  const target = await api.installedPlugin(dep);
  if (!target)
    throw new BridgeError("unavailable", `Ce plugin nécessite « ${dep} » : installez-le d'abord.`);
  if (!target.enabled)
    throw new BridgeError("unavailable", `Le plugin « ${target.name} » est désactivé.`);
  return api.callDependency(dep, tool, args);
}

/**
 * Navigation demandée par l'iframe de `self` : `{ view, params, plugin? }`. Avec `plugin` (autre
 * que lui-même), la vue de ce plugin, qui doit être installé et activé.
 */
export async function navigateTo(api: HostApi, self: string, params: Record<string, unknown>) {
  const view = text(params, "view");
  const raw = object(params.params);
  const route = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(v)]));
  const plugin = params.plugin;
  if (plugin === undefined || plugin === null || plugin === self) {
    api.navigate(view, route);
    return null;
  }
  if (typeof plugin !== "string" || !PLUGIN_ID.test(plugin))
    throw new BridgeError("invalid_params", "« plugin » doit être un identifiant de plugin.");
  const target = await api.installedPlugin(plugin);
  if (!target) throw new BridgeError("not_found", `Le plugin « ${plugin} » n'est pas installé.`);
  if (!target.enabled)
    throw new BridgeError("unavailable", `Le plugin « ${target.name} » est désactivé.`);
  api.navigate(view, route, plugin);
  return null;
}

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function text(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value.trim())
    throw new BridgeError("invalid_params", `« ${key} » est obligatoire.`);
  return value;
}

/** Résultat d'outil tel que le SDK le rend : `structuredContent`, sinon le texte (JSON si possible). */
export function toolValue(result: PluginToolResult): unknown {
  if (result.structured !== null && result.structured !== undefined) return result.structured;
  try {
    return JSON.parse(result.text);
  } catch {
    return result.text;
  }
}

type Handler = (params: Record<string, unknown>) => unknown;

export function createBridge({ frame, api, hello }: BridgeOptions) {
  const self = () => hello().plugin.id;
  const handlers: Record<string, Handler> = {
    hello: () => ({ ...hello(), methods: Object.keys(handlers) }),
    "tools.call": async (params) => {
      const tool = text(params, "tool");
      const args = params.args === undefined || params.args === null ? null : object(params.args);
      const result = await callTool(api, self(), tool, args, (reason) =>
        reason === "prefixed"
          ? new BridgeError(
              "invalid_params",
              "Un plugin n'appelle que ses propres outils : donnez le nom sans préfixe.",
            )
          : new BridgeError("invalid_params", `« ${tool} » n'est pas un nom d'outil.`),
      );
      if (result.isError)
        throw new BridgeError("tool_error", result.text || "L'outil a échoué.", result.structured);
      return toolValue(result);
    },
    "nav.go": (params) => navigateTo(api, self(), params),
    "ui.notify": (params) => {
      const kinds: NotifyKind[] = ["info", "success", "warning", "error"];
      const kind = kinds.includes(params.kind as NotifyKind) ? (params.kind as NotifyKind) : "info";
      api.notify(text(params, "message"), kind);
      return null;
    },
    "ui.open": (params) => {
      const url = text(params, "url");
      if (!/^(https?:\/\/|mailto:)/i.test(url))
        throw new BridgeError("invalid_params", "Seuls les liens http(s) et mailto s'ouvrent.");
      api.openExternal(url);
      return null;
    },
    "ui.shortcut": (params) => {
      api.shortcut(text(params, "key"));
      return null;
    },
    "settings.get": () => api.settingsGet(),
    "settings.set": async (params) => {
      const current = await api.settingsGet();
      return api.settingsSet({ ...current.value, ...object(params.patch) });
    },
    "secrets.set": async (params) => {
      await api.secretSet(text(params, "id"), text(params, "value"));
      return null;
    },
    "secrets.has": (params) => api.secretHas(text(params, "id")),
    "actions.run": (params) => {
      const ai = typeof params.ai === "string" ? params.ai : null;
      if (ai && !aiOrder.includes(ai as AiId))
        throw new BridgeError("invalid_params", `IA « ${ai} » inconnue.`);
      const context =
        params.context === undefined || params.context === null ? null : object(params.context);
      return api.runAction(text(params, "id"), context, ai, pastedImages(params.images));
    },
    "storage.get": (params) => api.storageGet(text(params, "key")) ?? null,
    "storage.set": (params) => {
      api.storageSet(text(params, "key"), params.value ?? null);
      return null;
    },
    ...conversationHandlers(api),
  };

  const post = (message: Envelope) => frame.postMessage(message, "*");
  const published = publishedHandlers(api, hello);
  /** Variante parlée par l'iframe (fixée par sa dernière requête). */
  let dialect: "core" | "published" = "core";

  async function handlePublished(id: string, method: string, params: unknown) {
    dialect = "published";
    const handler = published[method];
    try {
      if (!handler)
        throw new BridgeError("method_not_found", `Méthode « ${method} » inconnue de cet hôte.`);
      const result = await handler(object(params));
      frame.postMessage(publishedResponse(id, { result }), "*");
    } catch (err) {
      frame.postMessage(publishedResponse(id, { error: toSdkError(err) }), "*");
    }
  }

  /** Traite un message ; `false` s'il ne vient pas de l'iframe de ce plugin. */
  async function handle(message: IncomingMessage): Promise<boolean> {
    if (message.source !== frame) return false;
    const publishedRequest = asPublishedRequest(message.data);
    if (publishedRequest) {
      await handlePublished(publishedRequest.id, publishedRequest.method, publishedRequest.params);
      return true;
    }
    const request = asRequest(message.data);
    if (!request) return true;
    dialect = "core";
    const handler = handlers[request.method];
    try {
      if (!handler)
        throw new BridgeError(
          "method_not_found",
          `Méthode « ${request.method} » inconnue de cet hôte.`,
        );
      const result = await handler(object(request.params));
      post({ cadence: PROTOCOL_VERSION, kind: "res", id: request.id, result: result ?? null });
    } catch (err) {
      post({ cadence: PROTOCOL_VERSION, kind: "res", id: request.id, error: toSdkError(err) });
    }
    return true;
  }

  /** Événement vers l'iframe (`route`, `theme`, événements du serveur du plugin). */
  function emit(event: string, data?: unknown) {
    if (dialect === "published") {
      const translated = publishedEvent(event, data);
      if (translated)
        frame.postMessage({ channel: "cadence", api: 1, kind: "event", ...translated }, "*");
      return;
    }
    post({ cadence: PROTOCOL_VERSION, kind: "evt", event, data });
  }

  return { handle, emit, methods: () => Object.keys(handlers) };
}

export type Bridge = ReturnType<typeof createBridge>;

function toSdkError(err: unknown): SdkError {
  if (err instanceof BridgeError) return { code: err.code, message: err.message, data: err.data };
  if (err instanceof CommandError) return { code: codeOfKind(err.kind), message: err.message };
  return { code: "internal", message: err instanceof Error ? err.message : String(err) };
}
