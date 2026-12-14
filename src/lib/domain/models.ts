/**
 * Modèles d'une IA de code dans le chat : libellés du sélecteur du composeur et nom court du
 * modèle effectivement utilisé, montré dans le fil. Les listes viennent de la CLI elle-même
 * (`chat_models`) : rien n'est figé ici.
 */
import type { AiModel, AiModels } from "@/lib/types";

/** Libellé de la puce : « Par défaut », le nom du modèle choisi, sinon sa valeur brute. */
export function modelChipLabel(models: AiModels | undefined, chosen: string | null): string {
  if (!chosen) return "Par défaut";
  return models?.models.find((m) => m.id === chosen)?.label ?? shortModel(chosen);
}

/** Précision de « Par défaut » : le modèle que la CLI prend sans choix, quand elle le dit. */
export function defaultModelHint(models: AiModels | undefined): string | null {
  return models?.models.find((m) => m.isDefault)?.label ?? null;
}

/**
 * Modèles groupés pour le menu : par fournisseur quand la liste en donne plusieurs (OpenCode :
 * `fournisseur/modèle`), sinon un seul groupe sans titre.
 */
export function modelGroups(models: AiModel[]): { title: string | null; models: AiModel[] }[] {
  const providers = new Set(models.map((m) => (m.id.includes("/") ? m.id.split("/")[0] : null)));
  if (providers.size <= 1 || providers.has(null)) return [{ title: null, models }];
  const groups = new Map<string, AiModel[]>();
  for (const m of models) {
    const provider = m.id.split("/")[0]!;
    groups.set(provider, [...(groups.get(provider) ?? []), m]);
  }
  return [...groups].map(([title, list]) => ({ title, models: list }));
}

/**
 * Nom court d'un modèle annoncé : `claude-opus-5` → `Opus 5`, `claude-haiku-4-5-20251001` →
 * `Haiku 4.5`, `claude-opus-5[1m]` → `Opus 5 (1M)`, `anthropic/claude-sonnet-5` → `Sonnet 5` ;
 * les autres (Codex, OpenCode) tels quels, sans fournisseur.
 */
export function shortModel(model: string): string {
  const bare = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d))?(?:-\d{8})?(\[1m\])?$/.exec(bare);
  if (!m) return bare;
  const name = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1);
  const version = m[3] ? `${name} ${m[2]}.${m[3]}` : `${name} ${m[2]}`;
  return m[4] ? `${version} (1M)` : version;
}
