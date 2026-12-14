//! Adaptateur ACP (`ai::acp`) piloté contre `examples/fake-acp.rs`, qui imite les trois CLI
//! (Antigravity, Copilot, Grok) selon ses arguments de lancement : par le chat du cœur, puis
//! directement (passerelle MCP, skills, découverte des modèles, session de test). Aucun appel
//! réseau ; `cargo test` construit les exemples d'abord.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use cadence_lib::{
    ai::{
        acp,
        claude_code::{Permissions, SessionMode},
        events::{AiErrorKind, AiEvent, ApprovalDecision, ApprovalKind, FileChange, ToolSource},
        prompt::action_prompt,
        session::{AiLaunch, AiSession},
        staging::{self, StagedSkill},
    },
    app_settings::AiId,
    chat::{
        ActionStart, ChatConfig, ChatNotice, ChatSendInput, ChatService,
        store::{ChatMode, ChatState, ChatStore},
    },
};
use secrecy::SecretString;
use tokio::sync::mpsc;

fn fake_acp() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    let path = exe
        .parent()
        .and_then(|deps| deps.parent())
        .unwrap()
        .join("examples")
        .join(format!("fake-acp{}", std::env::consts::EXE_SUFFIX));
    assert!(path.is_file(), "`cargo build --example fake-acp` d'abord ({} absent)", path.display());
    path
}

struct Fixture {
    chat: Arc<ChatService>,
    notices: Arc<Mutex<Vec<ChatNotice>>>,
    dir: PathBuf,
    ai: AiId,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn fixture(name: &str, ai: AiId, skills: Vec<StagedSkill>) -> Fixture {
    let dir = std::env::temp_dir().join(format!("cadence-acp-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    service(dir, ai, skills).await
}

async fn service(dir: PathBuf, ai: AiId, skills: Vec<StagedSkill>) -> Fixture {
    let store = ChatStore::open(&dir.join("chat.sqlite3")).await.unwrap();
    let mut config = ChatConfig::new(dir.join("sessions"), dir.join("staging"));
    config.interrupt_grace = Duration::from_secs(3);
    let notices = Arc::new(Mutex::new(Vec::new()));
    let sink = notices.clone();
    let cli = fake_acp();
    let chat = ChatService::new(
        store,
        config,
        Arc::new(move |_| Ok(cli.clone())),
        Arc::new(move || skills.clone()),
        None,
        Arc::new(move |n| sink.lock().unwrap().push(n)),
    );
    Fixture { chat, notices, dir, ai }
}

impl Fixture {
    fn input(&self, session: Option<&str>, text: &str, model: Option<&str>) -> ChatSendInput {
        ChatSendInput {
            session: session.map(str::to_string),
            text: text.into(),
            ai: Some(self.ai),
            attachments: None,
            permissions: None,
            plugin: None,
            repos: None,
            model: model.map(str::to_string),
        }
    }

    async fn send(&self, session: Option<&str>, text: &str) -> String {
        self.chat.send(self.input(session, text, None)).await.unwrap().session
    }

    async fn wait(&self, id: &str, state: ChatState) {
        let start = Instant::now();
        loop {
            let current = self.chat.detail(id).await.unwrap().session.state;
            if current == state {
                return;
            }
            assert!(start.elapsed() < Duration::from_secs(15), "toujours {current:?}, {state:?} attendu");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn events(&self, id: &str) -> Vec<AiEvent> {
        self.chat.detail(id).await.unwrap().events.into_iter().map(|e| e.event).collect()
    }

    async fn replies(&self, id: &str) -> Vec<String> {
        self.events(id)
            .await
            .into_iter()
            .filter_map(|e| if let AiEvent::MessageCompleted { text, .. } = e { Some(text) } else { None })
            .collect()
    }

    /// Demande d'accord encore sans réponse.
    async fn open_request(&self, id: &str) -> (String, ApprovalKind) {
        let events = self.events(id).await;
        let answered: Vec<String> =
            events.iter().filter_map(|e| if let AiEvent::ApprovalAnswered { request, .. } = e { Some(request.clone()) } else { None }).collect();
        events
            .into_iter()
            .rev()
            .find_map(|e| match e {
                AiEvent::ApprovalRequested { request, kind, .. } if !answered.contains(&request) => Some((request, kind)),
                _ => None,
            })
            .expect("une demande d'accord")
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn copilot_runs_turns_with_instructions_and_resumes_its_session() {
    let f = fixture("turns", AiId::Copilot, Vec::new()).await;
    let id = f.send(None, "consignes").await;
    f.wait(&id, ChatState::Idle).await;
    f.send(Some(&id), "bonjour").await;
    f.wait(&id, ChatState::Idle).await;
    assert_eq!(f.replies(&id).await, ["consignes : oui", "écho : bonjour"], "consignes de Cadence avant le premier message seulement");
    let events = f.events(&id).await;
    assert!(matches!(&events[0], AiEvent::UserMessage { text } if text == "consignes"), "consignes absentes de l'historique");
    assert!(events.iter().any(|e| matches!(e, AiEvent::SessionStarted { native_id, model } if native_id == "fake-acp-1" && model.as_deref() == Some("fake-pro"))));
    assert!(events.iter().any(|e| matches!(e, AiEvent::Reasoning { text } if text == "Je réponds par un écho.")));
    assert!(events.iter().any(|e| matches!(e, AiEvent::Usage { input_tokens: 10, output_tokens: 3, .. })));
    assert!(events.iter().all(|e| !matches!(e, AiEvent::MessageDelta { .. })), "deltas jamais enregistrés");
    let deltas = f
        .notices
        .lock()
        .unwrap()
        .iter()
        .filter(|n| matches!(n, ChatNotice::Event(p) if p.seq.is_none() && matches!(p.event, AiEvent::MessageDelta { .. })))
        .count();
    assert!(deltas >= 3, "deltas diffusés au front ({deltas})");
    assert_eq!(f.chat.live_count().await, 1);

    // Redémarrage : `session/load`, historique rejoué ignoré, pas de nouvelles consignes.
    f.chat.shutdown().await;
    let (dir, ai) = (f.dir.clone(), f.ai);
    std::mem::forget(f);
    let f = service(dir, ai, Vec::new()).await;
    f.send(Some(&id), "après redémarrage").await;
    f.wait(&id, ChatState::Idle).await;
    let replies = f.replies(&id).await;
    assert_eq!(replies.last().unwrap(), "écho [reprise fake-acp-1] : après redémarrage");
    assert!(!replies.iter().any(|r| r.contains("ancienne")), "historique rejoué ignoré : {replies:?}");
    f.send(Some(&id), "consignes").await;
    f.wait(&id, ChatState::Idle).await;
    assert_eq!(f.replies(&id).await.last().unwrap(), "consignes : non");
    f.chat.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn antigravity_without_load_session_starts_a_new_session() {
    let f = fixture("no-load", AiId::Antigravity, Vec::new()).await;
    let id = f.send(None, "bonjour").await;
    f.wait(&id, ChatState::Idle).await;
    f.chat.shutdown().await;
    let (dir, ai) = (f.dir.clone(), f.ai);
    std::mem::forget(f);
    let f = service(dir, ai, Vec::new()).await;
    f.send(Some(&id), "consignes").await;
    f.wait(&id, ChatState::Idle).await;
    assert_eq!(f.replies(&id).await, ["écho : bonjour", "consignes : oui"], "nouvelle session : consignes redonnées");
    f.chat.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn relays_permission_requests_both_ways() {
    let f = fixture("approvals", AiId::Copilot, Vec::new()).await;
    for (decision, reply) in
        [(ApprovalDecision::Allow, "autorisé (allow-once)"), (ApprovalDecision::Deny, "refusé (reject-once)")]
    {
        let id = f.send(None, "approbation").await;
        f.wait(&id, ChatState::WaitingApproval).await;
        let (request, kind) = f.open_request(&id).await;
        assert_eq!(kind, ApprovalKind::FileChange);
        f.chat.approve(&id, &request, decision).await.unwrap();
        f.wait(&id, ChatState::Idle).await;
        assert_eq!(f.replies(&id).await, [reply]);
        let changed = f.events(&id).await.iter().any(|e| matches!(e, AiEvent::FileChanged { path, change: FileChange::Added } if path.ends_with("ok.txt")));
        assert_eq!(changed, decision == ApprovalDecision::Allow);
        assert!(f.chat.approve(&id, &request, decision).await.is_err(), "déjà répondu");
    }

    // Commande « pour la session » : la suivante (même programme) passe sans carte.
    let id = f.send(None, "commande").await;
    f.wait(&id, ChatState::WaitingApproval).await;
    let (request, kind) = f.open_request(&id).await;
    assert_eq!(kind, ApprovalKind::Command);
    f.chat.approve(&id, &request, ApprovalDecision::AllowSession).await.unwrap();
    f.wait(&id, ChatState::Idle).await;
    f.send(Some(&id), "commande").await;
    f.wait(&id, ChatState::Idle).await;
    assert_eq!(f.replies(&id).await, ["commande : autorisé", "commande : autorisé"]);
    let events = f.events(&id).await;
    assert_eq!(events.iter().filter(|e| matches!(e, AiEvent::ApprovalRequested { .. })).count(), 1);
    assert!(events.iter().any(|e| matches!(e, AiEvent::Command { command, exit_code: Some(0), output: Some(o), .. } if command == "git status" && o == "On branch main")));
    f.chat.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shows_tools_plans_and_auth_errors() {
    let f = fixture("tools", AiId::Copilot, Vec::new()).await;
    let id = f.send(None, "outil").await;
    f.wait(&id, ChatState::Idle).await;
    let events = f.events(&id).await;
    assert!(events.iter().any(|e| matches!(e, AiEvent::ToolStarted { source: ToolSource::Cadence { plugin, tool }, .. } if plugin == "exemple" && tool == "echo")));
    assert!(events.iter().any(|e| matches!(e, AiEvent::ToolCompleted { ok: true, summary: Some(s), .. } if s == "bonjour")));

    f.send(Some(&id), "plan").await;
    f.wait(&id, ChatState::Idle).await;
    assert!(f.events(&id).await.iter().any(|e| matches!(e, AiEvent::Plan { items } if items.len() == 2)));

    // Compte absent : erreur de connexion avec la commande à lancer.
    f.send(Some(&id), "auth").await;
    f.wait(&id, ChatState::Failed).await;
    let events = f.events(&id).await;
    assert!(events.iter().any(|e| matches!(e, AiEvent::Error { kind: AiErrorKind::Auth, message } if message.contains("« copilot login »"))));
    assert!(matches!(events.last(), Some(AiEvent::TurnCompleted { ok: false, interrupted: false, error: Some(_), .. })));
    f.chat.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn interrupts_a_turn_and_survives_a_crash() {
    let f = fixture("interrupt", AiId::Grok, Vec::new()).await;
    let id = f.send(None, "long").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    f.chat.interrupt(&id).await.unwrap();
    f.wait(&id, ChatState::Interrupted).await;
    assert!(f.events(&id).await.iter().any(|e| matches!(e, AiEvent::TurnCompleted { interrupted: true, .. })));
    assert!(f.chat.interrupt(&id).await.is_err(), "plus de tour en cours");

    f.send(Some(&id), "plante").await;
    f.wait(&id, ChatState::Failed).await;
    let crashed = f.events(&id).await.into_iter().any(|e| matches!(e, AiEvent::Error { kind: AiErrorKind::Crash, message } if message.contains("plantage demandé")));
    assert!(crashed, "dernières lignes de stderr dans l'erreur");
    f.send(Some(&id), "reprise").await;
    f.wait(&id, ChatState::Idle).await;
    assert!(f.replies(&id).await.last().unwrap().ends_with(": reprise"));
    f.chat.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn discovers_and_switches_models() {
    for ai in [AiId::Copilot, AiId::Grok, AiId::Antigravity] {
        let f = fixture(&format!("models-{ai:?}"), ai, Vec::new()).await;
        let models = f.chat.models(ai, true).await;
        assert!(models.discovered, "{ai:?} : {:?}", models.note);
        assert_eq!(models.models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["fake-pro", "fake-mini"]);
        assert!(models.models[0].is_default && !models.models[1].is_default);

        // Modèle choisi à la création, puis changé : relance avec reprise (ou nouvelle session).
        let id = f.chat.send(f.input(None, "modèle", Some("fake-mini"))).await.unwrap().session;
        f.wait(&id, ChatState::Idle).await;
        assert_eq!(f.replies(&id).await, ["modèle : fake-mini"], "{ai:?}");
        assert_eq!(f.chat.detail(&id).await.unwrap().session.model.as_deref(), Some("fake-mini"));
        f.chat.send(f.input(Some(&id), "modèle", Some("fake-pro"))).await.unwrap();
        f.wait(&id, ChatState::Idle).await;
        assert_eq!(f.replies(&id).await.last().unwrap(), "modèle : fake-pro", "{ai:?}");
        assert_eq!(f.chat.live_count().await, 1);
        f.chat.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn background_actions_answer_requests_on_their_own() {
    let skill_src = std::env::temp_dir().join(format!("cadence-acp-skill-{}", std::process::id()));
    std::fs::create_dir_all(&skill_src).unwrap();
    std::fs::write(skill_src.join("SKILL.md"), "---\nname: resumer\ndescription: Résume.\n---\nRésume.\n").unwrap();
    let skills = vec![StagedSkill { plugin: "exemple".into(), skill: "resumer".into(), source: skill_src.clone() }];
    let f = fixture("background", AiId::Grok, skills).await;
    let start = |prompt: &str| ActionStart {
        ai: AiId::Grok,
        mode: ChatMode::Background,
        title: "Action".into(),
        origin: "action:exemple/resumer".into(),
        prompt: prompt.into(),
        group: None,
        hidden: false,
        context: None,
    };
    // Modification dans le dossier de travail : accordée ; commande : refusée ; sans carte.
    let edit = f.chat.start_action(start("approbation")).await.unwrap();
    f.wait(&edit, ChatState::Idle).await;
    assert_eq!(f.replies(&edit).await, ["autorisé (allow-once)"]);
    let command = f.chat.start_action(start("commande")).await.unwrap();
    f.wait(&command, ChatState::Idle).await;
    assert_eq!(f.replies(&command).await, ["commande : refusé"]);
    for id in [&edit, &command] {
        assert!(!f.events(id).await.iter().any(|e| matches!(e, AiEvent::ApprovalRequested { .. })));
    }

    // Skills copiés dans le dossier de travail, là où le prompt d'action les désigne.
    let prompt = action_prompt(AiId::Grok, "exemple", "resumer", "Résumer", None, true);
    assert!(prompt.contains(".cadence/skills/exemple-resumer/SKILL.md"));
    let skills = f.chat.start_action(start("skills")).await.unwrap();
    f.wait(&skills, ChatState::Idle).await;
    assert_eq!(f.replies(&skills).await, ["skills : exemple-resumer"]);
    f.chat.shutdown().await;
    let _ = std::fs::remove_dir_all(&skill_src);
}

/// Session lancée directement : passerelle MCP passée en HTTP avec le jeton, seulement aux agents
/// qui acceptent les serveurs HTTP.
#[tokio::test(flavor = "multi_thread")]
async fn passes_the_gateway_to_agents_that_accept_http() {
    let dir = std::env::temp_dir().join(format!("cadence-acp-gateway-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    for (ai, expected) in [(AiId::Copilot, "mcp : cadence (http, jeton)"), (AiId::Antigravity, "mcp : aucun")] {
        let files = staging::stage(&dir.join("staging"), "s1", Some("http://127.0.0.1:5000/mcp"), &[]).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = AiSession::start(
            AiLaunch {
                ai,
                cli: fake_acp(),
                cwd: dir.join("work"),
                files,
                gateway_url: Some("http://127.0.0.1:5000/mcp".into()),
                token: Some(SecretString::from("jeton-de-test")),
                resume: None,
                model: None,
                mode: SessionMode::Chat,
                permissions: Permissions::Ask,
                title: "t".into(),
                add_dirs: Vec::new(),
                granted: None,
            },
            tx,
        )
        .await
        .unwrap();
        assert_eq!(session.native_id().as_deref(), Some("fake-acp-1"));
        session.send("mcp").await.unwrap();
        let mut reply = None;
        while let Some(event) = tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.unwrap() {
            match event {
                AiEvent::MessageCompleted { text, .. } => reply = Some(text),
                AiEvent::TurnCompleted { .. } => break,
                _ => {}
            }
        }
        assert_eq!(reply.as_deref(), Some(expected), "{ai:?}");
        assert!(session.answer_question("q", &[]).await.is_err(), "pas de question en ACP");
        session.close(Duration::from_secs(2)).await;
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_a_test_session_and_reports_failures() {
    acp::test_prompt(AiId::Copilot, &fake_acp(), "Réponds uniquement par OK.").await.unwrap();
    acp::test_prompt(AiId::Grok, &fake_acp(), "Réponds uniquement par OK.").await.unwrap();
    let err = acp::test_prompt(AiId::Antigravity, &fake_acp(), "auth").await.unwrap_err();
    assert!(err.to_string().contains("« agy login »"), "{err}");
    let missing = acp::test_prompt(AiId::Copilot, std::path::Path::new("/nulle/part/copilot"), "x").await;
    assert!(missing.is_err());
}
