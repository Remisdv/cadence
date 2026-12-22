/**
 * Hooks de données, un par intention métier. Les vues n'appellent jamais `call()` directement.
 */
import { useMemo } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { call } from "@/lib/ipc/transport";
import { buildThread } from "@/lib/domain/chat";
import { startLog, type ToolRunLog } from "@/lib/domain/tools";
import { activateRepo } from "@/lib/domain/repos";
import { imageTooBig, toBase64 } from "@/lib/domain/pasted";
import { useUiStore } from "@/stores/ui";
import type {
  AppSettings,
  ActionRunInput,
  ApprovalDecision,
  AppSettingsPatch,
  ChatPermissions,
  ChatDelegateInput,
  ChatSendInput,
  ChatSessionDetail,
  ChatSessionRow,
  ChatWork,
  QuestionAnswer,
  AuthProvider,
  AuthStatus,
  CliAgentInfo,
  InstalledPluginView,
  IssueCreateInput,
  IssueFilter,
  PrFilter,
  AiId,
  RepoCreateInput,
  ToolId,
  ToolRunResult,
  VersionCloseInput,
} from "@/lib/types";
import { keys } from "./keys";

/* ---------- App et préférences de la machine ---------- */

/** Écran de départ (onboarding de Cadence 2 terminé ?) et version de l'app. */
export const useAppStatus = () =>
  useQuery({ queryKey: keys.appStatus(), queryFn: () => call("app_status") });

export const useAppSettings = () =>
  useQuery({ queryKey: keys.appSettings(), queryFn: () => call("app_settings_get") });

export function useSaveAppSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: AppSettingsPatch) => call("app_settings_set", { patch }),
    onSuccess: (settings) => {
      qc.setQueryData(keys.appSettings(), settings);
      void qc.invalidateQueries({ queryKey: keys.appStatus() });
      void qc.invalidateQueries({ queryKey: keys.reposStatus() });
      // IA par défaut, IA ignorées, outils écartés : les demandeurs changent.
      void qc.invalidateQueries({ queryKey: keys.toolsReport() });
    },
  });
}

/**
 * Rend `repo` actif pour un plugin du service Dépôts : suivi (en tête des récents) et
 * sélectionné dans la barre, en une seule écriture.
 */
export function useActivatePluginRepo(plugin: string) {
  const save = useSaveAppSettings();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (repo: string) => {
      const settings =
        qc.getQueryData<AppSettings>(keys.appSettings()) ?? (await call("app_settings_get"));
      const tracked = activateRepo(settings.trackedRepos[plugin] ?? [], repo);
      return save.mutateAsync({
        trackedRepos: { [plugin]: tracked },
        repoSelection: { [plugin]: repo },
      });
    },
  });
}

/** Crée un dépôt GitHub (sans l'ouvrir comme « projet ») ; la liste du compte est rafraîchie. */
export function useCreateGithubRepo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: RepoCreateInput) => call("repos_create", { input }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["project", "repos"] }),
  });
}

/** Exporte la configuration dans `path` (fichier JSON choisi par l'utilisateur). */
export function useExportConfig() {
  return useMutation({ mutationFn: (path: string) => call("app_export_config", { path }) });
}

/* ---------- Service Dépôts GitHub ---------- */

/** Copie locale de chaque dépôt suivi : clonée par Cadence, désignée, ou pas encore clonée. */
export const useReposStatus = () =>
  useQuery({ queryKey: keys.reposStatus(), queryFn: () => call("repos_status") });

/** « Désigner un clone existant… » (`path` nul : revenir au clone de Cadence). */
export function useLinkRepoClone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { repo: string; path: string | null }) => call("repos_link", input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.reposStatus() });
      void qc.invalidateQueries({ queryKey: keys.appSettings() });
    },
  });
}

/* ---------- Registre d'outils ---------- */

/** Outils de la machine (détection en cache côté Rust ; « Revérifier » = `useRecheckTools`). */
export const useTools = () =>
  useQuery({
    queryKey: keys.toolsReport(),
    queryFn: () => call("tools_list", { refresh: false }),
    staleTime: 60_000,
  });

/** Relance toute la détection (« Revérifier », « Relancer la détection »). */
export function useRecheckTools() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => call("tools_list", { refresh: true }),
    onSuccess: (report) => qc.setQueryData(keys.toolsReport(), report),
  });
}

/** Journal en direct de la dernière installation ou connexion de l'outil. */
export const useToolRun = (tool: ToolId) =>
  useQuery<ToolRunLog | null>({
    queryKey: keys.toolRun(tool),
    queryFn: () => null,
    enabled: false,
    staleTime: Infinity,
    initialData: null,
  });

function useToolRunMutation<A extends { tool: ToolId; command: string }>(
  kind: "install" | "login",
  run: (args: A) => Promise<ToolRunResult>,
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: run,
    onMutate: ({ tool, command }) => {
      qc.setQueryData<ToolRunLog>(keys.toolRun(tool), (prev) => startLog(kind, command, prev));
    },
    onSettled: (result, error, { tool }) => {
      // Le résultat est aussi poussé par `tool://install` ; une erreur de lancement, non.
      if (error)
        qc.setQueryData<ToolRunLog>(keys.toolRun(tool), (prev) =>
          prev ? { ...prev, running: false } : prev,
        );
      else if (result)
        qc.setQueryData<ToolRunLog>(keys.toolRun(tool), (prev) =>
          prev ? { ...prev, running: false, result } : prev,
        );
      void qc.invalidateQueries({ queryKey: keys.toolsReport() });
      void qc.invalidateQueries({ queryKey: keys.auth });
    },
  });
}

/** Lance une recette d'installation (`recipe` null = la première utilisable). */
export const useInstallTool = () =>
  useToolRunMutation(
    "install",
    ({ tool, recipe }: { tool: ToolId; recipe: string | null; command: string }) =>
      call("tool_install", { tool, recipe }),
  );

/** « Se connecter » : commande de connexion de l'outil. */
export const useLoginTool = () =>
  useToolRunMutation("login", ({ tool }: { tool: ToolId; command: string }) =>
    call("tool_login", { tool }),
  );

/** Répond à une invite de l'installation ou de la connexion en cours. */
export function useToolInput() {
  return useMutation({
    mutationFn: ({ tool, text }: { tool: ToolId; text: string }) =>
      call("tool_input", { tool, text }),
  });
}

export function useCancelTool() {
  return useMutation({ mutationFn: (tool: ToolId) => call("tool_cancel", { tool }) });
}

/** « Localiser le binaire… » ; `path` null = détection automatique. */
export function useSetToolPath() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tool, path }: { tool: ToolId; path: string | null }) =>
      call("tool_set_path", { tool, path }),
    onSuccess: (report) => {
      qc.setQueryData(keys.toolsReport(), report);
      void qc.invalidateQueries({ queryKey: keys.appSettings() });
    },
  });
}

/** Session de test d'une IA ; le résultat s'affiche dans sa carte. */
export function useTestAi() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ai: AiId) => call("ai_test", { ai }),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.toolsReport() }),
  });
}

/* ---------- Plugins installés ---------- */

/** Plugins installés, dans l'ordre du rail (catégories, puis ordre choisi). */
export const usePlugins = () =>
  useQuery({ queryKey: keys.pluginsInstalled(), queryFn: () => call("plugins_installed") });

/** Remplace un plugin dans la liste en cache, sans tout relire. */
function usePatchPlugin() {
  const qc = useQueryClient();
  return (plugin: InstalledPluginView) =>
    qc.setQueryData<InstalledPluginView[]>(keys.pluginsInstalled(), (prev) =>
      prev?.map((p) => (p.id === plugin.id ? plugin : p)),
    );
}

export function useSetPluginEnabled() {
  const patch = usePatchPlugin();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      call("plugins_set_enabled", { id, enabled }),
    onSuccess: patch,
    // Refus du back (un plugin actif en dépend, dépendance désactivée…) : montré partout.
    onError: (error) => useUiStore.getState().pushToast({ message: error.message, kind: "error" }),
  });
}

/** Nouvel ordre du rail : optimiste, la liste réordonnée revient du back. */
export function useReorderPlugins() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (order: string[]) => call("plugins_reorder", { order }),
    onMutate: (order) =>
      qc.setQueryData<InstalledPluginView[]>(keys.pluginsInstalled(), (prev) =>
        prev ? order.map((id) => prev.find((p) => p.id === id)!).filter(Boolean) : prev,
      ),
    onSuccess: (plugins) => qc.setQueryData(keys.pluginsInstalled(), plugins),
    onError: () => qc.invalidateQueries({ queryKey: keys.pluginsInstalled() }),
  });
}

/** Réglages globaux d'un plugin, avec son schéma. */
export const usePluginSettings = (plugin: string | null) =>
  useQuery({
    queryKey: keys.pluginSettings(plugin ?? ""),
    queryFn: () => call("plugin_settings_get", { plugin: plugin! }),
    enabled: plugin !== null,
  });

/** Enregistre si la valeur respecte le schéma ; les erreurs par champ reviennent dans `data`. */
export function useSavePluginSettings(plugin: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (value: Record<string, unknown>) => call("plugin_settings_set", { plugin, value }),
    onSuccess: (view) => {
      if (view.errors.length === 0) qc.setQueryData(keys.pluginSettings(plugin), view);
    },
  });
}

/** Le secret est-il au trousseau ? (sa valeur n'est jamais lue par le front). */
export const usePluginSecret = (plugin: string, secret: string) =>
  useQuery({
    queryKey: keys.pluginSecret(plugin, secret),
    queryFn: () => call("plugin_secret_has", { plugin, secret }),
  });

/** Écrit (`value`) ou supprime (`null`) un secret, puis relit l'état du plugin. */
export function useSetPluginSecret(plugin: string, secret: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (value: string | null) =>
      value === null
        ? call("plugin_secret_delete", { plugin, secret })
        : call("plugin_secret_set", { plugin, secret, value }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.pluginSecret(plugin, secret) });
      void qc.invalidateQueries({ queryKey: keys.pluginsInstalled() });
    },
  });
}

/** Installe une archive zip locale (ou un dossier de dev), puis relit le rail et les préférences. */
export function useInstallPlugin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (
      source: { kind: "zip"; path: string; sha256?: string } | { kind: "dev"; path: string },
    ) =>
      source.kind === "zip"
        ? call("plugin_install_zip", { path: source.path, sha256: source.sha256 ?? null })
        : call("plugin_install_dev", { path: source.path }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.plugins });
      void qc.invalidateQueries({ queryKey: keys.appSettings() });
    },
  });
}

/** Catalogue en ligne, comparé aux plugins installés. */
export const useCatalog = () =>
  useQuery({
    queryKey: keys.catalog(),
    queryFn: () => call("catalog_get", { refresh: false }),
    staleTime: 5 * 60_000,
  });

/** Relit le catalogue sur le réseau (« Actualiser »). */
export function useRefreshCatalog() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => call("catalog_get", { refresh: true }),
    onSuccess: (view) => qc.setQueryData(keys.catalog(), view),
  });
}

/** Installe ou met à jour un plugin du catalogue (progression par `plugin://install`). */
export function useInstallFromCatalog() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, update }: { id: string; update: boolean }) =>
      update ? call("plugin_update", { id }) : call("plugin_install", { id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.plugins }),
  });
}

/** Désinstalle un plugin ; ses secrets ne sont supprimés que si `deleteSecrets`. */
export function useUninstallPlugin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, deleteSecrets }: { id: string; deleteSecrets: boolean }) =>
      call("plugin_uninstall", { id, deleteSecrets }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.plugins });
      void qc.invalidateQueries({ queryKey: keys.appSettings() });
    },
  });
}

/** État des serveurs MCP des plugins (rafraîchi par `plugin://state`). */
export const usePluginStatus = () =>
  useQuery({ queryKey: keys.pluginStatus(), queryFn: () => call("plugin_status") });

/** Relance le serveur d'un plugin, même après un échec. */
export function useRestartPlugin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (plugin: string) => call("plugin_restart", { plugin }),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.pluginStatus() }),
  });
}

/* ---------- Chat du cœur ---------- */

/**
 * Conversations, la plus récemment active d'abord, cachées comprises (rangées dans un groupe,
 * un sprint) : la liste du chat les écarte (`globalConversations`), la recherche et l'alerte
 * « attend votre réponse » les voient.
 */
export const useChatSessions = () =>
  useQuery({ queryKey: keys.chatSessions(), queryFn: () => call("chat_sessions", { all: true }) });

/** Historique d'une conversation, tenu à jour par `chat://event` (useBackendEvents). */
export const useChatSession = (id: string | null) =>
  useQuery({
    queryKey: keys.chatSession(id ?? ""),
    queryFn: () => call("chat_session_get", { id: id! }),
    enabled: id !== null,
  });

/** Fil affichable d'une conversation, textes en cours de diffusion compris. */
export function useChatThread(id: string | null) {
  const detail = useChatSession(id);
  const drafts = useQuery<Record<string, string>>({
    queryKey: keys.chatDrafts(id ?? ""),
    queryFn: () => ({}),
    enabled: false,
    initialData: {},
  }).data;
  const items = useMemo(
    () => buildThread(detail.data?.events ?? [], drafts),
    [detail.data?.events, drafts],
  );
  return { ...detail, items };
}

/**
 * Fils de plusieurs conversations (sous-chats du tableau de l'orchestrateur), dans l'ordre des
 * ids ; tenus à jour par `chat://event` comme `useChatThread`.
 */
export function useChatThreads(ids: string[]) {
  const results = useQueries({
    queries: ids.map((id) => ({
      queryKey: keys.chatSession(id),
      queryFn: () => call("chat_session_get", { id }),
    })),
  });
  // Relu quand une des conversations change (événements ajoutés au cache).
  const stamp = results.map((r) => `${r.dataUpdatedAt}:${r.data?.events.length ?? -1}`).join("|");
  return useMemo(
    () => results.map((r) => buildThread(r.data?.events ?? [], {})),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stamp],
  );
}

/** Envoie un message ; sans `session`, ouvre une conversation (renvoie son id). */
export function useSendChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ChatSendInput) => call("chat_send", { input }),
    onSuccess: ({ session }) => {
      void qc.invalidateQueries({ queryKey: keys.chatSessions() });
      void qc.invalidateQueries({ queryKey: keys.chatSession(session) });
    },
  });
}

/** Lance un sous-chat d'une conversation (« Déléguer ») ; il apparaît sous son orchestrateur. */
export function useDelegateChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ChatDelegateInput) => call("chat_delegate", { input }),
    onSuccess: (row) => {
      void qc.invalidateQueries({ queryKey: keys.chatSessions() });
      void qc.invalidateQueries({ queryKey: keys.chatSession(row.id) });
    },
  });
}

/** Approbation d'une conversation désignée à l'appel (sous-chats, depuis leur orchestrateur). */
export function useApproveAnyChat() {
  return useMutation({
    mutationFn: ({
      session,
      request,
      decision,
    }: {
      session: string;
      request: string;
      decision: ApprovalDecision;
    }) => call("chat_approve", { session, request, decision }),
  });
}

/**
 * Modèles proposés pour une IA, découverts auprès de sa CLI (un nouveau modèle apparaît seul) ;
 * liste de repli avec une note si l'outil ne répond pas. `null` : rien à lire.
 */
export const useChatModels = (ai: AiId | null) =>
  useQuery({
    queryKey: keys.chatModels(ai ?? "claude-code"),
    queryFn: () => call("chat_models", { ai: ai! }),
    enabled: ai !== null,
    staleTime: 60 * 60 * 1000,
  });

/** « Actualiser la liste » du sélecteur de modèle : relit les modèles auprès de la CLI. */
export function useRefreshChatModels() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ai: AiId) => call("chat_models", { ai, refresh: true }),
    onSuccess: (models) => qc.setQueryData(keys.chatModels(models.ai), models),
  });
}

export function useInterruptChat() {
  return useMutation({ mutationFn: (session: string) => call("chat_interrupt", { session }) });
}

export function useApproveChat(session: string) {
  return useMutation({
    mutationFn: ({ request, decision }: { request: string; decision: ApprovalDecision }) =>
      call("chat_approve", { session, request, decision }),
  });
}

export function useAnswerChat(session: string) {
  return useMutation({
    mutationFn: ({ request, answers }: { request: string; answers: QuestionAnswer[] }) =>
      call("chat_answer", { session, request, answers }),
  });
}

/** Image collée ou glissée : écrite sur le disque, son chemin absolu se joint comme un fichier. */
export function useSaveImage() {
  return useMutation({
    mutationFn: async (file: File) => {
      const tooBig = imageTooBig(file);
      if (tooBig) throw new Error(tooBig);
      return call("attachment_save", {
        name: file.name || null,
        mime: file.type,
        data: await toBase64(file),
      });
    },
  });
}

/** Fichiers copiés dans le dossier d'une conversation (image collée dans une réponse). */
export function useAttachToChat(session: string) {
  return useMutation({
    mutationFn: (files: string[]) => call("chat_attach", { session, files }),
  });
}

/** Lance une action de plugin ; la conversation (ou l'exécution de fond) apparaît dans le chat. */
export function useRunAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ActionRunInput) => call("action_run", { input }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.chatSessions() }),
  });
}

export function useRenameChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      call("chat_session_rename", { id, title }),
    onSuccess: (row) => {
      void qc.invalidateQueries({ queryKey: keys.chatSessions() });
      void qc.invalidateQueries({ queryKey: keys.chatSession(row.id) });
    },
  });
}

/**
 * Dépôts d'une conversation (sélecteur du composeur). Affichés tout de suite ; l'IA les reçoit
 * (ou les perd) au tour suivant.
 */
export function useSetChatRepos() {
  const qc = useQueryClient();
  const patch = (session: string, repos: string[]) => {
    qc.setQueryData<ChatSessionDetail>(keys.chatSession(session), (prev) =>
      prev ? { ...prev, session: { ...prev.session, repos } } : prev,
    );
    qc.setQueryData<ChatSessionRow[]>(keys.chatSessions(), (prev) =>
      prev?.map((row) => (row.id === session ? { ...row, repos } : row)),
    );
  };
  return useMutation({
    mutationFn: ({ session, repos }: { session: string; repos: string[] }) =>
      call("chat_set_repos", { session, repos }),
    onMutate: ({ session, repos }) => {
      const before = qc.getQueryData<ChatSessionDetail>(keys.chatSession(session))?.session;
      patch(session, repos);
      return { before };
    },
    onError: (_, { session }, context) => {
      if (context?.before) patch(session, context.before.repos);
    },
    onSettled: (_, __, { session }) => {
      void qc.invalidateQueries({ queryKey: keys.chatSession(session) });
      void qc.invalidateQueries({ queryKey: keys.chatSessions() });
    },
  });
}

/**
 * Mode d'une conversation (Demander, Édition auto, Accès complet). Affiché tout de suite ; la
 * CLI le reçoit au tour suivant.
 */
export function useSetChatPermissions() {
  const qc = useQueryClient();
  const patch = (session: string, permissions: ChatPermissions) => {
    qc.setQueryData<ChatSessionDetail>(keys.chatSession(session), (prev) =>
      prev ? { ...prev, session: { ...prev.session, permissions } } : prev,
    );
    qc.setQueryData<ChatSessionRow[]>(keys.chatSessions(), (prev) =>
      prev?.map((row) => (row.id === session ? { ...row, permissions } : row)),
    );
  };
  return useMutation({
    mutationFn: ({ session, permissions }: { session: string; permissions: ChatPermissions }) =>
      call("chat_set_permissions", { session, permissions }),
    onMutate: ({ session, permissions }) => {
      const before = qc.getQueryData<ChatSessionDetail>(keys.chatSession(session))?.session;
      patch(session, permissions);
      return { before };
    },
    onError: (_, { session }, context) => {
      if (context?.before) patch(session, context.before.permissions);
    },
    onSettled: (_, __, { session }) => {
      void qc.invalidateQueries({ queryKey: keys.chatSession(session) });
      void qc.invalidateQueries({ queryKey: keys.chatSessions() });
    },
  });
}

/**
 * Économie de tokens d'une conversation (interrupteur « Économie ») et sa nature (« Code » /
 * « Hors code » / automatique). Affichées tout de suite ; la CLI les reçoit au tour suivant.
 */
export function useSetChatSaving() {
  const qc = useQueryClient();
  const patch = (session: string, economy: boolean, work: ChatWork) => {
    qc.setQueryData<ChatSessionDetail>(keys.chatSession(session), (prev) =>
      prev ? { ...prev, session: { ...prev.session, economy, work } } : prev,
    );
    qc.setQueryData<ChatSessionRow[]>(keys.chatSessions(), (prev) =>
      prev?.map((row) => (row.id === session ? { ...row, economy, work } : row)),
    );
  };
  return useMutation({
    mutationFn: ({
      session,
      economy,
      work,
    }: {
      session: string;
      economy: boolean;
      work: ChatWork;
    }) => call("chat_set_saving", { session, economy, work }),
    onMutate: ({ session, economy, work }) => {
      const before = qc.getQueryData<ChatSessionDetail>(keys.chatSession(session))?.session;
      patch(session, economy, work);
      return { before };
    },
    onError: (_, { session }, context) => {
      if (context?.before) patch(session, context.before.economy, context.before.work);
    },
    onSettled: (_, __, { session }) => {
      void qc.invalidateQueries({ queryKey: keys.chatSession(session) });
    },
  });
}

/**
 * Usage de l'abonnement chez le fournisseur (fenêtres de 5 h et de la semaine), relu toutes
 * les 2 min tant que le composeur est affiché. `null` : l'IA ne le dit pas (seul Claude Code
 * pour l'instant).
 */
export const useAiUsage = (ai: AiId | null) =>
  useQuery({
    queryKey: keys.aiUsage(ai ?? "claude-code"),
    queryFn: () => call("ai_usage", { ai: ai! }),
    enabled: ai === "claude-code",
    staleTime: 60 * 1000,
    refetchInterval: 2 * 60 * 1000,
  });

export function useDeleteChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => call("chat_session_delete", { id }),
    onSuccess: (_, id) => {
      qc.removeQueries({ queryKey: keys.chatSession(id) });
      void qc.invalidateQueries({ queryKey: keys.chatSessions() });
    },
  });
}

/* ---------- GitHub (Cadence 1, futur plugin gestion-projet) ---------- */

/* ---------- Auth & projet ---------- */

export const useAuthStatus = () =>
  useQuery({ queryKey: keys.auth, queryFn: () => call("auth_status") });

export const useStartDeviceFlow = () =>
  useMutation({ mutationFn: () => call("auth_start_device_flow") });

/** Connexion par le navigateur : Rust ouvre la page d'autorisation et attend le retour. */
export const useStartWebFlow = () => useMutation({ mutationFn: () => call("auth_start_web_flow") });

/** Met à jour une partie de `auth_status` dans le cache, sans refaire la détection. */
function usePatchAuth() {
  const qc = useQueryClient();
  return (patch: Partial<AuthStatus>) =>
    qc.setQueryData<AuthStatus>(keys.auth, (prev) => (prev ? { ...prev, ...patch } : prev));
}

export function useSetGithubToken() {
  const patch = usePatchAuth();
  return useMutation({
    mutationFn: (token: string) => call("auth_set_token", { token }),
    onSuccess: (github) => patch({ github }),
  });
}

/** Reprend la session de la CLI GitHub (`gh`). */
export function useSignInWithGhCli() {
  const patch = usePatchAuth();
  return useMutation({
    mutationFn: () => call("auth_use_gh_cli"),
    onSuccess: (github) => patch({ github }),
  });
}

export function useSignOut() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => call("auth_sign_out"),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.auth }),
  });
}

const cliPatch = (provider: CliProvider, info: CliAgentInfo): Partial<AuthStatus> =>
  provider === "codex" ? { codex: info } : { claudeCode: info };

export type CliProvider = Exclude<AuthProvider, "github">;

export function useTestCliAgent(provider: CliProvider) {
  const patch = usePatchAuth();
  return useMutation({
    mutationFn: () => call("cli_agent_test", { provider }),
    onSuccess: (info) => patch(cliPatch(provider, info)),
  });
}

export function useSetCliPath(provider: CliProvider) {
  const patch = usePatchAuth();
  return useMutation({
    mutationFn: (path: string) => call("cli_agent_set_path", { provider, path }),
    onSuccess: (info) => patch(cliPatch(provider, info)),
  });
}

export function useSetCliEnabled(provider: CliProvider) {
  const patch = usePatchAuth();
  return useMutation({
    mutationFn: (enabled: boolean) => call("cli_agent_set_enabled", { provider, enabled }),
    onSuccess: (info) => patch(cliPatch(provider, info)),
  });
}

export const useCurrentProject = (enabled = true) =>
  useQuery({ queryKey: keys.projectCurrent(), queryFn: () => call("project_current"), enabled });

export const useRepos = (query: string) =>
  useQuery({
    queryKey: keys.repos(query),
    queryFn: () => call("project_list_repos", { query }),
    placeholderData: (previous) => previous, // pas de clignotement pendant la frappe
  });

export function useOpenProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (repo: string) => call("project_open", { repo }),
    onSuccess: (project) => {
      qc.setQueryData(keys.projectCurrent(), project);
      void qc.invalidateQueries();
    },
  });
}

/** Comptes sous lesquels créer un dépôt (chargés à l'ouverture du formulaire). */
export const useRepoOwners = (enabled: boolean) =>
  useQuery({ queryKey: keys.projectOwners(), queryFn: () => call("project_owners"), enabled });

/** Crée un dépôt sur GitHub puis l'ouvre ; la liste des dépôts est rafraîchie. */
export function useCreateRepo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: RepoCreateInput) => call("project_create", { input }),
    onSuccess: (project) => {
      qc.setQueryData(keys.projectCurrent(), project);
      void qc.invalidateQueries();
    },
  });
}

/* ---------- Versions ---------- */

export const useVersions = () =>
  useQuery({ queryKey: keys.versionList(), queryFn: () => call("versions_list") });

export const useCurrentVersion = () =>
  useQuery({ queryKey: keys.versionCurrent(), queryFn: () => call("version_current") });

/**
 * Détail d'une version (sans titre : la version en cours) : rythme, issues reliées à leurs
 * PR, PR de la version. `live` : relit toutes les 60 s (cache côté Rust, ETag).
 */
export const useVersionDetail = (title: string | null = null, options: { live?: boolean } = {}) =>
  useQuery({
    queryKey: keys.versionDetail(title),
    queryFn: () => call("version_detail", { title }),
    refetchInterval: options.live ? 60_000 : false,
  });

export function useCloseVersion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: VersionCloseInput) => call("version_close", { input }),
    onSuccess: () => qc.invalidateQueries(),
  });
}

/* ---------- Issues ---------- */

/**
 * Issues du dépôt ouvert. `live` : relit toutes les 60 s (côté Rust, une requête
 * conditionnelle ETag : rien n'est relu ni décompté si rien n'a changé).
 */
export const useIssues = (filter: IssueFilter = {}, options: { live?: boolean } = {}) =>
  useQuery({
    queryKey: keys.issueList(filter),
    queryFn: () => call("issues_list", { filter }),
    refetchInterval: options.live ? 60_000 : false,
  });

export const useIssue = (number: number) =>
  useQuery({ queryKey: keys.issue(number), queryFn: () => call("issue_get", { number }) });

export function useCreateIssue() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: IssueCreateInput) => call("issue_create", { input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.issues });
      void qc.invalidateQueries({ queryKey: keys.versions });
    },
  });
}

/* ---------- Pull requests & revues ---------- */

/** PR ouvertes et récentes. `live` : relit toutes les 60 s (une requête GraphQL côté Rust). */
export const usePullRequests = (filter: PrFilter = {}, options: { live?: boolean } = {}) =>
  useQuery({
    queryKey: keys.prList(filter),
    queryFn: () => call("prs_list", { filter }),
    refetchInterval: options.live ? 60_000 : false,
  });

export const usePendingReviews = (options: { live?: boolean } = {}) =>
  useQuery({
    queryKey: keys.reviewsPending(),
    queryFn: () => call("reviews_pending"),
    refetchInterval: options.live ? 60_000 : false,
  });

/** PR, description et fichiers avec leurs patchs (écran de revue). */
export const usePrDetail = (number: number | null) =>
  useQuery({
    queryKey: keys.prDetail(number ?? 0),
    queryFn: () => call("pr_detail", { number: number! }),
    enabled: number !== null,
  });

/* ---------- Version de l'app et mise à jour automatique ---------- */

export {
  useAppUpdate,
  useAppVersion,
  useInstallUpdate,
  useRestartApp,
  useUpdateCheckOnLaunch,
} from "./updates";
