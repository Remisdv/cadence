/**
 * Chat global (maquette V2-Chat.dc.html) : la colonne des conversations, l'en-tête avec la
 * puce de contexte, le fil, le composeur et le panneau de la session. Les réponses arrivent
 * par `chat://event` (useBackendEvents tient le cache à jour).
 *
 * Le composeur porte le mode de la conversation (Demander, Édition auto, Auto), mémorisé avec
 * elle ; l'en-tête, l'interrupteur « Commandes » (préférence gardée dans `stores/ui`).
 *
 * L'IA se choisit à la création de la conversation ; son modèle, à chaque message (à côté de
 * l'IA, « Par défaut » = celui de la CLI) : le dernier choix reste celui de la conversation, et
 * chaque tour du fil affiche le modèle qui l'a fait.
 *
 * Comme dans Claude Code, le composeur porte aussi le contexte : le plugin de la conversation
 * (sa catégorie dans la colonne, fixé à la création) et, pour un plugin du service Dépôts, les
 * dépôts ouverts à l'IA — par défaut le dépôt actif du plugin, plusieurs possibles, modifiables
 * en cours de conversation.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChatBar, SessionContext } from "@/components/layout/ChatBar";
import { Page } from "@/components/layout/Page";
import { Icon } from "@/components/icons/Icon";
import { cn } from "@/lib/cn";
import { ChatThread, type ChatThreadProps } from "@/components/domain/ChatThread";
import {
  BriefCard,
  DelegatedCard,
  OrchestratorChip,
  ReportCard,
} from "@/components/domain/Subchats";
import { DelegateDialog, SubchatBoard, SubchatPane } from "./Subchats";
import {
  briefTask,
  childrenOf,
  delegatedChildren,
  isBrief,
  isDelegation,
  parseReports,
} from "@/lib/domain/subchats";
import { ChatModeMenu } from "@/components/domain/ChatModeMenu";
import { ChatModelMenu, ChatPluginMenu, ChatReposMenu } from "@/components/domain/ChatContextMenus";
import { PluginTile } from "@/components/domain/PluginTile";
import { ChatSavingMenu, HeavyContextNotice, UsagePill } from "@/components/domain/ChatSaving";
import {
  activeSavings,
  conversationTokens,
  formatTokens,
  isCodeConversation,
  isHeavyContext,
} from "@/lib/domain/tokens";
import { Button } from "@/components/ui/Button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
} from "@/components/ui/Dialog";
import { Field, Input } from "@/components/ui/Field";
import { Switch } from "@/components/ui/Switch";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/Menu";
import { pickPaths } from "@/lib/platform";
import { baseName, imageFiles } from "@/lib/domain/pasted";
import { aiTileClass } from "@/components/domain/AiCard";
import { aiLabels, aiOrder } from "@/lib/domain/ai";
import { toolIcons, toolOfAi } from "@/lib/domain/tools";
import {
  chatRepoChoices,
  contextPlugin,
  defaultChatRepos,
  formatDuration,
  groupReturnLabel,
  localGroup,
  originPlugin,
  parseCadenceLink,
  usesRepos,
  type ChatItem,
} from "@/lib/domain/chat";
import { useFrames } from "@/plugin-host/FramePool";
import { defaultChatMode } from "@/lib/domain/chatModes";
import {
  useAiUsage,
  useAppSettings,
  useAppStatus,
  useAnswerChat,
  useAttachToChat,
  useSaveImage,
  useApproveChat,
  useChatModels,
  useChatSessions,
  useChatThread,
  useChatThreads,
  useDeleteChat,
  useInterruptChat,
  usePluginStatus,
  usePlugins,
  useRefreshChatModels,
  useRenameChat,
  useSendChat,
  useSetChatPermissions,
  useSetChatRepos,
  useSetChatSaving,
  useTools,
} from "@/lib/query/queries";
import type {
  AiId,
  ChatPermissions,
  ChatSessionRow,
  ChatWork,
  InstalledPluginView,
  QuestionAnswer,
} from "@/lib/types";
import { navigate, useNavigation } from "@/stores/navigation";
import { useUiStore } from "@/stores/ui";
import type { ViewProps } from "@/views/registry";

export default function ChatView({ view }: ViewProps<"chat">) {
  const sessionId = view.session ?? null;
  /** Nouvelle conversation ouverte depuis la barre d'un plugin (« + » de ses conversations). */
  const fromPlugin = sessionId ? null : (view.plugin ?? null);
  const replace = useNavigation((s) => s.replace);
  const settings = useAppSettings().data;
  const plugins = (usePlugins().data ?? []).filter((p) => p.enabled && p.status !== "invalid");
  const thread = useChatThread(sessionId);
  const session = sessionId ? thread.data?.session : undefined;
  const send = useSendChat();
  const interrupt = useInterruptChat();
  const approve = useApproveChat(sessionId ?? "");
  const answer = useAnswerChat(sessionId ?? "");
  const saveImage = useSaveImage();
  const attachToChat = useAttachToChat(sessionId ?? "");
  /** Image collée dans une réponse : copiée dans le dossier de la conversation, chemin pour l'IA. */
  const pasteImage = async (file: File) => {
    const saved = await saveImage.mutateAsync(file);
    const [path] = await attachToChat.mutateAsync([saved]);
    return path ?? saved;
  };
  const setPermissions = useSetChatPermissions();
  const [dialog, setDialog] = useState<"rename" | "delete" | "delegate" | null>(null);

  // Orchestrateur : sous-chats de la conversation, celui ouvert à côté du fil, panneau de droite.
  const allSessions = useChatSessions().data ?? [];
  const children = childrenOf(allSessions, session?.id);
  const childThreads = useChatThreads(children.map((c) => c.id));
  const parentRow = session?.parent ? allSessions.find((s) => s.id === session.parent) : undefined;
  const [openChild, setOpenChild] = useState<string | null>(null);
  const [panel, setPanel] = useState<"agents" | "session">("agents");
  useEffect(() => {
    setOpenChild(null);
    setPanel("agents");
  }, [sessionId]);
  const openRow = children.find((c) => c.id === openChild);
  const isOrchestrator = children.length > 0;
  const linked = delegatedChildren(sessionId ? thread.items : [], children);
  const renderTool: ChatThreadProps["renderTool"] = (item) => {
    if (!isDelegation(item) || item.status === "error") return null;
    const child = linked.get(item.key);
    const input = (item.input ?? {}) as { title?: string; task?: string; ai?: AiId };
    return (
      <DelegatedCard
        title={child?.title ?? input.title ?? input.task?.split("\n")[0] ?? "Sous-chat"}
        ai={child?.ai ?? input.ai ?? session?.ai ?? "claude-code"}
        state={child ? child.state : item.status === "running" ? "running" : null}
        selected={!!child && child.id === openChild}
        onClick={child ? () => setOpenChild(child.id === openChild ? null : child.id) : undefined}
      />
    );
  };
  const renderUser: ChatThreadProps["renderUser"] = (text) => {
    if (session?.parent && isBrief(text)) return <BriefCard task={briefTask(text)} />;
    const reports = parseReports(text);
    if (!reports) return null;
    return (
      <div className="flex flex-col gap-2">
        {reports.map((report) => {
          const child = children.find((c) => c.id === report.id);
          return (
            <ReportCard
              key={report.id}
              report={report}
              ai={child?.ai}
              onOpen={child ? () => setOpenChild(child.id) : undefined}
              onLink={onLink}
            />
          );
        })}
      </div>
    );
  };
  const showCommands = useUiStore((s) => s.showCommands);
  const setShowCommands = useUiStore((s) => s.setShowCommands);
  /** Mode choisi dans le composeur pour une nouvelle conversation (mémorisé ensuite avec elle). */
  const [pickedMode, setPickedMode] = useState<ChatPermissions>(defaultChatMode);
  const mode = session?.permissions ?? pickedMode;
  // Chaque nouvelle conversation repart en « Demander » (« Auto » ne se reporte pas d'office).
  useEffect(() => {
    if (sessionId !== null) setPickedMode(defaultChatMode);
  }, [sessionId]);
  const onMode = (next: ChatPermissions) => {
    if (sessionId) setPermissions.mutate({ session: sessionId, permissions: next });
    else setPickedMode(next);
  };

  /**
   * Plugin choisi dans le composeur pour une nouvelle conversation (`null` = Global) : celui de
   * la catégorie d'où on l'ouvre, sinon Global. Fixé ensuite (origine de la conversation).
   */
  const [pickedPlugin, setPickedPlugin] = useState<string | null>(fromPlugin);
  /** Dépôts choisis pour une nouvelle conversation ; `null` = ceux par défaut du plugin. */
  const [pickedRepos, setPickedRepos] = useState<string[] | null>(null);
  const setRepos = useSetChatRepos();
  useEffect(() => {
    if (sessionId !== null) return;
    setPickedPlugin(fromPlugin);
    setPickedRepos(null);
  }, [sessionId, fromPlugin]);
  const contextId = session ? contextPlugin(session.origin) : pickedPlugin;
  const contextView = plugins.find((p) => p.id === contextId);
  const repoChoices = chatRepoChoices(settings, contextId);
  const defaultRepos = usesRepos(contextView) ? defaultChatRepos(settings, contextId) : [];
  const repos = session ? session.repos : (pickedRepos ?? defaultRepos);
  const showRepos = usesRepos(contextView) || repos.length > 0;
  const onRepos = (next: string[]) => {
    if (sessionId) setRepos.mutate({ session: sessionId, repos: next });
    else setPickedRepos(next);
  };
  const onPlugin = (plugin: string | null) => {
    setPickedPlugin(plugin);
    setPickedRepos(null);
  };

  const tools = useTools().data;
  /** IA choisie dans le composeur pour une nouvelle conversation (fixée ensuite). */
  const [picked, setPicked] = useState<AiId | null>(null);
  const available = aiOrder.filter((id) => {
    const tool = tools?.tools.find((t) => t.id === toolOfAi[id]);
    return tool && tool.status !== "missing" && !tool.ignored;
  });
  const aiId = session?.ai ?? picked ?? settings?.defaultAi ?? available[0] ?? null;
  const ai = aiId ? aiLabels[aiId].name : null;

  /**
   * Modèle choisi dans le composeur (`null` = « Par défaut ») ; `undefined` tant qu'on n'y a
   * pas touché : celui de la conversation. Envoyé avec chaque message.
   */
  const [pickedModel, setPickedModel] = useState<string | null | undefined>(undefined);
  const previousSession = useRef(sessionId);
  useEffect(() => {
    // Une conversation qui vient d'être créée garde le choix fait avant son premier message.
    if (previousSession.current !== null || sessionId === null) setPickedModel(undefined);
    previousSession.current = sessionId;
  }, [sessionId]);
  const models = useChatModels(aiId);
  const refreshModels = useRefreshChatModels();
  const model = pickedModel !== undefined ? pickedModel : (session?.chosenModel ?? null);
  const onPickAi = (next: AiId) => {
    setPicked(next);
    setPickedModel(undefined);
  };
  const running = session?.state === "running" || session?.state === "waiting-approval";

  /** Économie de tokens choisie pour une nouvelle conversation (mémorisée ensuite avec elle). */
  const [pickedSaving, setPickedSaving] = useState<{ economy: boolean; work: ChatWork }>({
    economy: true,
    work: "auto",
  });
  useEffect(() => {
    if (sessionId !== null) setPickedSaving({ economy: true, work: "auto" });
  }, [sessionId]);
  const setSaving = useSetChatSaving();
  const economy = session?.economy ?? pickedSaving.economy;
  const work = session?.work ?? pickedSaving.work;
  const worktrees = sessionId ? (thread.data?.worktrees ?? []) : [];
  const isCode = isCodeConversation(work, repos, session?.origin ?? "user", worktrees);
  const tokenSaving = settings?.tokenSaving;
  const onSaving = (nextEconomy: boolean, nextWork: ChatWork) => {
    if (sessionId) setSaving.mutate({ session: sessionId, economy: nextEconomy, work: nextWork });
    else setPickedSaving({ economy: nextEconomy, work: nextWork });
  };
  const usage = useAiUsage(aiId).data;
  const tokens = conversationTokens(sessionId ? thread.items : []);
  const heavy =
    !!tokenSaving?.suggestNewChat &&
    economy &&
    !running &&
    isHeavyContext(tokens.context, tokens.window);
  const n = plugins.length;
  // Conversation de groupe (un sprint) : puce du groupe et retour à la vue du plugin.
  const groupPluginId = session ? originPlugin(session.origin) : null;
  const groupPlugin = plugins.find((p) => p.id === groupPluginId);
  const group = groupPluginId && session ? localGroup(groupPluginId, session.group) : null;

  const open = (id: string | null) => navigate(id ? { id: "chat", session: id } : { id: "chat" });
  const onSend = async (text: string, attachments: string[]) => {
    const { session: id } = await send.mutateAsync({
      session: sessionId,
      text,
      ai: sessionId ? null : aiId,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(sessionId ? {} : { permissions: pickedMode }),
      ...(!sessionId && pickedPlugin ? { plugin: pickedPlugin } : {}),
      ...(!sessionId && repos.length > 0 ? { repos } : {}),
      ...(sessionId ? {} : { economy: pickedSaving.economy, work: pickedSaving.work }),
      model: model ?? "",
    });
    if (id !== sessionId) replace({ id: "chat", session: id });
  };
  const onLink = (href: string) => {
    const link = parseCadenceLink(href);
    if (!link) return false;
    navigate({ id: "plugin", plugin: link.plugin, view: link.view, params: link.params });
    return true;
  };

  // Échap arrête le tour en cours.
  useEffect(() => {
    if (!running || !sessionId) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) interrupt.mutate(sessionId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, sessionId, interrupt]);

  return (
    <>
      <ChatBar
        active={sessionId ?? undefined}
        onSelect={open}
        onNew={() => open(null)}
        onNewIn={(plugin) => navigate(plugin ? { id: "chat", plugin } : { id: "chat" })}
      />
      <Page
        title={
          <span className="flex items-center gap-[9px]">
            <span className="truncate">{session?.title ?? "Nouvelle conversation"}</span>
            <ContextChip
              session={
                session ??
                (pickedPlugin ? { origin: `plugin:${pickedPlugin}`, state: "idle" } : undefined)
              }
              plugins={plugins}
            />
            {group && <GroupChip label={group.label} />}
            {isOrchestrator && <OrchestratorChip count={children.length} />}
            {parentRow && (
              <button
                type="button"
                onClick={() => open(parentRow.id)}
                title="Revenir à l'orchestrateur"
                className="inline-flex h-[22px] min-w-0 items-center gap-1.5 rounded-badge border border-line bg-p2 px-2 font-sans text-caption font-normal tracking-normal whitespace-nowrap text-tx2 hover:border-line2 hover:text-tx"
              >
                <Icon name="orchestrator" size={12} className="shrink-0 text-clay" />
                <span className="truncate">Sous-chat de « {parentRow.title} »</span>
              </button>
            )}
          </span>
        }
        subtitle={[
          group
            ? `Rattachée à ${group.label}`
            : contextView
              ? `Rangée dans ${contextView.name}`
              : "Chat global",
          ...(repos.length > 0
            ? [
                `${repos.length} dépôt${repos.length > 1 ? "s" : ""} ouvert${repos.length > 1 ? "s" : ""}`,
              ]
            : []),
          ai ?? "aucune IA choisie",
          n > 0
            ? `voit les outils des ${n} plugin${n > 1 ? "s" : ""} activé${n > 1 ? "s" : ""}`
            : "aucun plugin activé",
        ].join(" · ")}
        actions={
          <>
            {group && groupPlugin && (
              <Button
                variant="ghost"
                icon={/^sprint[:/]/.test(group.id) ? "sprint" : "layers"}
                onClick={() => navigate(returnRoute(groupPlugin))}
              >
                {groupReturnLabel(group, groupPlugin.name)}
              </Button>
            )}
            {session && (
              <label
                title="Afficher ou masquer les commandes shell, appels d'outils et fichiers modifiés"
                className="inline-flex h-8 cursor-pointer items-center gap-2 px-1 text-body-sm text-tx2"
              >
                <Switch
                  checked={showCommands}
                  onCheckedChange={setShowCommands}
                  aria-label="Afficher les commandes"
                />
                Commandes
              </label>
            )}
            {session && (
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    variant="ghost"
                    iconOnly
                    icon="more"
                    aria-label="Options de la conversation"
                  />
                </MenuTrigger>
                <MenuContent align="end">
                  <MenuItem onSelect={() => setDialog("rename")}>Renommer</MenuItem>
                  <MenuItem onSelect={() => setDialog("delete")}>Supprimer</MenuItem>
                </MenuContent>
              </Menu>
            )}
            <Button icon="plus" onClick={() => open(null)}>
              Nouvelle conversation
            </Button>
          </>
        }
        padding="none"
      >
        <div className="flex min-w-0 grow">
          <div className="flex min-w-0 flex-1 flex-col">
            <Thread
              key={sessionId ?? "nouvelle"}
              items={sessionId ? thread.items : []}
              loading={sessionId !== null && thread.isPending}
              error={thread.error?.message}
              ai={ai}
              aiId={aiId}
              model={session?.model}
              running={running}
              plugins={plugins}
              showCommands={showCommands}
              repos={repos}
              onApprove={(request, decision) => approve.mutate({ request, decision })}
              onAnswer={(request, answers) => answer.mutateAsync({ request, answers })}
              onPasteImage={pasteImage}
              onLink={onLink}
              renderTool={renderTool}
              renderUser={renderUser}
              onResend={send.isPending ? undefined : (text) => void onSend(text, [])}
            />
            <Composer
              delegate={
                session && !session.parent ? (
                  <button
                    type="button"
                    onClick={() => setDialog("delegate")}
                    title="Confier une tâche à un sous-chat qui travaille en parallèle (son IA, son worktree)"
                    className="inline-flex h-[30px] shrink-0 items-center gap-1.5 rounded-control border border-clay-line bg-clay-d px-2.5 text-body-sm font-medium text-clay hover:border-clay"
                  >
                    <Icon name="delegate" size={14} />
                    Déléguer
                  </button>
                ) : null
              }
              ai={aiId}
              choices={sessionId ? [] : available}
              onPick={onPickAi}
              modelMenu={
                aiId && ai ? (
                  <ChatModelMenu
                    ai={ai}
                    value={model}
                    models={models.data}
                    loading={models.isPending || refreshModels.isPending}
                    onChange={setPickedModel}
                    onRefresh={() => refreshModels.mutate(aiId)}
                  />
                ) : null
              }
              mode={mode}
              onMode={onMode}
              running={running}
              sending={send.isPending}
              error={
                send.error?.message ??
                interrupt.error?.message ??
                approve.error?.message ??
                answer.error?.message ??
                setPermissions.error?.message ??
                setRepos.error?.message ??
                setSaving.error?.message
              }
              onSend={onSend}
              onStop={() => sessionId && interrupt.mutate(sessionId)}
              saving={
                tokenSaving ? (
                  <ChatSavingMenu
                    economy={economy}
                    work={work}
                    code={isCodeConversation("auto", repos, session?.origin ?? "user", worktrees)}
                    active={activeSavings(tokenSaving, economy, isCode)}
                    onChange={onSaving}
                    onSettings={() => navigate({ id: "settings", section: "tokens" })}
                  />
                ) : null
              }
              usage={usage && ai ? <UsagePill usage={usage} ai={ai} /> : null}
              notice={
                heavy && tokens.context !== null ? (
                  <HeavyContextNotice context={tokens.context} onNew={() => open(null)} />
                ) : null
              }
              plugins={plugins}
              waitingReply={session?.state === "waiting-reply"}
              context={
                <>
                  <ChatPluginMenu
                    value={contextId}
                    plugins={plugins}
                    onChange={onPlugin}
                    locked={!!session}
                  />
                  {showRepos && (
                    <ChatReposMenu
                      value={repos}
                      own={repoChoices.own}
                      others={repoChoices.others}
                      pluginName={contextView?.name}
                      onChange={onRepos}
                      onManage={() => navigate({ id: "settings", section: "repos" })}
                    />
                  )}
                </>
              }
            />
          </div>
          {openRow && (
            <SubchatPane
              key={openRow.id}
              row={openRow}
              onClose={() => setOpenChild(null)}
              onOpen={() => open(openRow.id)}
              onLink={onLink}
            />
          )}
        </div>
        {isOrchestrator ? (
          <aside className="flex w-[352px] shrink-0 flex-col border-l border-line bg-panel">
            <div
              role="tablist"
              aria-label="Panneau"
              className="flex h-9 shrink-0 items-end gap-1 border-b border-line px-3"
            >
              {(
                [
                  ["agents", `Sous-agents · ${children.length}`],
                  ["session", "Session"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={panel === id}
                  onClick={() => setPanel(id)}
                  className={cn(
                    "-mb-px h-8 border-b-2 px-2 text-body-sm",
                    panel === id
                      ? "border-clay font-medium text-tx"
                      : "border-transparent text-tx3 hover:text-tx",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            {panel === "agents" ? (
              <SubchatBoard
                rows={children}
                threads={childThreads}
                selected={openChild}
                onSelect={setOpenChild}
              />
            ) : (
              <SessionPanel
                embedded
                session={session}
                ai={ai}
                items={sessionId ? thread.items : []}
                worktrees={sessionId ? (thread.data?.worktrees ?? []) : []}
                plugins={plugins}
              />
            )}
          </aside>
        ) : (
          <SessionPanel
            session={session}
            ai={ai}
            items={sessionId ? thread.items : []}
            worktrees={sessionId ? (thread.data?.worktrees ?? []) : []}
            plugins={plugins}
          />
        )}
      </Page>
      {session && (
        <>
          <RenameDialog
            session={session}
            open={dialog === "rename"}
            onClose={() => setDialog(null)}
          />
          <DeleteDialog
            session={session}
            open={dialog === "delete"}
            onClose={() => setDialog(null)}
            onDeleted={() => replace({ id: "chat" })}
          />
          {!session.parent && (
            <DelegateDialog
              parent={session}
              available={available}
              open={dialog === "delegate"}
              onClose={() => setDialog(null)}
              onLaunched={(row) => {
                setOpenChild(row.id);
                setPanel("agents");
              }}
            />
          )}
        </>
      )}
    </>
  );
}

/** Puce du groupe d'une conversation (« Sprint 3 · owner/name »). */
function GroupChip({ label }: { label: string }) {
  return (
    <span
      title="Conversation rattachée : absente de la liste du chat, visible depuis la vue du plugin"
      className="inline-flex h-[22px] min-w-0 items-center gap-1.5 rounded-md border border-line bg-p2 px-2 font-sans text-tiny font-normal tracking-normal whitespace-nowrap text-tx2"
    >
      <Icon name="sprint" size={12} />
      <span className="truncate">{label}</span>
    </span>
  );
}

/** Vue du plugin où revenir : la dernière ouverte (iframe gardée), sinon sa vue d'accueil. */
function returnRoute(plugin: InstalledPluginView) {
  const last = useFrames.getState().routes[plugin.id];
  const home = plugin.views.find((v) => v.home) ?? plugin.views.find((v) => !v.hidden);
  const view = last?.view || home?.id || "";
  return { id: "plugin" as const, plugin: plugin.id, view, params: last?.params ?? {} };
}

/** Puce de contexte : « Global · tous les plugins », ou le plugin d'où vient la conversation. */
export function ContextChip({
  session,
  plugins = [],
}: {
  session?: Pick<ChatSessionRow, "origin" | "state">;
  plugins?: InstalledPluginView[];
}) {
  return (
    <span className="inline-flex h-[22px] items-center gap-1.5 rounded-md border border-line bg-p2 pr-2 pl-1 font-sans text-tiny font-normal tracking-normal whitespace-nowrap text-tx2">
      <SessionContext
        session={{ origin: session?.origin ?? "user", state: "idle" }}
        plugins={plugins}
      />
    </span>
  );
}

function Thread({
  items,
  loading,
  error,
  ai,
  aiId,
  onResend,
  model,
  running,
  plugins,
  showCommands,
  repos,
  onApprove,
  onAnswer,
  onPasteImage,
  onLink,
  renderTool,
  renderUser,
}: {
  renderTool?: ChatThreadProps["renderTool"];
  renderUser?: ChatThreadProps["renderUser"];
  items: ChatItem[];
  loading: boolean;
  error?: string;
  ai: string | null;
  aiId: AiId | null;
  onResend?: (text: string) => void;
  model?: string | null;
  running: boolean;
  plugins: InstalledPluginView[];
  showCommands: boolean;
  /** Dépôts ouverts à l'IA (accueil d'une nouvelle conversation). */
  repos: string[];
  onApprove: (request: string, decision: "allow" | "allow-session" | "deny") => void;
  onAnswer: (request: string, answers: QuestionAnswer[]) => Promise<unknown>;
  onPasteImage: (file: File) => Promise<string>;
  onLink: (href: string) => boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const last = items.at(-1);
  const tail = last ? `${items.length}:${last.kind === "assistant" ? last.text.length : 0}` : "";
  // Suit la réponse, sauf si vous êtes remonté lire plus haut.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [tail, running]);

  return (
    <div
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      className="min-h-0 grow overflow-y-auto px-[30px] pt-[22px] pb-2"
    >
      <div className="mx-auto max-w-[780px]">
        {error ? (
          <p className="pt-16 text-center text-body-sm text-red">{error}</p>
        ) : loading ? null : items.length === 0 ? (
          <Welcome ai={ai} plugins={plugins} repos={repos} />
        ) : (
          <ChatThread
            items={items}
            ai={ai ?? "IA"}
            aiId={aiId}
            onResend={onResend}
            model={model}
            running={running}
            showCommands={showCommands}
            onApprove={onApprove}
            onAnswer={onAnswer}
            onPasteImage={onPasteImage}
            onLink={onLink}
            renderTool={renderTool}
            renderUser={renderUser}
          />
        )}
      </div>
    </div>
  );
}

function Welcome({
  ai,
  plugins,
  repos,
}: {
  ai: string | null;
  plugins: InstalledPluginView[];
  repos: string[];
}) {
  return (
    <div className="flex flex-col items-center gap-4 pt-16 text-center">
      <span className="inline-flex size-10 items-center justify-center rounded-tile bg-clay text-ink">
        <Icon name="sparkle" size={22} />
      </span>
      <h2 className="font-display text-title font-semibold">
        {ai ? `Discuter avec ${ai}` : "Choisissez une IA de code"}
      </h2>
      <p className="max-w-[520px] text-body-sm leading-[1.6] text-tx2">
        {repos.length > 0
          ? `Le chat voit les outils de tous les plugins activés. ${
              repos.length > 1 ? "Les dépôts choisis sont ouverts" : "Le dépôt choisi est ouvert"
            } à l'IA dans un worktree propre à cette conversation : vos clones ne sont pas touchés.`
          : "Le chat global voit les outils de tous les plugins activés. L'IA travaille dans un dossier neutre de Cadence, jamais dans un de vos dépôts."}
      </p>
      {repos.length > 0 && (
        <div className="flex flex-wrap justify-center gap-1.5">
          {repos.map((repo) => (
            <span
              key={repo}
              className="inline-flex h-[26px] items-center gap-1.5 rounded-control border border-line bg-p2 px-2 mono text-small text-tx2"
            >
              <Icon name="branch" size={12} className="text-green" />
              {repo}
            </span>
          ))}
        </div>
      )}
      {plugins.length > 0 && (
        <div className="flex flex-wrap justify-center gap-1.5">
          {plugins.map((p) => (
            <span
              key={p.id}
              className="inline-flex h-[26px] items-center gap-1.5 rounded-control border border-line bg-p2 pr-2 pl-1 text-caption text-tx2"
            >
              <PluginTile color={p.color} icon={p.railIcon} size={18} />
              {p.name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Tuile et nom d'une IA (puce du composeur). */
function AiChip({ ai }: { ai: AiId | null }) {
  return (
    <>
      <span
        className={`inline-flex size-[18px] shrink-0 items-center justify-center rounded-badge ${ai ? aiTileClass[ai] : "bg-p4 text-tx3"}`}
      >
        <Icon name={ai ? toolIcons[toolOfAi[ai]] : "sparkle"} size={11} />
      </span>
      {ai ? aiLabels[ai].name : "Aucune IA"}
    </>
  );
}

/** Composeur (V2-Chat) : Entrée envoie, Maj+Entrée va à la ligne ; Arrêter pendant un tour. */
function Composer({
  ai: aiId,
  choices,
  onPick,
  mode,
  onMode,
  running,
  sending,
  error,
  onSend,
  onStop,
  plugins,
  waitingReply = false,
  context,
  modelMenu,
  saving,
  usage,
  notice,
  delegate,
}: {
  /** Bouton « Déléguer » (conversation existante, pas un sous-chat). */
  delegate?: ReactNode;
  /** Économie de tokens de la conversation (après le mode). */
  saving?: ReactNode;
  /** Usage de l'abonnement chez le fournisseur (à droite, avant l'envoi). */
  usage?: ReactNode;
  /** Bandeau au-dessus du composeur (conversation longue). */
  notice?: ReactNode;
  /** Plugin et dépôts de la conversation (menus à droite de l'IA). */
  context?: ReactNode;
  /** Modèle de l'IA (menu juste après elle), modifiable à chaque message. */
  modelMenu?: ReactNode;
  ai: AiId | null;
  /** IA proposées pour une nouvelle conversation ; vide = IA fixée (conversation existante). */
  choices: AiId[];
  onPick: (ai: AiId) => void;
  /** Mode de la conversation ; un changement s'applique au tour suivant. */
  mode: ChatPermissions;
  onMode: (mode: ChatPermissions) => void;
  running: boolean;
  sending: boolean;
  error?: string;
  onSend: (text: string, attachments: string[]) => Promise<void>;
  onStop: () => void;
  /** Plugins activés : leurs skills sont proposés par le bouton Skills. */
  plugins: InstalledPluginView[];
  /** Le dernier tour s'est terminé sur une question : l'IA attend la réponse (N10). */
  waitingReply?: boolean;
}) {
  const [text, setText] = useState("");
  /** Fichiers joints (chemins absolus), copiés par Cadence dans le dossier de la conversation. */
  const [files, setFiles] = useState<string[]>([]);
  /** Aperçus des images collées ou glissées (chemin → URL locale). */
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const saveImage = useSaveImage();
  /** Images collées ou glissées : écrites sur le disque puis jointes comme des fichiers. */
  const addImages = async (images: File[]) => {
    setPasteError(null);
    for (const image of images) {
      try {
        const path = await saveImage.mutateAsync(image);
        setPreviews((current) => ({ ...current, [path]: URL.createObjectURL(image) }));
        setFiles((current) => [...new Set([...current, path])]);
      } catch (err) {
        setPasteError(err instanceof Error ? err.message : String(err));
      }
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const images = imageFiles(e.clipboardData);
    if (images.length === 0) return;
    e.preventDefault();
    void addImages(images);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setDragging(false);
    const images = imageFiles(e.dataTransfer);
    if (images.length === 0) return;
    e.preventDefault();
    void addImages(images);
  };
  const removeFile = (file: string) => {
    setFiles((current) => current.filter((f) => f !== file));
    const url = previews[file];
    if (url) URL.revokeObjectURL(url);
  };
  const withSkills = plugins.filter((p) => p.skills.length > 0);
  const attach = async () => {
    const picked = await pickPaths({
      title: "Joindre des fichiers",
      multiple: true,
      directory: false,
      filters: [],
    });
    setFiles((current) => [...new Set([...current, ...picked])]);
  };
  /** Insère en tête du message la demande d'utiliser un skill (comprise par les trois IA). */
  const useSkill = (plugin: InstalledPluginView, skill: string) => {
    setText((current) => `Utilise le skill « ${skill} » du plugin ${plugin.name}. ${current}`);
  };
  const area = useRef<HTMLTextAreaElement>(null);
  const ai = aiId ? aiLabels[aiId].name : null;
  const canSend = text.trim().length > 0 && !running && !sending && ai !== null;

  // Hauteur ajustée au texte, 8 lignes au plus.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 8 * 20 + 16)}px`;
  }, [text]);

  const submit = async () => {
    if (!canSend) return;
    const value = text;
    const joined = files;
    setText("");
    setFiles([]);
    try {
      await onSend(value, joined);
      setPreviews({});
    } catch {
      setFiles(joined);
      setText(value);
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div className="shrink-0 px-[30px] pt-3.5 pb-[18px]">
      <div className="mx-auto max-w-[780px]">
        {notice}
        {waitingReply && !running && (
          <div className="mb-2 flex items-center gap-2 text-caption text-clay" role="status">
            <Icon name="chat" size={13} />
            En attente de votre réponse : {ai ?? "l'IA"} a terminé son tour par une question.
          </div>
        )}
        <div
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer.types).includes("Files")) {
              e.preventDefault();
              setDragging(true);
            }
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={cn(
            "rounded-card border bg-panel",
            dragging
              ? "border-blue-line"
              : waitingReply && !running
                ? "border-clay-line"
                : "border-line2",
          )}
        >
          <label htmlFor="chat-input" className="sr-only">
            Message pour l'IA
          </label>
          <textarea
            id="chat-input"
            ref={area}
            rows={1}
            value={text}
            autoFocus
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            placeholder={
              waitingReply
                ? `Répondre à ${ai ?? "l'IA"}… (Entrée pour envoyer)`
                : `Écrire à ${ai ?? "l'IA"}… (Entrée pour envoyer, Maj+Entrée pour aller à la ligne)`
            }
            className="block w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-body leading-[1.55] text-tx outline-none placeholder:text-tx3"
          />
          {files.length > 0 && (
            <div className="flex flex-wrap items-end gap-1.5 px-3 pt-1">
              {files.map((file) =>
                previews[file] ? (
                  <span
                    key={file}
                    title={baseName(file)}
                    className="group relative inline-flex size-14 overflow-hidden rounded-control border border-line bg-p2"
                  >
                    <img
                      src={previews[file]}
                      alt={`Image jointe : ${baseName(file)}`}
                      className="size-full object-cover"
                    />
                    <button
                      type="button"
                      aria-label={`Retirer ${baseName(file)}`}
                      onClick={() => removeFile(file)}
                      className="absolute top-0.5 right-0.5 inline-flex size-4 items-center justify-center rounded-sm bg-bg/80 text-tx2 hover:text-tx"
                    >
                      <Icon name="close" size={10} />
                    </button>
                  </span>
                ) : (
                  <span
                    key={file}
                    title={file}
                    className="inline-flex h-6 max-w-[240px] items-center gap-1.5 rounded-badge border border-line bg-p2 pr-1 pl-2 text-caption text-tx2"
                  >
                    <Icon name="paperclip" size={11} className="shrink-0 text-tx3" />
                    <span className="truncate">{baseName(file)}</span>
                    <button
                      type="button"
                      aria-label={`Retirer ${baseName(file)}`}
                      onClick={() => removeFile(file)}
                      className="inline-flex size-4 items-center justify-center rounded-sm text-tx3 hover:bg-p3 hover:text-tx"
                    >
                      <Icon name="close" size={10} />
                    </button>
                  </span>
                ),
              )}
            </div>
          )}
          {pasteError && <p className="px-3.5 pt-1 text-caption text-red">{pasteError}</p>}
          <div className="flex min-w-0 items-end gap-2 px-2.5 py-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              {delegate}
              {choices.length > 1 ? (
                <Menu>
                  <MenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="Choisir l'IA de la conversation"
                      className="inline-flex h-[30px] items-center gap-[7px] rounded-control border border-line bg-p2 pr-[7px] pl-1.5 text-body-sm text-tx hover:border-line2"
                    >
                      <AiChip ai={aiId} />
                      <Icon name="chevronDown" size={13} className="text-tx3" />
                    </button>
                  </MenuTrigger>
                  <MenuContent>
                    {choices.map((choice) => (
                      <MenuItem key={choice} onSelect={() => onPick(choice)}>
                        <AiChip ai={choice} />
                        {choice === aiId && (
                          <Icon name="check" size={13} className="ml-auto text-clay" />
                        )}
                      </MenuItem>
                    ))}
                  </MenuContent>
                </Menu>
              ) : (
                <span className="inline-flex h-[30px] items-center gap-[7px] rounded-control border border-line bg-p2 pr-[9px] pl-1.5 text-body-sm text-tx">
                  <AiChip ai={aiId} />
                </span>
              )}
              {modelMenu}
              {context}
              <ChatModeMenu value={mode} onChange={onMode} running={running} />
              {saving}
              {withSkills.length > 0 && (
                <Menu>
                  <MenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="Skills des plugins"
                      className="inline-flex h-[30px] items-center gap-1.5 rounded-control border border-line px-2 text-body-sm text-tx2 hover:border-line2 hover:text-tx"
                    >
                      <Icon name="sparkle" size={13} />
                      Skills
                    </button>
                  </MenuTrigger>
                  <MenuContent
                    className="max-h-[360px] w-[320px] overflow-y-auto"
                    onCloseAutoFocus={(event) => {
                      // Après le choix d'un skill, on continue d'écrire le message.
                      event.preventDefault();
                      // Après la fermeture du menu (Radix rend le focus en fin de démontage).
                      setTimeout(() => {
                        const el = area.current;
                        if (!el) return;
                        el.focus();
                        el.setSelectionRange(el.value.length, el.value.length);
                      }, 30);
                    }}
                  >
                    {withSkills.map((plugin, i) => (
                      <div key={plugin.id}>
                        {i > 0 && <MenuSeparator />}
                        <MenuLabel>{plugin.name}</MenuLabel>
                        {plugin.skills.map((skill) => (
                          <MenuItem key={skill.name} onSelect={() => useSkill(plugin, skill.name)}>
                            <span className="min-w-0">
                              <span className="block truncate mono text-small text-tx">
                                {skill.name}
                              </span>
                              {skill.description && (
                                <span className="block truncate text-caption text-tx3">
                                  {skill.description}
                                </span>
                              )}
                            </span>
                          </MenuItem>
                        ))}
                      </div>
                    ))}
                  </MenuContent>
                </Menu>
              )}
              <button
                type="button"
                aria-label="Joindre un fichier"
                title="Joindre des fichiers (ou collez / glissez une image) : copiés dans le dossier de travail de la conversation"
                disabled={running}
                onClick={() => void attach()}
                className="inline-flex size-[30px] items-center justify-center rounded-control border border-line text-tx3 hover:border-line2 hover:text-tx disabled:opacity-50"
              >
                <Icon name="paperclip" size={15} />
              </button>
              {usage}
            </div>
            {running && (
              <span className="shrink-0 self-center text-caption text-tx3">Échap pour arrêter</span>
            )}
            {running ? (
              <button
                type="button"
                onClick={onStop}
                aria-label="Arrêter"
                title="Arrêter le tour (Échap)"
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-line2 bg-p3 text-tx hover:bg-p4"
              >
                <Icon name="stop" size={14} />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void submit()}
                disabled={!canSend}
                aria-label="Envoyer"
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-clay text-clay-ink hover:bg-clay-hover disabled:opacity-50"
              >
                <Icon name="send" size={15} />
              </button>
            )}
          </div>
        </div>
        {error && <p className="mt-2 text-caption text-red">{error}</p>}
      </div>
    </div>
  );
}

/** Panneau droit (290px) : la session, les outils visibles, l'accès aux dépôts. */
function SessionPanel({
  session,
  ai,
  items,
  worktrees,
  plugins,
  embedded = false,
}: {
  /** Dans le panneau de l'orchestrateur (onglet « Session ») : sans bordure ni largeur. */
  embedded?: boolean;
  session?: ChatSessionRow;
  ai: string | null;
  items: ChatItem[];
  /** Worktrees ouverts à la session (`cadence__repo_checkout`). */
  worktrees: string[];
  plugins: InstalledPluginView[];
}) {
  const status = usePluginStatus().data ?? [];
  const gateway = useAppStatus().data?.gateway ?? null;
  const duration = items.reduce((sum, i) => sum + (i.kind === "turn" ? i.durationMs : 0), 0);
  const cost = items.reduce((sum, i) => sum + (i.kind === "turn" ? (i.costUsd ?? 0) : 0), 0);
  const tokens = conversationTokens(items);
  const withTools = plugins.map((p) => ({
    plugin: p,
    tools: status.find((s) => s.plugin === p.id),
  }));
  const total = withTools.reduce((sum, { tools }) => sum + (tools?.tools ?? 0), 0);

  return (
    <aside
      className={cn(
        "flex flex-col gap-[18px] overflow-y-auto px-4 py-[18px]",
        embedded ? "min-h-0 grow" : "w-[290px] shrink-0 border-l border-line bg-panel",
      )}
    >
      <div>
        <PanelLabel>Session</PanelLabel>
        <div className="mt-2">
          <PanelRow
            label="IA"
            value={ai ? `${ai}${session?.model ? ` · ${session.model}` : ""}` : "—"}
          />
          <PanelRow label="Dossier" value={session ? `sessions/${session.id}/` : "—"} mono />
          <PanelRow
            label="Passerelle MCP"
            value={gateway ? gateway.replace(/^https?:\/\//, "").replace(/\/mcp$/, "") : "arrêtée"}
            mono
          />
          <PanelRow label="Durée" value={duration > 0 ? formatDuration(duration) : "—"} />
          <PanelRow
            label="Tokens"
            value={
              tokens.turns > 0
                ? `${formatTokens(tokens.input + tokens.output)} · ${tokens.turns} tour${tokens.turns > 1 ? "s" : ""}`
                : "—"
            }
          />
          {tokens.turns > 0 && (
            <PanelRow
              label="Entrée · sortie"
              value={`${formatTokens(tokens.input)} · ${formatTokens(tokens.output)}`}
            />
          )}
          {tokens.cached > 0 && <PanelRow label="Dont cache" value={formatTokens(tokens.cached)} />}
          {tokens.context !== null && (
            <PanelRow
              label="Contexte"
              value={
                tokens.window
                  ? `${formatTokens(tokens.context)} / ${formatTokens(tokens.window)}`
                  : formatTokens(tokens.context)
              }
            />
          )}
          <PanelRow label="Coût estimé" value={cost > 0 ? `${cost.toFixed(2)} $` : "—"} last />
        </div>
        <p className="mt-1.5 text-caption leading-[1.55] text-tx3">
          Dossier neutre de Cadence : l'IA n'est jamais lancée dans un de vos dépôts.
        </p>
      </div>
      <div>
        <div className="flex items-center">
          <PanelLabel>Outils visibles</PanelLabel>
          <div className="grow" />
          {total > 0 && <span className="mono text-tiny text-tx3">{total}</span>}
        </div>
        <div className="mt-1">
          {withTools.length === 0 && (
            <p className="py-[7px] text-caption text-tx3">
              Aucun plugin activé : seuls les outils de Cadence.
            </p>
          )}
          {withTools.map(({ plugin, tools }, i) => (
            <div
              key={plugin.id}
              className={
                i < withTools.length - 1
                  ? "flex items-center gap-[9px] border-b border-line py-[7px] text-body-sm"
                  : "flex items-center gap-[9px] py-[7px] text-body-sm"
              }
            >
              <PluginTile color={plugin.color} icon={plugin.railIcon} size={18} />
              <span className="grow text-tx2">{plugin.name}</span>
              <span className="mono text-tiny text-tx3">
                {/* `plugin_status` ne liste que les plugins qui ont un serveur. */}
                {!tools
                  ? "—"
                  : tools.state === "ready"
                    ? tools.tools
                    : tools.state === "failed"
                      ? "en échec"
                      : tools.state === "starting"
                        ? "démarre…"
                        : "au 1er appel"}
              </span>
            </div>
          ))}
        </div>
      </div>
      <div>
        <PanelLabel>Accès aux dépôts</PanelLabel>
        <div className="mt-2 rounded-field border border-line bg-p2 px-3 py-2.5">
          {worktrees.length === 0 ? (
            <div className="flex items-center gap-2 text-body-sm text-tx2">
              <Icon name="branch" size={14} />
              Aucun worktree ouvert
            </div>
          ) : (
            worktrees.map((path) => (
              <div
                key={path}
                title={path}
                className="flex min-w-0 items-center gap-2 py-0.5 text-body-sm text-tx2"
              >
                <Icon name="branch" size={14} className="shrink-0 text-green" />
                <span className="truncate mono text-small">{worktreeLabel(path)}</span>
              </div>
            ))
          )}
          <p className="mt-[5px] text-caption leading-[1.55] text-tx3">
            {worktrees.length === 0
              ? "Un skill qui modifie du code reçoit le worktree de sa tâche, pour sa session seulement."
              : "Ouvert à cette session seulement, jusqu'à la fermeture de Cadence."}
          </p>
        </div>
      </div>
    </aside>
  );
}

/** `owner/nom/tâche` d'un worktree (`…/repos/.worktrees/owner/nom/tâche`), sinon le dossier. */
function worktreeLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const at = parts.lastIndexOf(".worktrees");
  if (at >= 0 && parts.length - at > 3) return parts.slice(at + 1).join("/");
  return parts.slice(-2).join("/");
}

function PanelLabel({ children }: { children: string }) {
  return (
    <div className="text-micro font-semibold tracking-[0.09em] text-tx3 uppercase">{children}</div>
  );
}

function PanelRow({
  label,
  value,
  mono,
  last,
}: {
  label: string;
  value: string;
  mono?: boolean;
  last?: boolean;
}) {
  return (
    <div
      className={`flex justify-between gap-3 py-[7px] text-body-sm ${last ? "" : "border-b border-line"}`}
    >
      <span className="shrink-0 text-tx3">{label}</span>
      <span title={value} className={`min-w-0 truncate text-right text-tx2 ${mono ? "mono" : ""}`}>
        {value}
      </span>
    </div>
  );
}

function RenameDialog({
  session,
  open,
  onClose,
}: {
  session: ChatSessionRow;
  open: boolean;
  onClose: () => void;
}) {
  const rename = useRenameChat();
  const [title, setTitle] = useState(session.title);
  useEffect(() => {
    if (!open) return;
    setTitle(session.title);
    // Radix place le focus sur le premier bouton (Fermer) : on le rend au champ, texte sélectionné.
    const frame = requestAnimationFrame(() =>
      (document.getElementById("chat-title") as HTMLInputElement | null)?.select(),
    );
    return () => cancelAnimationFrame(frame);
  }, [open, session.title]);
  const save = () => rename.mutate({ id: session.id, title }, { onSuccess: onClose });
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} width={440}>
      <DialogHeader title="Renommer la conversation" icon="pen" />
      <DialogBody>
        <Field label="Titre" htmlFor="chat-title" error={rename.error?.message}>
          <Input
            id="chat-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && save()}
          />
        </Field>
      </DialogBody>
      <DialogFooter className="justify-end">
        <DialogClose asChild>
          <Button variant="ghost">Annuler</Button>
        </DialogClose>
        <Button variant="primary" onClick={save} disabled={!title.trim() || rename.isPending}>
          Renommer
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function DeleteDialog({
  session,
  open,
  onClose,
  onDeleted,
}: {
  session: ChatSessionRow;
  open: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const remove = useDeleteChat();
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} width={440}>
      <DialogHeader title="Supprimer la conversation ?" icon="warning" />
      <DialogBody>
        <p className="text-body-sm leading-[1.6] text-tx2">
          « {session.title} » et son historique seront supprimés de cet ordinateur, avec le dossier
          de travail de l'IA. Les données des plugins ne sont pas touchées.
        </p>
        {remove.error && <p className="text-caption text-red">{remove.error.message}</p>}
      </DialogBody>
      <DialogFooter className="justify-end">
        <DialogClose asChild>
          <Button variant="ghost">Annuler</Button>
        </DialogClose>
        <Button
          variant="danger"
          disabled={remove.isPending}
          onClick={() =>
            remove.mutate(session.id, {
              onSuccess: () => {
                onClose();
                onDeleted();
              },
            })
          }
        >
          Supprimer
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
