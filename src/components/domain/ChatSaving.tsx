/**
 * Économie de tokens dans le composeur du chat :
 * - `ChatSavingMenu` : interrupteur « Économie » de la conversation et sa nature (Code / Hors
 *   code / automatique) ; pris au tour suivant ;
 * - `UsagePill` : usage de l'abonnement chez le fournisseur (fenêtres de 5 h et de la semaine) ;
 * - `HeavyContextNotice` : propose une nouvelle conversation quand le contexte est lourd.
 */
import { Icon } from "@/components/icons/Icon";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/Menu";
import { cn } from "@/lib/cn";
import {
  chatWorkLabels,
  formatReset,
  formatTokens,
  usageTone,
  usageWindowLabel,
} from "@/lib/domain/tokens";
import type { ChatWork, ProviderUsage } from "@/lib/types";

const chipClass =
  "inline-flex h-[30px] max-w-[260px] shrink-0 items-center gap-1.5 rounded-control border border-line pr-[7px] pl-2 text-body-sm text-tx2 hover:border-line2 hover:text-tx disabled:opacity-50 disabled:hover:border-line";

const workOrder: ChatWork[] = ["auto", "code", "no-code"];

export interface ChatSavingMenuProps {
  economy: boolean;
  work: ChatWork;
  /** Nature déduite (dépôts ouverts, action) : ce que donne « Automatique ». */
  code: boolean;
  /** Options d'économie actives pour cette conversation. */
  active: number;
  onChange: (economy: boolean, work: ChatWork) => void;
  onSettings: () => void;
  disabled?: boolean;
}

export function ChatSavingMenu({
  economy,
  work,
  code,
  active,
  onChange,
  onSettings,
  disabled,
}: ChatSavingMenuProps) {
  const label = !economy ? "Éco coupée" : code ? "Éco" : "Éco · hors code";
  return (
    <Menu>
      <MenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          aria-label={`Économie de tokens : ${label}`}
          title={
            economy
              ? `${active} option${active > 1 ? "s" : ""} d'économie active${active > 1 ? "s" : ""} ; coupez-la pour une réponse complète`
              : "Économie coupée : réponses complètes"
          }
          className={chipClass}
        >
          <Icon
            name="layers"
            size={13}
            className={economy ? "shrink-0 text-green" : "shrink-0 text-tx3"}
          />
          <span className="truncate">{label}</span>
          <Icon name="chevronDown" size={13} className="shrink-0 text-tx3" />
        </button>
      </MenuTrigger>
      <MenuContent className="w-[320px]">
        <MenuLabel>Économie de tokens · au tour suivant</MenuLabel>
        <MenuCheckboxItem checked={economy} onCheckedChange={(on) => onChange(on, work)}>
          <span className="min-w-0">
            <span className="block text-body-sm text-tx">Économie active</span>
            <span className="block text-caption whitespace-normal text-tx3">
              Options des réglages. Coupée : réponses complètes.
            </span>
          </span>
        </MenuCheckboxItem>
        <MenuSeparator />
        <MenuLabel>Nature de la conversation</MenuLabel>
        <MenuRadioGroup value={work} onValueChange={(w) => onChange(economy, w as ChatWork)}>
          {workOrder.map((w) => (
            <MenuRadioItem key={w} value={w} className="h-auto items-start py-1.5">
              <span className="min-w-0">
                <span className="block text-body-sm text-tx">
                  {chatWorkLabels[w].label}
                  {w === "auto" && (
                    <span className="text-tx3"> · {code ? "code" : "hors code"}</span>
                  )}
                </span>
                <span className="block text-caption whitespace-normal text-tx3">
                  {chatWorkLabels[w].description}
                </span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onSelect={onSettings}>
          <Icon name="settings" size={13} />
          Réglages de l'économie…
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

const barTone = { green: "bg-green", amber: "bg-amber", red: "bg-red" } as const;
const textTone = { green: "text-tx2", amber: "text-amber", red: "text-red" } as const;

/** « 5 h 42 % · sem. 18 % », avec une jauge par fenêtre ; détail et remises à zéro au survol. */
export function UsagePill({ usage, ai }: { usage: ProviderUsage; ai: string }) {
  if (usage.windows.length === 0 && !usage.limited) return null;
  const details = usage.windows
    .map((w) => {
      const reset = formatReset(w.resetsAt);
      return `${usageWindowLabel(w)} : ${w.percent} %${reset ? `, remise à zéro ${reset}` : ""}`;
    })
    .join("\n");
  const title = `Usage de votre abonnement ${ai}\n${details}${usage.limited ? "\nLimite atteinte." : ""}`;
  return (
    <span
      role="status"
      title={title}
      aria-label={title.replace(/\n/g, " · ")}
      className={cn(
        "inline-flex h-[30px] shrink-0 items-center gap-2.5 rounded-control px-1.5 text-caption",
        usage.limited ? "text-red" : "text-tx3",
      )}
    >
      {usage.limited && usage.windows.length === 0 && "Limite atteinte"}
      {usage.windows.map((w) => {
        const tone = usage.limited && w.percent >= 100 ? "red" : usageTone(w.percent);
        return (
          <span key={`${w.kind}-${w.scope ?? ""}`} className="inline-flex items-center gap-1.5">
            <span>{usageWindowLabel(w)}</span>
            <span className="relative h-1.5 w-8 overflow-hidden rounded-full bg-p3">
              <span
                className={cn("absolute inset-y-0 left-0 rounded-full", barTone[tone])}
                style={{ width: `${Math.min(100, w.percent)}%` }}
              />
            </span>
            <span className={cn("mono", textTone[tone])}>{w.percent} %</span>
          </span>
        );
      })}
    </span>
  );
}

/** Contexte lourd : chaque message relit tout l'historique ; une nouvelle conversation coûte moins. */
export function HeavyContextNotice({ context, onNew }: { context: number; onNew: () => void }) {
  return (
    <div className="mb-2 flex items-center gap-2 text-caption text-amber" role="status">
      <Icon name="info" size={13} />
      <span className="min-w-0 grow">
        Conversation longue : chaque message relit environ {formatTokens(context)} tokens. Pour un
        nouveau sujet, une nouvelle conversation économise votre abonnement.
      </span>
      <button type="button" onClick={onNew} className="shrink-0 text-clay hover:text-clay-hover">
        Nouvelle conversation
      </button>
    </div>
  );
}
