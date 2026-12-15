/**
 * Éléments visuels des sous-chats (maquette « Chat orchestrateur », A · Tableau) : puce d'IA,
 * carte du tableau « Sous-agents », carte « Délégué » du fil, compte rendu, demande d'accord
 * remontée, ligne de l'arbre des conversations. Aucune donnée lue ici.
 */
import type { ReactNode } from "react";
import { Icon } from "@/components/icons/Icon";
import { Markdown } from "@/components/domain/Markdown";
import { StatusDot, type DotTone } from "@/components/ui/StatusDot";
import { cn } from "@/lib/cn";
import { aiLabels } from "@/lib/domain/ai";
import {
  aiBadges,
  subchatStatus,
  subchatToneText,
  type SubchatReport,
  type SubchatTone,
} from "@/lib/domain/subchats";
import type { AiId, ApprovalDecision, ChatState } from "@/lib/types";

const dotTone: Record<SubchatTone, DotTone> = {
  blue: "blue",
  amber: "amber",
  green: "green",
  red: "red",
  neutral: "neutral",
};

const barTone: Record<SubchatTone, string> = {
  blue: "bg-blue",
  amber: "bg-amber",
  green: "bg-green",
  red: "bg-red",
  neutral: "bg-tx3",
};

/** Puce d'une IA : sigle (CC, CX…) ou nom complet, aux couleurs de l'IA. */
export function AiBadge({ ai, full = false }: { ai: AiId; full?: boolean }) {
  const badge = aiBadges[ai];
  return (
    <span
      title={aiLabels[ai].name}
      className={cn(
        "inline-flex shrink-0 items-center rounded-badge px-1.5 py-px text-micro font-semibold",
        badge.className,
      )}
    >
      {full ? aiLabels[ai].name : badge.short}
    </span>
  );
}

/** Pastille de l'état d'un sous-chat (animée tant qu'il travaille). */
export function SubchatDot({ state }: { state: ChatState }) {
  const { tone } = subchatStatus(state);
  return <StatusDot tone={dotTone[tone]} size={7} pulse={state === "running"} />;
}

export function SubchatStatusLabel({ state, className }: { state: ChatState; className?: string }) {
  const { label, tone } = subchatStatus(state);
  return (
    <span
      className={cn(
        "shrink-0 text-caption font-medium whitespace-nowrap",
        subchatToneText[tone],
        className,
      )}
    >
      {label}
    </span>
  );
}

/** Carte d'un sous-chat dans le tableau « Sous-agents » (352px). */
export function SubchatCard({
  title,
  ai,
  model,
  state,
  activity,
  where,
  tokens,
  time,
  progress,
  selected,
  onClick,
}: {
  title: string;
  ai: AiId;
  model: string | null;
  state: ChatState;
  /** Dernière activité (commande, fichier, demande). */
  activity: string | null;
  /** Branche, worktree ou « sans code ». */
  where: string;
  tokens: string;
  time: string;
  /** Avancement 0–100, `null` = inconnu (barre vide sauf fin). */
  progress: number | null;
  selected?: boolean;
  onClick?: () => void;
}) {
  const { tone } = subchatStatus(state);
  const width = progress ?? (state === "idle" ? 100 : 0);
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={cn(
        "flex w-full flex-col gap-2 rounded-card border bg-p2 p-3 text-left hover:border-line2",
        selected ? "border-clay" : "border-line",
      )}
    >
      <span className="flex w-full items-center gap-2">
        <AiBadge ai={ai} full />
        <span className="min-w-0 flex-1 truncate mono text-caption text-tx3">
          {model ?? "par défaut"}
        </span>
        <SubchatStatusLabel state={state} />
      </span>
      <span className="text-body-lg font-semibold">{title}</span>
      <span className="w-full truncate mono text-small text-tx2">{activity ?? "—"}</span>
      <span className="h-1 w-full rounded-[3px] bg-p4">
        <span
          className={cn(
            "block h-1 rounded-[3px] transition-[width]",
            barTone[tone],
            state === "running" && progress === null && "animate-pulse",
          )}
          style={{ width: `${state === "running" && progress === null ? 35 : width}%` }}
        />
      </span>
      <span className="flex w-full gap-3 text-tiny text-tx3">
        <span className="flex min-w-0 flex-1 items-center gap-1 truncate">
          <Icon name="branch" size={11} className="shrink-0" />
          <span className="truncate">{where}</span>
        </span>
        <span>{tokens}</span>
        <span>{time}</span>
      </span>
    </button>
  );
}

/** Carte « Délégué » dans le fil de l'orchestrateur : ouvre le sous-chat à côté. */
export function DelegatedCard({
  title,
  ai,
  state,
  selected,
  onClick,
}: {
  title: string;
  ai: AiId;
  /** `null` : sous-chat introuvable (supprimé). */
  state: ChatState | null;
  selected?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-tile border bg-panel px-[11px] py-[9px] text-left hover:border-line2 disabled:hover:border-line",
        selected ? "border-clay" : "border-line",
      )}
    >
      <span className="flex w-[66px] shrink-0 items-center gap-1.5 text-tiny text-tx3">
        <Icon name="delegate" size={13} />
        Délégué
      </span>
      <AiBadge ai={ai} />
      <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
      {state ? (
        <SubchatStatusLabel state={state} />
      ) : (
        <span className="text-caption text-tx3">supprimé</span>
      )}
    </button>
  );
}

/** Compte rendu d'un sous-chat reçu par l'orchestrateur (à la place d'une bulle). */
export function ReportCard({
  report,
  ai,
  onOpen,
  onLink,
}: {
  report: SubchatReport;
  ai?: AiId;
  onOpen?: () => void;
  onLink?: (href: string) => boolean;
}) {
  const failed = report.state !== "terminé";
  return (
    <div className="flex justify-end">
      <div
        className={cn(
          "w-full max-w-[620px] min-w-0 rounded-card border bg-p2 px-3.5 py-3",
          failed ? "border-amber-line" : "border-line2",
        )}
      >
        <div className="mb-2 flex items-center gap-2 text-caption">
          <Icon name="delegate" size={13} className="text-tx3" />
          <span className="text-tx3">Compte rendu</span>
          {ai && <AiBadge ai={ai} />}
          <span className="min-w-0 flex-1 truncate font-medium text-tx">{report.title}</span>
          <span className={failed ? "text-amber" : "text-green"}>{report.state}</span>
          {onOpen && (
            <button
              type="button"
              onClick={onOpen}
              className="rounded-control px-1.5 py-0.5 text-tx2 hover:bg-p3 hover:text-tx"
            >
              Ouvrir
            </button>
          )}
        </div>
        <div className="text-body-sm leading-[1.6] text-tx2">
          <Markdown source={report.body} onLink={onLink} />
        </div>
      </div>
    </div>
  );
}

/** Consigne de l'orchestrateur en tête d'un sous-chat. */
export function BriefCard({ task }: { task: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-tiny font-semibold tracking-[.05em] text-tx3 uppercase">
        Consigne de l'orchestrateur
      </span>
      <div className="rounded-tile border border-line bg-p2 px-3 py-2.5 text-body-sm leading-[1.55] whitespace-pre-wrap text-tx2">
        {task}
      </div>
    </div>
  );
}

/** Demande d'accord d'un sous-chat, remontée dans le tableau de l'orchestrateur. */
export function SubchatApproval({
  from,
  title,
  command,
  scope,
  busy,
  onDecide,
}: {
  /** Titre court du sous-chat. */
  from: string;
  title: string;
  /** Commande ou détail montré en mono. */
  command: string | null;
  scope: string | null;
  busy?: boolean;
  onDecide: (decision: ApprovalDecision) => void;
}) {
  return (
    <div className="flex flex-col gap-[7px] rounded-card border border-amber-line bg-amber-d px-3 py-[11px]">
      <div className="flex items-center gap-[7px]">
        <StatusDot tone="amber" size={7} />
        <span className="min-w-0 flex-1 truncate font-semibold text-amber">{title}</span>
        <span className="max-w-[45%] shrink-0 truncate text-tiny text-tx2">{from}</span>
      </div>
      {command && (
        <code className="rounded-[6px] bg-bg px-2 py-1.5 mono text-small wrap-anywhere">
          {command}
        </code>
      )}
      <div className="flex flex-wrap gap-1.5">
        <ApprovalButton primary disabled={busy} onClick={() => onDecide("allow")}>
          Autoriser
        </ApprovalButton>
        <ApprovalButton disabled={busy} onClick={() => onDecide("allow-session")}>
          {scope ? `Toujours (${scope})` : "Toujours pour ce sous-chat"}
        </ApprovalButton>
        <ApprovalButton muted disabled={busy} onClick={() => onDecide("deny")}>
          Refuser
        </ApprovalButton>
      </div>
    </div>
  );
}

function ApprovalButton({
  primary,
  muted,
  disabled,
  onClick,
  children,
}: {
  primary?: boolean;
  muted?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "h-7 rounded-control px-2.5 text-small disabled:opacity-50",
        primary
          ? "bg-clay px-3 font-semibold text-clay-ink hover:bg-clay-hover"
          : "border border-amber-line hover:bg-p2",
        muted ? "text-tx2" : !primary && "text-tx",
      )}
    >
      {children}
    </button>
  );
}

/** Ligne d'un sous-chat dans l'arbre de la colonne des conversations. */
export function SubchatTreeRow({
  title,
  ai,
  state,
  active,
  onClick,
}: {
  title: string;
  ai: AiId;
  state: ChatState;
  active?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex w-full items-center gap-[7px] rounded-control px-2 py-1.5 text-left text-small",
        active ? "bg-p3 text-tx" : "text-tx2 hover:bg-p2 hover:text-tx",
      )}
    >
      <SubchatDot state={state} />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <AiBadge ai={ai} />
    </button>
  );
}

/** Puce « Orchestrateur » de l'en-tête d'une conversation qui a des sous-chats. */
export function OrchestratorChip({ count }: { count: number }) {
  return (
    <span
      title={`Cette conversation pilote ${count} sous-chat${count > 1 ? "s" : ""}`}
      className="inline-flex h-[22px] items-center gap-1.5 rounded-badge border border-clay-line bg-clay-d px-2 font-sans text-caption font-normal tracking-normal whitespace-nowrap text-clay"
    >
      <Icon name="orchestrator" size={12} />
      Orchestrateur
    </span>
  );
}
