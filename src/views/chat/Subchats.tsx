/**
 * Orchestrateur du chat (maquette « Chat orchestrateur », A · Tableau) : le tableau
 * « Sous-agents » à droite (demandes d'accord remontées, une carte par sous-chat, totaux), le
 * sous-chat ouvert à côté du fil de l'orchestrateur, et la fenêtre « Déléguer ».
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Icon } from "@/components/icons/Icon";
import { ChatThread } from "@/components/domain/ChatThread";
import { ChatModeMenu } from "@/components/domain/ChatModeMenu";
import { ChatModelMenu } from "@/components/domain/ChatContextMenus";
import { AiBadge, BriefCard, SubchatApproval, SubchatCard } from "@/components/domain/Subchats";
import { Button } from "@/components/ui/Button";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
} from "@/components/ui/Dialog";
import { Field, Input, Textarea } from "@/components/ui/Field";
import { RadioCard, RadioCardGroup } from "@/components/ui/RadioCard";
import { Spinner } from "@/components/ui/Spinner";
import { Switch } from "@/components/ui/Switch";
import { cn } from "@/lib/cn";
import { aiLabels } from "@/lib/domain/ai";
import { formatDuration, type ChatItem } from "@/lib/domain/chat";
import { shortModel } from "@/lib/domain/models";
import {
  briefTask,
  lastActivity,
  MAX_RUNNING_SUBCHATS,
  openApprovals,
  subchatSummary,
  subCodeLabels,
} from "@/lib/domain/subchats";
import { conversationTokens, formatTokens } from "@/lib/domain/tokens";
import {
  useAnswerChat,
  useApproveAnyChat,
  useApproveChat,
  useChatModels,
  useChatThread,
  useDelegateChat,
  useInterruptChat,
  useRefreshChatModels,
  useSendChat,
} from "@/lib/query/queries";
import type { AiId, ChatPermissions, ChatSessionRow, SubCode } from "@/lib/types";

/** Durée de travail d'un sous-chat (tours terminés). */
function workTime(items: ChatItem[]): number {
  return items.reduce((sum, i) => sum + (i.kind === "turn" ? i.durationMs : 0), 0);
}

function costOf(items: ChatItem[]): number {
  return items.reduce((sum, i) => sum + (i.kind === "turn" ? (i.costUsd ?? 0) : 0), 0);
}

const euros = (usd: number) =>
  `${usd.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;

/** Où travaille un sous-chat (ligne ⎇ de sa carte). */
export function subchatWhere(row: ChatSessionRow): string {
  const code = row.delegation?.code ?? "own";
  if (code === "none" || row.repos.length === 0) return subCodeLabels.none.short;
  const repo = row.repos[0]!.split("/")[1] ?? row.repos[0]!;
  return `${subCodeLabels[code].short} · ${repo}${row.repos.length > 1 ? ` +${row.repos.length - 1}` : ""}`;
}

/** Tableau « Sous-agents » (352px) : demandes d'accord, cartes, totaux. */
export function SubchatBoard({
  rows,
  threads,
  selected,
  onSelect,
}: {
  rows: ChatSessionRow[];
  /** Fil de chaque sous-chat, dans l'ordre de `rows`. */
  threads: ChatItem[][];
  selected: string | null;
  onSelect: (id: string | null) => void;
}) {
  const approve = useApproveAnyChat();
  const totals = threads.reduce(
    (sum, items) => {
      const t = conversationTokens(items);
      return { tokens: sum.tokens + t.input + t.output, cost: sum.cost + costOf(items) };
    },
    { tokens: 0, cost: 0 },
  );
  const asks = rows.flatMap((row, i) =>
    openApprovals(threads[i] ?? []).map((approval) => ({ row, approval })),
  );
  return (
    <div className="flex min-h-0 grow flex-col">
      <div className="shrink-0 border-b border-line px-4 py-2 text-caption text-tx2">
        {subchatSummary(rows)}
      </div>
      <div className="flex min-h-0 grow flex-col gap-2.5 overflow-y-auto p-3.5">
        {asks.length > 0 && (
          <span className="text-caption font-medium text-amber">
            {asks.length} demande{asks.length > 1 ? "s" : ""} d'accord
          </span>
        )}
        {asks.map(({ row, approval }) => (
          <SubchatApproval
            key={approval.key}
            from={row.title}
            title={approval.title}
            command={approvalCommand(approval.detail)}
            scope={approval.scope}
            busy={approve.isPending}
            onDecide={(decision) =>
              approve.mutate({ session: row.id, request: approval.key, decision })
            }
          />
        ))}
        {approve.error && <p className="text-caption text-red">{approve.error.message}</p>}
        {rows.map((row, i) => {
          const items = threads[i] ?? [];
          const tokens = conversationTokens(items);
          const time = workTime(items);
          return (
            <SubchatCard
              key={row.id}
              title={row.title}
              ai={row.ai}
              model={row.model ? shortModel(row.model) : row.chosenModel}
              state={row.state}
              activity={lastActivity(items)}
              where={subchatWhere(row)}
              tokens={tokens.turns > 0 ? formatTokens(tokens.input + tokens.output) : "—"}
              time={time > 0 ? formatDuration(time) : "—"}
              progress={row.state === "idle" ? 100 : null}
              selected={row.id === selected}
              onClick={() => onSelect(row.id === selected ? null : row.id)}
            />
          );
        })}
      </div>
      <div className="flex gap-2.5 border-t border-line px-4 py-2.5 text-caption text-tx2">
        <span className="grow">{MAX_RUNNING_SUBCHATS} en parallèle au plus</span>
        <span>
          Total {formatTokens(totals.tokens)} tokens · {euros(totals.cost)}
        </span>
      </div>
    </div>
  );
}

/** Commande d'une demande d'accord (détail de la CLI), sinon rien. */
function approvalCommand(detail: unknown): string | null {
  if (detail && typeof detail === "object") {
    const d = detail as Record<string, unknown>;
    for (const key of ["command", "cmd", "path", "file_path"])
      if (typeof d[key] === "string") return d[key];
  }
  return typeof detail === "string" ? detail : null;
}

/** Sous-chat ouvert à côté du fil de l'orchestrateur. */
export function SubchatPane({
  row,
  onClose,
  onOpen,
  onLink,
}: {
  row: ChatSessionRow;
  onClose: () => void;
  /** Ouvrir le sous-chat en plein écran. */
  onOpen: () => void;
  onLink: (href: string) => boolean;
}) {
  const thread = useChatThread(row.id);
  const approve = useApproveChat(row.id);
  const answer = useAnswerChat(row.id);
  const send = useSendChat();
  const interrupt = useInterruptChat();
  const items = thread.items;
  const first = items.findIndex((i) => i.kind === "user");
  const brief = first >= 0 ? (items[first] as Extract<ChatItem, { kind: "user" }>).text : null;
  const rest = first >= 0 ? items.filter((_, i) => i !== first) : items;
  const tokens = conversationTokens(items);
  const running = row.state === "running" || row.state === "waiting-approval";
  const scroller = useRef<HTMLDivElement>(null);
  const tail = `${items.length}:${items.at(-1)?.kind === "assistant" ? (items.at(-1) as { text: string }).text.length : 0}`;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tail, row.id]);

  return (
    <section
      aria-label={`Sous-chat : ${row.title}`}
      className="flex min-w-0 flex-1 flex-col border-l border-line bg-bg"
    >
      <div className="flex h-[46px] shrink-0 items-center gap-[9px] border-b border-line px-3.5">
        <AiBadge ai={row.ai} />
        <span className="min-w-0 flex-1 truncate font-semibold">{row.title}</span>
        <Button variant="quiet" size="sm" icon="external" onClick={onOpen}>
          Ouvrir
        </Button>
        <Button variant="ghost" size="sm" onClick={onClose} aria-label="Fermer le sous-chat">
          Fermer ×
        </Button>
      </div>
      <div className="flex gap-3.5 border-b border-line px-3.5 py-2 mono text-caption text-tx2">
        <span className="truncate">
          {row.model ? shortModel(row.model) : (row.chosenModel ?? "modèle par défaut")}
        </span>
        <span className="flex min-w-0 items-center gap-1 truncate">
          <Icon name="branch" size={11} className="shrink-0" />
          {subchatWhere(row)}
        </span>
        <span className="shrink-0">
          {tokens.turns > 0 ? `${formatTokens(tokens.input + tokens.output)} tokens` : "—"}
        </span>
      </div>
      <div ref={scroller} className="flex min-h-0 grow flex-col gap-3 overflow-y-auto p-4">
        {thread.isPending ? (
          <span className="flex items-center gap-2 text-caption text-tx3">
            <Spinner size={12} /> Chargement…
          </span>
        ) : (
          <>
            {brief && <BriefCard task={briefTask(brief)} />}
            <ChatThread
              items={rest}
              ai={aiLabels[row.ai].name}
              aiId={row.ai}
              onResend={
                send.isPending
                  ? undefined
                  : (text) => send.mutate({ session: row.id, text, ai: null })
              }
              model={row.model}
              running={running}
              onApprove={(request, decision) => approve.mutate({ request, decision })}
              onAnswer={(request, answers) => answer.mutateAsync({ request, answers })}
              onLink={onLink}
            />
          </>
        )}
      </div>
      <PaneComposer
        running={running}
        sending={send.isPending}
        error={send.error?.message ?? approve.error?.message ?? interrupt.error?.message}
        onSend={(text) =>
          send.mutateAsync({ session: row.id, text, ai: null }).then(() => undefined)
        }
        onStop={() => interrupt.mutate(row.id)}
      />
    </section>
  );
}

/** Composeur réduit du sous-chat ouvert. */
function PaneComposer({
  running,
  sending,
  error,
  onSend,
  onStop,
}: {
  running: boolean;
  sending: boolean;
  error?: string;
  onSend: (text: string) => Promise<void>;
  onStop: () => void;
}) {
  const [text, setText] = useState("");
  const canSend = text.trim().length > 0 && !running && !sending;
  const submit = async () => {
    if (!canSend) return;
    const value = text;
    setText("");
    try {
      await onSend(value);
    } catch {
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
    <div className="shrink-0 px-3.5 pb-4">
      <div className="flex items-end gap-2 rounded-card border border-line2 bg-p2 p-2 pl-3">
        <textarea
          aria-label="Message pour ce sous-chat"
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Écrire à ce sous-chat (son compte rendu reviendra à l'orchestrateur)…"
          className="min-w-0 grow resize-none bg-transparent py-1 text-body-sm leading-[1.5] text-tx outline-none placeholder:text-tx3"
        />
        {running ? (
          <button
            type="button"
            onClick={onStop}
            aria-label="Arrêter le sous-chat"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-line2 bg-p3 text-tx hover:bg-p4"
          >
            <Icon name="stop" size={14} />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!canSend}
            aria-label="Envoyer au sous-chat"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-clay text-clay-ink hover:bg-clay-hover disabled:opacity-50"
          >
            <Icon name="send" size={15} />
          </button>
        )}
      </div>
      {error && <p className="mt-1.5 text-caption text-red">{error}</p>}
    </div>
  );
}

/** Fenêtre « Déléguer » : tâche, IA, modèle, approbations, code, compte rendu. */
export function DelegateDialog({
  parent,
  available,
  open,
  onClose,
  onLaunched,
}: {
  parent: ChatSessionRow;
  /** IA installées et prêtes. */
  available: AiId[];
  open: boolean;
  onClose: () => void;
  onLaunched: (row: ChatSessionRow) => void;
}) {
  const delegate = useDelegateChat();
  const hasRepos = parent.repos.length > 0;
  const [task, setTask] = useState("");
  const [title, setTitle] = useState("");
  const [ai, setAi] = useState<AiId>(parent.ai);
  /** `undefined` : celui de l'orchestrateur (même IA) ; `null` : « Par défaut ». */
  const [model, setModel] = useState<string | null | undefined>(undefined);
  const [permissions, setPermissions] = useState<ChatPermissions>(parent.permissions);
  const [code, setCode] = useState<SubCode>(hasRepos ? "own" : "none");
  const [report, setReport] = useState(true);
  const models = useChatModels(ai);
  const refresh = useRefreshChatModels();

  useEffect(() => {
    if (!open) return;
    setTask("");
    setTitle("");
    setAi(parent.ai);
    setModel(undefined);
    setPermissions(parent.permissions);
    setCode(parent.repos.length > 0 ? "own" : "none");
    setReport(true);
    delegate.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, parent.id]);

  const shownModel = model === undefined ? (ai === parent.ai ? parent.chosenModel : null) : model;
  const choices = available.includes(parent.ai) ? available : [parent.ai, ...available];
  const launch = async () => {
    if (!task.trim()) return;
    const row = await delegate.mutateAsync({
      parent: parent.id,
      task,
      ...(title.trim() ? { title: title.trim() } : {}),
      ai,
      ...(model !== undefined ? { model: model ?? "" } : {}),
      code,
      report,
      permissions,
    });
    onLaunched(row);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()} width={640}>
      <DialogHeader
        title="Déléguer à un sous-chat"
        icon="delegate"
        meta={`depuis « ${parent.title} »`}
      />
      <DialogBody className="max-h-[calc(100vh-180px)] overflow-y-auto">
        <Field
          label="Tâche"
          htmlFor="delegate-task"
          required
          hint="Le sous-chat ne voit pas cette conversation : donne-lui le but, les fichiers, les contraintes et quand s'arrêter."
        >
          <Textarea
            id="delegate-task"
            rows={4}
            autoFocus
            value={task}
            onChange={(e) => setTask(e.target.value)}
            placeholder="Ex. Ajoute la route GET /factures/:id.pdf, droits du client vérifiés, tests unitaires."
          />
        </Field>
        <Field
          label="Titre"
          htmlFor="delegate-title"
          hint="Facultatif : la première ligne de la tâche sinon."
        >
          <Input
            id="delegate-title"
            size="md"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="API : route PDF"
          />
        </Field>
        <div className="flex flex-col gap-1.5">
          <span className="text-body-sm font-medium text-tx2">IA</span>
          <div
            role="radiogroup"
            aria-label="IA du sous-chat"
            className="grid grid-cols-3 gap-[7px]"
          >
            {choices.map((choice) => (
              <button
                key={choice}
                type="button"
                role="radio"
                aria-checked={choice === ai}
                onClick={() => {
                  setAi(choice);
                  setModel(undefined);
                }}
                className={cn(
                  "flex h-10 items-center gap-2 rounded-field border px-2.5 text-left text-body-sm",
                  choice === ai
                    ? "border-clay-line bg-p3 font-semibold text-tx"
                    : "border-line bg-p2 text-tx2 hover:border-line2",
                )}
              >
                <AiBadge ai={choice} />
                <span className="truncate">{aiLabels[choice].name}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-body-sm font-medium text-tx2">Modèle</span>
          <ChatModelMenu
            ai={aiLabels[ai].name}
            value={shownModel}
            models={models.data}
            loading={models.isPending || refresh.isPending}
            onChange={setModel}
            onRefresh={() => refresh.mutate(ai)}
          />
          <span className="ml-3 text-body-sm font-medium text-tx2">Approbations</span>
          <ChatModeMenu value={permissions} onChange={setPermissions} running={false} />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-body-sm font-medium text-tx2">Code</span>
          <RadioCardGroup
            value={code}
            onValueChange={(v) => setCode(v as SubCode)}
            aria-label="Où travaille le sous-chat"
          >
            {(["own", "parent", "none"] as const).map((value) => (
              <RadioCard
                key={value}
                value={value}
                disabled={value !== "none" && !hasRepos}
                title={subCodeLabels[value].title}
                description={
                  value !== "none" && !hasRepos
                    ? "Aucun dépôt n'est ouvert à l'orchestrateur."
                    : value === "own"
                      ? `${subCodeLabels.own.detail} (${parent.repos.join(", ")})`
                      : subCodeLabels[value].detail
                }
              />
            ))}
          </RadioCardGroup>
        </div>
        <label className="flex cursor-pointer items-center gap-2.5 text-body-sm text-tx2">
          <Switch checked={report} onCheckedChange={setReport} aria-label="Renvoyer le résultat" />
          Renvoyer le résultat à l'orchestrateur quand le sous-chat a fini
        </label>
        {delegate.error && <p className="text-caption text-red">{delegate.error.message}</p>}
      </DialogBody>
      <DialogFooter>
        <span className="grow text-caption text-tx3">
          {MAX_RUNNING_SUBCHATS} sous-chats travaillent en même temps au plus.
        </span>
        <DialogClose asChild>
          <Button variant="ghost">Annuler</Button>
        </DialogClose>
        <Button
          variant="primary"
          icon="delegate"
          disabled={!task.trim() || delegate.isPending}
          onClick={() => void launch().catch(() => undefined)}
        >
          Lancer le sous-chat
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
