/**
 * Réglages › Économie de tokens : options par défaut des conversations, pour les petits
 * abonnements. Chaque conversation peut couper son économie (interrupteur « Économie » du
 * composeur) pour obtenir une réponse complète.
 *
 * Règle : le code produit ne se dégrade jamais. Les options « hors code » ne valent que pour
 * les conversations sans dépôt ouvert (ou marquées « Hors code » dans le composeur).
 */
import type { TokenSaving } from "@/lib/types";
import { ErrorState, LoadingState } from "@/components/layout/EmptyState";
import { SettingRow } from "@/components/domain/Panels";
import { Badge } from "@/components/ui/Badge";
import { Callout } from "@/components/ui/Callout";
import { SectionLabel } from "@/components/ui/SectionLabel";
import { Switch } from "@/components/ui/Switch";
import {
  codeModeOption,
  noCodeSavingOptions,
  savingOptions,
  type SavingOption,
} from "@/lib/domain/tokens";
import { useAppSettings, useSaveAppSettings } from "@/lib/query/queries";
import { SectionTitle } from "./SectionTitle";

export function TokenSettings() {
  const settings = useAppSettings();
  const save = useSaveAppSettings();
  if (settings.isPending) return <LoadingState />;
  if (settings.isError) return <ErrorState error={settings.error} />;
  const current = settings.data.tokenSaving;
  const toggle = (key: keyof TokenSaving, on: boolean) =>
    save.mutate({ tokenSaving: { ...current, [key]: on } });

  const row = (option: SavingOption) => (
    <SettingRow
      key={option.key}
      title={
        <span className="flex items-center gap-2">
          {option.title}
          {option.experimental && <Badge tone="amber">Expérimental</Badge>}
          {option.ais && <span className="text-caption text-tx3">{option.ais}</span>}
        </span>
      }
      description={option.description}
      control={
        <Switch
          aria-label={option.title}
          checked={current[option.key]}
          disabled={save.isPending}
          onCheckedChange={(on) => toggle(option.key, on)}
        />
      }
    />
  );

  return (
    <div className="max-w-[780px]">
      <SectionTitle title="Économie de tokens">
        Pour tenir dans un abonnement à 20 € : ces options valent par défaut pour chaque
        conversation, et prennent effet au message suivant. Le code produit n'est jamais touché :
        elles visent la prose (études, résumés, discussions) et les échanges avec les plugins. Le
        bouton « Éco » du composeur coupe l'économie d'une conversation pour obtenir une réponse
        complète.
      </SectionTitle>

      <SectionLabel className="mt-6">Toutes les conversations</SectionLabel>
      <div className="mt-1">{savingOptions.map(row)}</div>

      <SectionLabel className="mt-6">Conversations hors code</SectionLabel>
      <p className="mt-1 text-caption leading-normal text-tx3">
        Une conversation est hors code tant qu'aucun dépôt ne lui est ouvert ; les conversations
        lancées par une action de plugin comptent comme du code. Le composeur permet de corriger («
        Code » ou « Hors code »).
      </p>
      <div className="mt-1">{noCodeSavingOptions.map(row)}</div>

      <SectionLabel className="mt-6">Expérimental</SectionLabel>
      <div className="mt-1">{row(codeModeOption)}</div>
      <Callout tone="info" className="mt-3">
        Le « Petit token » suit les articles « Code execution with MCP » (Anthropic) et « Code Mode
        » (Cloudflare) : l'IA ne voit plus la liste complète des outils en lecture seule, elle les
        cherche (<span className="mono">cadence__search_tools</span>) puis les enchaîne dans un
        script (<span className="mono">cadence__execute</span>). Le gain est net avec beaucoup
        d'outils ou de gros résultats à filtrer ; pour une seule lecture, il peut coûter un peu
        plus.
      </Callout>

      {save.isError && (
        <Callout tone="danger" className="mt-3">
          {save.error.message}
        </Callout>
      )}
    </div>
  );
}
