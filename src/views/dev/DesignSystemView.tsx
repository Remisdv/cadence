/**
 * Galerie de composants (dev) : chaque brique du design system rendue avec les données
 * des maquettes. Sert de référence visuelle et de banc d'essai avant d'assembler un écran.
 * Accès : palette ⌘K → « Galerie de composants », ou `?view=design-system`.
 */
import { useState, type ReactNode } from "react";
import { Page } from "@/components/layout/Page";
import { Icon, iconNames } from "@/components/icons/Icon";
import { Avatar } from "@/components/ui/Avatar";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Callout } from "@/components/ui/Callout";
import { Card, CardHeader } from "@/components/ui/Card";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/Dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/Field";
import { KeyValue } from "@/components/ui/KeyValue";
import { Kbd } from "@/components/ui/Kbd";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { RadioCard, RadioCardGroup, RadioOption } from "@/components/ui/RadioCard";
import { SectionLabel } from "@/components/ui/SectionLabel";
import { Spinner } from "@/components/ui/Spinner";
import { StatusDot } from "@/components/ui/StatusDot";
import { Switch, SwitchField } from "@/components/ui/Switch";
import { RailButton, RailCategory } from "@/components/layout/AppRail";
import {
  ContextBarHint,
  ContextBarItem,
  ContextBarSection,
  ContextBarSubItem,
  ContextBarSubItems,
  ConversationItem,
} from "@/components/layout/ContextBar";
import { ActivityItem, Em } from "@/components/domain/ActivityItem";
import { NeutralTile, PluginTile } from "@/components/domain/PluginTile";
import { SettingsForm } from "@/components/domain/SettingsForm";
import { mockAppSettings, mockPlugins, mockSettingsSchema } from "@/lib/ipc/mock/plugins";
import { mockToolsReport } from "@/lib/ipc/mock/tools";
import { MOCK_QUESTIONS, mockModels, mockUsage } from "@/lib/ipc/mock/chat";
import { AiCard } from "@/components/domain/AiCard";
import { CommandBox } from "@/components/domain/CommandBox";
import { ToolsTable } from "@/components/domain/ToolsTable";
import { TypeBadge, VersionBadge } from "@/components/domain/Badges";
import { Burndown } from "@/components/domain/Burndown";
import { DiffViewer, TextDiff } from "@/components/domain/Diff";
import { Markdown } from "@/components/domain/Markdown";
import { FilterChip, FilterInput, PillTabs } from "@/components/domain/Filters";
import {
  BranchRef,
  CiStatus,
  Diffstat,
  InlineMeta,
  IssueStateIcon,
  PrStateIcon,
} from "@/components/domain/Inline";
import { KanbanColumn } from "@/components/domain/IssueCard";
import { IssueLine } from "@/components/domain/IssueLine";
import {
  EmptyValue,
  FooterBar,
  Note,
  PropertyList,
  PropertyRow,
  SettingRow,
  TitledCard,
} from "@/components/domain/Panels";
import { SessionConsole } from "@/components/domain/SessionConsole";
import { ChatThread } from "@/components/domain/ChatThread";
import { ChatModeMenu } from "@/components/domain/ChatModeMenu";
import { ChatSavingMenu, HeavyContextNotice, UsagePill } from "@/components/domain/ChatSaving";
import {
  AiBadge,
  BriefCard,
  DelegatedCard,
  OrchestratorChip,
  ReportCard,
  SubchatApproval,
  SubchatCard,
  SubchatTreeRow,
} from "@/components/domain/Subchats";
import { ChatModelMenu } from "@/components/domain/ChatContextMenus";
import { ToastCard } from "@/components/ui/Toaster";
import { buildThread } from "@/lib/domain/chat";
import type { AiEvent, ChatPermissions } from "@/lib/types";
import { MeterList, StatCard, StatStrip } from "@/components/domain/Stats";
import { OnboardingSteps, PipelineStages, StepTimeline } from "@/components/domain/Steps";
import { issueTypes, statusOrder } from "@/lib/domain/issues";
import { currentVersion, issues } from "@/lib/ipc/mock/fixtures";

/** Machine des maquettes V2-Onboarding-AI / Tools (Git, gh manquant, Codex à connecter…). */
function ToolsGallery() {
  const report = mockToolsReport(mockAppSettings, mockPlugins);
  const tool = (id: string) => report.tools.find((t) => t.id === id)!;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid max-w-[940px] grid-cols-3 gap-4">
        {(["claude", "codex", "opencode", "agy", "copilot", "grok"] as const).map((id) => (
          <AiCard
            key={id}
            tool={tool(id)}
            node={tool("node")}
            platform={report.platform}
            isDefault={id === "claude"}
            onSetDefault={() => {}}
          />
        ))}
      </div>
      <CommandBox command="winget install --id GitHub.cli -e" className="max-w-[420px]" />
      <div className="max-w-[916px]">
        <ToolsTable
          tools={report.tools.filter((t) => t.requestedBy.length > 0)}
          plugins={mockPlugins}
          platform={report.platform}
        />
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-title-sm">{title}</h2>
      {children}
    </section>
  );
}

function Row({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={`flex flex-wrap items-center gap-2.5 ${className ?? ""}`}>{children}</div>;
}

const swatches = [
  ["bg", "bg-bg"],
  ["panel", "bg-panel"],
  ["p2", "bg-p2"],
  ["p3", "bg-p3"],
  ["p4", "bg-p4"],
  ["line", "bg-line"],
  ["line2", "bg-line2"],
  ["tx", "bg-tx"],
  ["tx2", "bg-tx2"],
  ["tx3", "bg-tx3"],
  ["clay", "bg-clay"],
  ["clay-d", "bg-clay-d"],
  ["green", "bg-green"],
  ["green-d", "bg-green-d"],
  ["blue", "bg-blue"],
  ["blue-d", "bg-blue-d"],
  ["purple", "bg-purple"],
  ["purple-d", "bg-purple-d"],
  ["amber", "bg-amber"],
  ["amber-d", "bg-amber-d"],
  ["red", "bg-red"],
  ["red-d", "bg-red-d"],
] as const;

export default function DesignSystemView() {
  const [switchOn, setSwitchOn] = useState(true);
  const [chatMode, setChatMode] = useState<ChatPermissions>("ask");
  const [chatModel, setChatModel] = useState<string | null>(null);
  const [next, setNext] = useState("0.1.3");
  const [carry, setCarry] = useState("move");
  const [tab, setTab] = useState("scope");
  const [dialogOpen, setDialogOpen] = useState(false);

  return (
    <Page
      title="Galerie de composants"
      subtitle="Design system Cadence — tokens et composants des maquettes"
      actions={
        <Button variant="primary" icon="plus" onClick={() => setDialogOpen(true)}>
          Ouvrir une modale
        </Button>
      }
    >
      <div className="flex max-w-[1180px] flex-col gap-8 pb-10">
        <Section title="Couleurs">
          <div className="grid grid-cols-11 gap-2">
            {swatches.map(([name, cls]) => (
              <div key={name} className="flex flex-col gap-1">
                <div className={`h-10 rounded-lg border border-line ${cls}`} />
                <span className="mono text-micro text-tx3">{name}</span>
              </div>
            ))}
          </div>
        </Section>

        <Section title="Typographie">
          <Card className="flex flex-col gap-2 p-4">
            <h1 className="text-display">Display 27 — Space Grotesk</h1>
            <h1 className="text-display-sm">Titre d'onboarding 24</h1>
            <h1 className="text-title">Titre de page 15</h1>
            <h3 className="text-body">Titre de carte 13</h3>
            <p className="text-body text-tx2">
              Corps 13 — IBM Plex Sans, tx2. Tout reste lisible sur github.com.
            </p>
            <p className="text-caption text-tx3">Légende 11.5 — tx3</p>
            <p className="mono text-tiny text-tx3">Mono 11 — #156 · feat/142-github-device-flow</p>
            <SectionLabel>Section label 10.5</SectionLabel>
          </Card>
        </Section>

        <Section title="Coque Cadence 2 : rail, barre contextuelle, tuiles">
          <div className="flex gap-3">
            <Card className="flex w-14 flex-col items-center gap-1 py-3">
              <RailButton label="Chat" detail="Chat global · tous les plugins" active>
                <Icon name="chat" size={19} />
              </RailButton>
              <RailCategory label="Projet" />
              <RailButton label="Gestion de projet" detail="Projet" dot="purple">
                <PluginTile color="blue" icon="board" />
              </RailButton>
              <RailCategory label="Études" />
              <RailButton label="Bibliographie" detail="Études · à configurer" dot="amber">
                <PluginTile color="purple" icon="bookmark" />
              </RailButton>
              <RailButton label="Catalogue de plugins">
                <Icon name="grid" size={18} />
              </RailButton>
            </Card>
            <Card className="flex w-[220px] flex-col gap-4 px-2.5 py-3">
              <ContextBarSection title="Pilotage">
                <ContextBarItem icon="sprint" label="Sprint en cours" />
                <ContextBarItem icon="issue" label="Issues" count={18} active />
                <ContextBarItem icon="review" label="Revues à faire" count={3} countTone="clay" />
              </ContextBarSection>
              <ContextBarSection title="Plugins">
                <ContextBarItem icon="grid" label="Plugins activés" />
                <ContextBarSubItems>
                  <ContextBarSubItem
                    leading={<PluginTile color="blue" icon="board" size={14} />}
                    label="Gestion de projet"
                  />
                  <ContextBarSubItem
                    leading={<PluginTile color="green" icon="library" size={14} />}
                    label="Documents"
                    active
                  />
                </ContextBarSubItems>
              </ContextBarSection>
              <ContextBarSection title="Conversations">
                <ConversationItem
                  title="Ma semaine, tous projets"
                  time="11:20"
                  active
                  context={
                    <>
                      <NeutralTile icon="chat" size={13} />
                      <span className="truncate">Global · tous les plugins</span>
                    </>
                  }
                />
                <ConversationItem
                  title="Préparer le sprint 0.1.3"
                  time="10:42"
                  context={
                    <>
                      <PluginTile color="blue" icon="board" size={13} />
                      <span className="truncate">Gestion de projet · desktop</span>
                    </>
                  }
                />
              </ContextBarSection>
              <ContextBarHint>
                Les conversations ouvertes depuis un plugin apparaissent aussi ici.
              </ContextBarHint>
            </Card>
            <div className="flex min-w-0 grow flex-col gap-3">
              <Card className="flex flex-wrap items-center gap-2.5 p-4">
                {mockPlugins.map((p) => (
                  <PluginTile key={p.id} color={p.color} icon={p.railIcon} />
                ))}
                {mockPlugins.map((p) => (
                  <PluginTile key={p.id} color={p.color} icon={p.railIcon} size={22} />
                ))}
                {mockPlugins.map((p) => (
                  <PluginTile key={p.id} color={p.color} icon={p.railIcon} size={18} />
                ))}
                <NeutralTile icon="chat" />
                <NeutralTile icon="settings" />
              </Card>
              <Card className="p-4">
                <SettingsForm
                  settings={{
                    plugin: "gestion-projet",
                    schema: mockSettingsSchema["gestion-projet"]!,
                    value: { sprintDays: 14, tagPrefix: "v", confirmMajorBump: true },
                    errors: [],
                  }}
                  errors={[{ field: "sprintDays", message: "Au plus 60." }]}
                  onSave={() => {}}
                />
              </Card>
            </div>
          </div>
        </Section>

        <Section title="Fil du chat : bulles, outils, commandes, approbation, erreur">
          <Card className="p-5">
            <ChatThread
              items={buildThread(
                sampleChat.map((event, i) => ({ seq: i + 1, turn: 1, at: "", event })),
                { "m2:0": "Je relance les tests après votre accord" },
              )}
              ai="Claude Code"
              model="claude-opus-5"
              running
              onApprove={() => {}}
            />
          </Card>
        </Section>

        <Section title="Chat : questions à choix de l'IA (en attente, puis répondue)">
          <Card className="p-5">
            <ChatThread
              items={buildThread(
                sampleQuestions.map((event, i) => ({ seq: i + 1, turn: 1, at: "", event })),
              )}
              ai="Claude Code"
              model="claude-opus-5"
              onAnswer={() => {}}
            />
          </Card>
        </Section>

        <Section title="Chat : modèle, mode de la conversation, économie de tokens, usage de l'abonnement, commandes masquées (résumé repliable)">
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <ChatModelMenu
                ai="Claude Code"
                value={chatModel}
                models={mockModels("claude-code")}
                onChange={setChatModel}
                onRefresh={() => {}}
              />
              <ChatModelMenu
                ai="OpenCode"
                value="openai/gpt-5.2"
                models={mockModels("opencode")}
                onChange={() => {}}
              />
              <ChatModeMenu value={chatMode} onChange={setChatMode} />
              <ChatModeMenu value="full" onChange={() => {}} running />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ChatSavingMenu
                economy
                work="auto"
                code={false}
                active={3}
                onChange={() => {}}
                onSettings={() => {}}
              />
              <ChatSavingMenu
                economy={false}
                work="code"
                code
                active={0}
                onChange={() => {}}
                onSettings={() => {}}
              />
              <UsagePill usage={mockUsage("claude-code")!} ai="Claude Code" />
              <UsagePill
                ai="Claude Code"
                usage={{
                  ai: "claude-code",
                  windows: [
                    { kind: "session", scope: null, percent: 100, resetsAt: null },
                    { kind: "weekly", scope: null, percent: 76, resetsAt: null },
                  ],
                  limited: true,
                  updatedAt: "",
                }}
              />
            </div>
            <HeavyContextNotice context={131_400} onNew={() => {}} />
            <Card className="p-5">
              <ChatThread
                items={buildThread(
                  sampleChat.map((event, i) => ({ seq: i + 1, turn: 1, at: "", event })),
                )}
                ai="Claude Code"
                model="claude-opus-5"
                showCommands={false}
                onApprove={() => {}}
              />
            </Card>
          </div>
        </Section>

        <Section title="Chat orchestrateur : sous-chats (tableau, carte « Délégué », compte rendu, accord remonté, arbre)">
          <div className="flex flex-wrap items-start gap-4">
            <div className="flex w-[352px] flex-col gap-2.5 rounded-card border border-line bg-panel p-3.5">
              <SubchatApproval
                from="Front : bouton"
                title="Bash : pnpm add @react-pdf/renderer"
                command="pnpm add @react-pdf/renderer"
                scope="commande pnpm"
                onDecide={() => {}}
              />
              <SubchatCard
                title="API : route /factures/:id.pdf"
                ai="claude-code"
                model="Sonnet 5.5"
                state="running"
                activity="pnpm test factures"
                where="worktree propre · desktop"
                tokens="41 k"
                time="6 min"
                progress={null}
                selected
              />
              <SubchatCard
                title="Revue de sécurité"
                ai="grok"
                model="grok-5"
                state="idle"
                activity="3 remarques renvoyées à l'orchestrateur"
                where="sans code"
                tokens="117 k"
                time="9 min"
                progress={100}
              />
            </div>
            <div className="flex w-[480px] flex-col gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <OrchestratorChip count={4} />
                {(["claude-code", "codex", "grok", "opencode"] as const).map((ai) => (
                  <AiBadge key={ai} ai={ai} />
                ))}
                <AiBadge ai="codex" full />
              </div>
              <DelegatedCard
                title="Front : bouton « Télécharger le PDF »"
                ai="codex"
                state="waiting-approval"
                onClick={() => {}}
              />
              <DelegatedCard
                title="Tests e2e des factures"
                ai="claude-code"
                state="failed"
                onClick={() => {}}
              />
              <BriefCard task="Ajoute GET /factures/:id.pdf : droits du client vérifiés, tests unitaires." />
              <ReportCard
                report={{
                  title: "Revue de sécurité",
                  id: "c0c",
                  state: "terminé",
                  body: "Trois remarques : **IDOR**, en-têtes, taille maximale.",
                }}
                ai="grok"
                onOpen={() => {}}
              />
              <div className="ml-[14px] flex w-[220px] flex-col gap-px border-l border-line2 pl-1.5">
                <SubchatTreeRow title="API : route PDF" ai="claude-code" state="running" />
                <SubchatTreeRow title="Front : bouton" ai="codex" state="waiting-approval" active />
                <SubchatTreeRow title="Revue sécurité" ai="grok" state="idle" />
              </div>
            </div>
          </div>
        </Section>

        <Section title="Toasts (cadence.notify, messages du shell)">
          <div className="flex max-w-[360px] flex-col gap-2">
            <ToastCard
              toast={{
                id: -1,
                kind: "success",
                message: "Bonjour depuis le plugin Exemple",
                source: "Exemple",
              }}
            />
            <ToastCard
              toast={{ id: -2, kind: "error", message: "Le serveur du plugin ne répond plus." }}
            />
          </div>
        </Section>

        <Section title="IA de code et outils (onboarding, Réglages › IA et Outils)">
          <ToolsGallery />
        </Section>

        <Section title={`Icônes (${iconNames.length})`}>
          <div className="grid grid-cols-9 gap-2">
            {iconNames.map((name) => (
              <div
                key={name}
                className="flex flex-col items-center gap-1.5 rounded-lg border border-line bg-panel py-2.5"
              >
                <Icon name={name} size={17} />
                <span className="mono text-micro text-tx3">{name}</span>
              </div>
            ))}
          </div>
        </Section>

        <Section title="Boutons">
          <Row>
            <Button variant="primary" icon="plus">
              Nouvelle issue
            </Button>
            <Button variant="secondary" icon="tag">
              Clôturer la version
            </Button>
            <Button variant="ghost">Annuler</Button>
            <Button variant="quiet" iconOnly icon="close" aria-label="Fermer" />
            <Button variant="success" icon="check">
              Approuver
            </Button>
            <Button variant="danger" icon="close">
              Demander des changements
            </Button>
            <Button variant="purple" icon="review">
              Examiner les propositions
            </Button>
          </Row>
          <Row>
            <Button variant="ghost" size="xs" icon="file">
              Éditer
            </Button>
            <Button variant="ghost" size="sm" icon="file">
              Modifier
            </Button>
            <Button variant="secondary" size="compact" icon="play">
              Ouvrir
            </Button>
            <Button variant="secondary" size="md" icon="refresh">
              Relancer le test
            </Button>
            <Button variant="primary" size="tall" icon="play">
              Lancer sur 2 tâches
            </Button>
            <Button variant="primary" size="lg" iconRight="arrowRight">
              Continuer
            </Button>
            <Button variant="primary" size="lg" icon="github">
              Ouvrir GitHub
            </Button>
          </Row>
        </Section>

        <Section title="Badges et indicateurs">
          <Row>
            <Badge tone="neutral">inactif</Badge>
            <Badge tone="muted">area/api</Badge>
            <Badge tone="clay">requis</Badge>
            <Badge tone="green">Connecté</Badge>
            <Badge tone="blue">type/feat</Badge>
            <Badge tone="purple">fusionnée</Badge>
            <Badge tone="amber" dot>
              5 à valider
            </Badge>
            <Badge tone="red">à revoir</Badge>
            <Badge tone="green" icon="issue">
              Ouverte
            </Badge>
            <Badge tone="green" dot>
              #142 · 04:12
            </Badge>
          </Row>
          <Row>
            {issueTypes.map((t) => (
              <TypeBadge key={t} type={t} />
            ))}
            <VersionBadge version="0.1.1" stage="shipped" />
            <VersionBadge version="0.1.2" stage="current" />
            <VersionBadge version="0.1.3" stage="planned" />
            <VersionBadge version="0.2.0" stage="milestone" />
            <VersionBadge version="1.0.0" stage="vision" />
            <VersionBadge version="0.1.2" stage="current" tag />
          </Row>
          <Row>
            <IssueStateIcon status="todo" />
            <IssueStateIcon status="done" />
            <PrStateIcon state="draft" />
            <PrStateIcon state="open" />
            <PrStateIcon state="merged" />
            <CiStatus state="pending" />
            <CiStatus state="success" passed={4} total={4} />
            <CiStatus state="failure" passed={3} total={4} />
            <InlineMeta icon="warning" tone="amber">
              description incomplète
            </InlineMeta>
            <InlineMeta icon="review" tone="amber">
              2 questions
            </InlineMeta>
            <InlineMeta icon="clock" dim>
              en attente
            </InlineMeta>
            <Diffstat additions={412} deletions={87} />
            <BranchRef head="feat/142-github-device-flow" base="main" />
          </Row>
          <Row>
            <StatusDot tone="neutral" />
            <StatusDot tone="amber" />
            <StatusDot tone="green" pulse />
            <StatusDot tone="clay" size={7} />
            <StatusDot tone="amber" size={8} pulse />
            <Kbd>Ctrl+K</Kbd>
            <Kbd boxed>esc</Kbd>
            <Spinner />
          </Row>
        </Section>

        <Section title="Avatars">
          <Row>
            <Avatar initials="RL" size={19} />
            <Avatar initials="RL" size={24} />
            <Avatar initials="MB" size={21} tone="neutral" />
            <Avatar initials="CD" size={26} tone="neutral" />
          </Row>
        </Section>

        <Section title="Formulaires">
          <Card className="grid grid-cols-2 gap-4 p-[18px]">
            <Field label="Titre" htmlFor="ds-title" required className="col-span-2">
              <Input
                id="ds-title"
                defaultValue="Message d'erreur lisible quand le quota API GitHub est atteint"
              />
            </Field>
            <Field
              label="Version"
              htmlFor="ds-version"
              required
              error="Une issue doit être rattachée à une version."
            >
              <Select id="ds-version" invalid defaultValue="">
                <option value="">Choisir une version…</option>
                <option>0.1.2 — sprint en cours</option>
              </Select>
            </Field>
            <Field label="Type" htmlFor="ds-type">
              <Select id="ds-type">
                {issueTypes.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </Select>
            </Field>
            <Field label="Description" htmlFor="ds-desc" aside="facultative" className="col-span-2">
              <Textarea id="ds-desc" rows={3} placeholder="Deux lignes suffisent." />
            </Field>
            <SwitchField
              checked={switchOn}
              onCheckedChange={setSwitchOn}
              label="Générer les notes de version"
              hint="Un brouillon de release est créé sur GitHub à la clôture."
            />
            <Row>
              <Switch checked={false} onCheckedChange={() => {}} aria-label="Exemple éteint" />
              <Input size="sm" mono placeholder="ou saisir : 0.3.0" className="w-48" />
            </Row>
            <RadioCardGroup value={next} onValueChange={setNext} aria-label="Version suivante">
              <RadioCard
                value="0.1.3"
                leading={<VersionBadge version="0.1.3" />}
                title="Sprint suivant"
                description="Incrémente le dernier segment."
              />
              <RadioCard
                value="0.2.0"
                leading={<VersionBadge version="0.2.0" stage="milestone" />}
                title="Nouveau palier"
                description="Pour un ensemble de fonctionnalités qui change l'usage."
              />
            </RadioCardGroup>
            <RadioCardGroup value={carry} onValueChange={setCarry} aria-label="Issues ouvertes">
              <RadioOption value="move">Reporter sur 0.1.3</RadioOption>
              <RadioOption value="none">Laisser sans version</RadioOption>
              <RadioOption value="close">Fermer comme non retenues</RadioOption>
            </RadioCardGroup>
          </Card>
        </Section>

        <Section title="Filtres et onglets">
          <Row>
            <FilterInput placeholder="Filtrer les issues…" />
            <FilterChip icon="tag" label="Version" value="0.1.2 et 0.1.3" />
            <FilterChip icon="issue" label="État" />
            <FilterChip icon="user" label="Assigné" />
          </Row>
          <Row>
            <PillTabs
              aria-label="Détail de version"
              value={tab}
              onChange={setTab}
              items={[
                { value: "scope", label: "Portée" },
                { value: "notes", label: "Notes de version" },
                { value: "deploy", label: "Déploiement" },
              ]}
            />
            <PillTabs
              variant="mono"
              value="142"
              onChange={() => {}}
              items={[
                { value: "142", label: "#142" },
                { value: "147", label: "#147" },
              ]}
            />
          </Row>
        </Section>

        <Section title="KPI, jauges et burndown">
          <div className="flex gap-3">
            <StatCard label="Portée" value="18" hint="issues · 11 fermées" />
            <StatCard label="Avancement" value="61 %" hint="+3 aujourd'hui" tone="clay" />
            <StatCard label="PR ouvertes" value="4" hint="2 fusionnées" tone="green" />
            <StatCard label="Revues à faire" value="3" hint="la plus ancienne : 2 j" tone="amber" />
            <StatCard label="Rythme" value="2,4" hint="issues fermées / jour" tone="blue" />
          </div>
          <StatStrip
            items={[
              { label: "Fermées", value: "11 / 18", suffix: "61 %", tone: "clay" },
              { label: "PR fusionnées", value: "12", tone: "green" },
              { label: "Tests", value: "6", suffix: "sur 14" },
              { label: "Rythme", value: "1,2", suffix: "issue / jour", tone: "amber" },
            ]}
          />
          <div className="grid grid-cols-3 gap-3">
            <Card className="p-[15px]">
              <CardHeader
                title="Burndown"
                actions={<span className="text-tiny text-amber">1,5 j de retard</span>}
              />
              <div className="mt-3">
                <Burndown
                  points={currentVersion.burndown}
                  scope={18}
                  days={11}
                  start="2026-09-09"
                  end="2026-09-23"
                />
              </div>
            </Card>
            <Card className="p-[15px]">
              <CardHeader title="Progression" />
              <MeterList
                className="mt-3"
                items={[
                  { label: "Fermées", value: "11", percent: 61, tone: "green" },
                  { label: "En revue", value: "4", percent: 22, tone: "blue" },
                  { label: "En cours", value: "3", percent: 17, tone: "clay" },
                  { label: "À faire", value: "4", percent: 22, tone: "neutral" },
                ]}
              />
            </Card>
            <Card className="p-[15px]">
              <CardHeader title="Activité" />
              <div className="mt-1.5">
                <ActivityItem badge={<Avatar initials="RL" size={21} />} time="il y a 4 min">
                  Branche <Em mono>feat/142-github-device-flow</Em> créée, PR #88 ouverte en
                  brouillon.
                </ActivityItem>
                <ActivityItem
                  badge={<Avatar initials="MB" size={21} tone="neutral" />}
                  time="il y a 1 h"
                >
                  <Em>5 issues créées</Em> pour la version 0.2.0.
                </ActivityItem>
              </div>
            </Card>
          </div>
        </Section>

        <Section title="Tableau du sprint">
          <Card className="p-[15px]">
            <CardHeader title="Tableau du sprint" actions={<Badge>Groupé par état</Badge>} />
            <div className="mt-[13px] flex items-start gap-[11px]">
              {statusOrder.map((status) => (
                <KanbanColumn
                  key={status}
                  status={status}
                  issues={issues.filter((i) => i.status === status).slice(0, 3)}
                />
              ))}
            </div>
          </Card>
          <Card className="overflow-hidden">
            {issues
              .filter((i) => [156, 142, 133, 131].includes(i.number))
              .map((issue) => (
                <IssueLine key={issue.number} issue={issue} />
              ))}
          </Card>
        </Section>

        <Section title="Étapes">
          <div className="grid grid-cols-3 gap-3">
            <Card className="p-6 bg-aside">
              <OnboardingSteps
                steps={["Bienvenue", "IA de code", "Plugins", "Configuration"]}
                current={1}
              />
            </Card>
            <Card className="p-4">
              <StepTimeline
                steps={["Analyse", "Branche et PR", "Implémentation", "Tests"].map((title, i) => ({
                  title,
                  state: i < 2 ? "done" : i === 2 ? "current" : "pending",
                  detail: i === 0 ? "18 fichiers lus · 3 modules identifiés" : undefined,
                }))}
              />
            </Card>
            <Card className="flex flex-col gap-3 p-4">
              <ProgressBar value={52} tone="green" track="green" height={3} />
              <ProgressBar value={61} height={4} />
              <ProgressBar value={34} tone="purple" height={5} />
              <KeyValue label="Binaire" value="/opt/homebrew/bin/claude" />
              <KeyValue label="Version" value="2.4.1" last />
            </Card>
          </div>
          <PipelineStages
            stages={[
              { title: "Pré-vol", detail: "18 issues fermées · CI verte", state: "success" },
              { title: "Build", detail: "3 artefacts", state: "success" },
              {
                title: "Tests de vérification",
                detail: "13 / 14 · 1 échec sur #128",
                state: "failure",
              },
              {
                title: "Documentation",
                detail: "Changelog rédigé · docs/ en cours",
                state: "running",
                icon: "book",
              },
              {
                title: "Tag et release",
                detail: "en attente des tests",
                state: "pending",
                icon: "tag",
              },
            ]}
          />
        </Section>

        <Section title="Console de session et diff">
          <div className="grid grid-cols-[320px_1fr] gap-3">
            <Card className="h-[300px] overflow-hidden">
              <SessionConsole
                className="h-full"
                header={
                  <>
                    <StatusDot tone="blue" />
                    <span className="grow text-small text-tx2">Session Claude Code</span>
                    <span className="mono text-micro text-tx3">02:41</span>
                  </>
                }
                footer={<span className="grow mono text-micro text-tx3">opus · 24 k contexte</span>}
                lines={[
                  { kind: "system", text: "› worktree ~/.cadence/wt/142" },
                  { kind: "read", text: "read  src-tauri/src/auth/mod.rs" },
                  { kind: "message", text: "Le flux PAT existe déjà. J'ajoute le device flow." },
                  { kind: "write", text: "write src-tauri/src/auth/device_flow.rs" },
                  { kind: "success", text: "✓ 142 lignes" },
                  { kind: "question", text: "? 2 points restent ambigus" },
                ]}
              />
            </Card>
            <Card className="h-[300px] overflow-hidden">
              <DiffViewer
                file="src/components/Rail.css"
                additions={2}
                deletions={1}
                lines={[
                  { type: "ctx", text: ".rail {" },
                  { type: "del", text: "  height: 100vh;" },
                  { type: "add", text: "  height: 100%;" },
                  { type: "add", text: "  min-height: 0;" },
                  { type: "ctx", text: "}" },
                ]}
              />
            </Card>
          </div>
          <Card className="p-4">
            <Markdown
              source={[
                "## Contexte",
                "Le client renvoie `403` avec **x-ratelimit-remaining: 0**.",
                "",
                "## Attendu",
                "- Distinguer quota et permissions",
                "- Afficher l'heure de réinitialisation",
                "",
                "- [ ] Bandeau, jamais de toast rouge",
                "- [x] Heure dans le fuseau local",
                "",
                "| Issue | SP | PR | Base |",
                "| --- | --- | --- | --- |",
                "| #26 — Option `--bis` | 1 | #28 (brouillon) | `release/0.3.0` |",
                "| #2 — Modèle + API | 8 | — | — |",
              ].join("\n")}
            />
          </Card>
          <TextDiff
            lines={[
              { type: "del", text: "Quand on dépasse le quota, l'app affiche une erreur brute." },
              { type: "add", text: "Contexte. Au-delà de 5 000 requêtes/h, GitHub renvoie 403." },
              {
                type: "add",
                text: "Attendu. Un bandeau daté indique l'heure de réinitialisation.",
              },
            ]}
          />
        </Section>

        <Section title="Panneaux">
          <div className="grid grid-cols-2 gap-3">
            <TitledCard
              title="Portée"
              actions={
                <>
                  <Badge tone="green">7 ouvertes</Badge>
                  <Badge tone="purple">11 fermées</Badge>
                </>
              }
              footer={
                <FooterBar height={44} hint="Toutes les actions sont écrites sur GitHub">
                  <Button variant="ghost" icon="close">
                    Fermer
                  </Button>
                </FooterBar>
              }
            >
              <div className="px-3.5 py-2">
                <PropertyList>
                  <PropertyRow label="Version">
                    <VersionBadge version="0.1.2" />
                    <span className="text-tiny text-tx3">milestone #4</span>
                  </PropertyRow>
                  <PropertyRow label="Assigné">
                    <Avatar initials="RL" size={20} />
                    <span className="text-body-sm">vous</span>
                  </PropertyRow>
                  <PropertyRow label="Branche">
                    <EmptyValue />
                  </PropertyRow>
                </PropertyList>
              </div>
            </TitledCard>
            <Card className="flex flex-col gap-3 p-4">
              <SettingRow
                title="Préfixe des tags"
                description="Posé sur main à la clôture."
                control={
                  <Select size="sm" className="w-[90px]">
                    <option>v</option>
                    <option>aucun</option>
                  </Select>
                }
              />
              <SettingRow
                title="Convention de type"
                control={<span className="mono text-small text-clay">type/*</span>}
              />
              <SettingRow title="Version obligatoire" control={<Badge>verrouillé</Badge>} />
              <Note>2 PR sans relecteur sur 0.1.2</Note>
              <Note tone="purple">Les plugins s'installent depuis le catalogue public.</Note>
            </Card>
          </div>
          <Callout tone="info">
            L'IA travaille dans un dossier neutre de Cadence, jamais dans un de vos dépôts.
          </Callout>
          <Callout tone="warning">
            Deux PR de cette version sont encore ouvertes (<span className="mono">#84</span>,{" "}
            <span className="mono">#88</span>).
          </Callout>
        </Section>
      </div>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen} width={620}>
        <DialogHeader title="Clôturer la version 0.1.2" icon="tag" />
        <DialogBody>
          <p className="text-body-sm text-tx2">
            Exemple de modale : en-tête 50px, corps, pied 56px sur fond p2.
          </p>
        </DialogBody>
        <DialogFooter>
          <SwitchField
            checked={switchOn}
            onCheckedChange={setSwitchOn}
            label="Générer les notes de version"
          />
          <div className="grow" />
          <Button variant="ghost" onClick={() => setDialogOpen(false)}>
            Annuler
          </Button>
          <Button variant="primary" icon="check" onClick={() => setDialogOpen(false)}>
            Clôturer et passer en 0.1.3
          </Button>
        </DialogFooter>
      </Dialog>
    </Page>
  );
}

/** Fil d'exemple de la galerie (V2-Chat.dc.html). */
/** Questions à choix (`AskUserQuestion`) : une carte répondue, puis une en attente. */
const sampleQuestions: AiEvent[] = [
  { type: "user-message", text: "Prépare la fiche du chapitre 3." },
  {
    type: "question",
    request: "q0",
    text: "Pour quel examen ?",
    options: ["Partiel", "Final"],
    questions: [
      {
        id: "Pour quel examen ?",
        header: "Examen",
        question: "Pour quel examen ?",
        options: [
          { label: "Partiel", description: null },
          { label: "Final", description: null },
        ],
        multiSelect: false,
        other: true,
      },
    ],
  },
  {
    type: "question-answered",
    request: "q0",
    answer: "Partiel",
    answers: [{ id: "Pour quel examen ?", answers: ["Partiel"] }],
  },
  {
    type: "question",
    request: "q1",
    text: MOCK_QUESTIONS.map((q) => q.question).join("\n"),
    options: MOCK_QUESTIONS[0]!.options.map((o) => o.label),
    questions: MOCK_QUESTIONS,
  },
];

const sampleChat: AiEvent[] = [
  {
    type: "user-message",
    text: "Qu'est-ce que j'ai sur le feu cette semaine ? Je suis absent jeudi.",
  },
  {
    type: "tool-started",
    call: "t1",
    source: { kind: "cadence", plugin: "gestion-projet", tool: "lister_issues" },
    name: "mcp__cadence__gestion-projet__lister_issues",
    input: { depots: "tous", assignee: "@rlhuillier" },
  },
  { type: "tool-completed", call: "t1", ok: true, summary: "7 issues · 3 dépôts", output: null },
  {
    type: "tool-started",
    call: "t2",
    source: { kind: "cadence", plugin: "documents", tool: "revisions_dues" },
    name: "mcp__cadence__documents__revisions_dues",
    input: { jours: 7 },
  },
  { type: "tool-completed", call: "t2", ok: false, summary: "Plugin indisponible", output: null },
  { type: "command", call: "c1", command: "pnpm test", exitCode: 1, output: "1 test en échec" },
  {
    type: "message-completed",
    message: "m1:0",
    text: "Sans jeudi, il vous reste **4 jours**. Le rendu BDD est vendredi : [ouvrir l'issue](cadence:gestion-projet/issue?number=12).",
  },
  { type: "error", kind: "quota", message: "Limite d'utilisation de l'abonnement atteinte." },
  { type: "turn-completed", ok: true, interrupted: false, error: null, durationMs: 12_400 },
  { type: "user-message", text: "Relance les tests." },
  {
    type: "approval-requested",
    request: "p1",
    kind: "command",
    title: "Bash : pnpm test",
    detail: { command: "pnpm test" },
  },
];
