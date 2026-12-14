//! Adaptateur ACP (Agent Client Protocol, agentclientprotocol.com, version 1) : un processus par
//! session, JSON-RPC sur stdio, une session ACP par conversation. Il pilote les CLI qui parlent
//! ACP : Antigravity CLI (`agy acp`), GitHub Copilot CLI (`copilot --acp`) et Grok Build
//! (`grok agent stdio`), décrites dans `AGENTS`.
//!
//! ```text
//! <cli> <arguments ACP>               cwd = <données>/sessions/<id>/ (skills copiés dans .cadence/skills)
//! → initialize { protocolVersion: 1, clientCapabilities: { fs: false, terminal: false }, clientInfo }
//! → authenticate { methodId }          (Grok : `xai.api_key` si XAI_API_KEY, sinon `cached_token`)
//! → session/load { sessionId, cwd, mcpServers } (si `loadSession`, historique rejoué ignoré)
//!   | session/new { cwd, mcpServers: [passerelle HTTP + en-tête Bearer, si `mcpCapabilities.http`],
//!                   additionalDirectories? }
//! → session/set_config_option { configId, value } | session/set_model { modelId }   (modèle choisi)
//! → session/prompt { sessionId, prompt } … session/cancel (notification)
//! ← session/update (texte, réflexion, outils, plan) ; requêtes session/request_permission
//! ```
//!
//! ACP n'a ni skill ni consignes système : les consignes de Cadence précèdent le premier message
//! d'une nouvelle session, et le prompt d'une action dit de lire le `SKILL.md` copié dans le
//! dossier de travail (`staging::WORKDIR_SKILLS`). Cadence n'offre ni système de fichiers ni
//! terminal à l'agent (il utilise les siens) ; les autres requêtes de l'agent sont refusées.
//!
//! Les connexions restent celles des CLI (Cadence ne voit aucun identifiant).

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use secrecy::ExposeSecret;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::ChildStdin,
    sync::{mpsc, oneshot},
    task::JoinHandle,
};

use super::{
    acp_stream::{
        AcpItem, AcpStream, ModelControl, PendingPermission, RpcError, SessionModels, current_model, error_message,
        initialize_params, mcp_servers, notification, permission_cancelled, permission_reply, request, session_models,
        text_prompt,
    },
    claude_code::{Permissions, SessionMode},
    events::{AiErrorKind, AiEvent, ApprovalDecision, ApprovalKind, QuestionAnswer},
    grants::{self, DirGrants},
    models::AiModel,
    process::{Tail, TreeChild, random_secret},
    session::AiLaunch,
    staging::{self, SessionFiles},
};
use crate::{
    app_settings::AiId,
    error::{AppError, AppResult},
};

/// Délai des requêtes de mise en route (premier lancement, mise à jour de la CLI…).
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

/// Méthode `authenticate` à essayer quand l'agent la propose (`env` : variable requise).
pub struct AuthChoice {
    pub method: &'static str,
    pub env: Option<&'static str>,
}

/// Une CLI pilotée par ACP.
pub struct AcpAgent {
    pub ai: AiId,
    pub name: &'static str,
    /// Arguments qui démarrent l'agent ACP sur stdio.
    pub args: &'static [&'static str],
    /// Arguments de lancement d'un modèle choisi, quand la CLI en a ; le modèle est aussi choisi
    /// par ACP après l'ouverture de la session.
    pub model_args: fn(&str) -> Vec<String>,
    /// Commande de connexion montrée quand l'agent refuse faute de compte.
    pub login: &'static str,
    /// Méthodes `authenticate` à appeler d'office, dans l'ordre (vide : aucune, la CLI réutilise
    /// la connexion enregistrée).
    pub auth: &'static [AuthChoice],
}

fn no_model_args(_: &str) -> Vec<String> {
    Vec::new()
}

/// `copilot --model=<id>` (option documentée de la CLI, prioritaire sur `COPILOT_MODEL`).
fn copilot_model_args(model: &str) -> Vec<String> {
    vec![format!("--model={model}")]
}

/// Les trois CLI ACP. Faits incertains (à revérifier à chaque version, recherche de décembre 2026) :
/// - Antigravity : `agy acp` (doc officielle « Agent Client Protocol ») ; connexion `agy login`,
///   état `agy login --status` ; capacités (`loadSession`, MCP HTTP, modèles) non documentées.
/// - Copilot : `copilot --acp` (stdio par défaut, « public preview ») ; choix du modèle par ACP
///   non documenté, d'où `--model=` au lancement ; capacités MCP HTTP non documentées.
/// - Grok : `grok agent stdio` ; `authenticate` attendu avant `session/new` (exemple officiel
///   « headless scripting », `_meta.headless`) ; `-m <modèle>` existe mais sa place avant ou après
///   la sous-commande n'est pas documentée : le modèle passe seulement par ACP.
pub static AGENTS: [AcpAgent; 3] = [
    AcpAgent { ai: AiId::Antigravity, name: "Antigravity CLI", args: &["acp"], model_args: no_model_args, login: "agy login", auth: &[] },
    AcpAgent {
        ai: AiId::Copilot,
        name: "GitHub Copilot CLI",
        args: &["--acp"],
        model_args: copilot_model_args,
        login: "copilot login",
        auth: &[],
    },
    AcpAgent {
        ai: AiId::Grok,
        name: "Grok Build",
        args: &["agent", "stdio"],
        model_args: no_model_args,
        login: "grok login",
        auth: &[AuthChoice { method: "xai.api_key", env: Some("XAI_API_KEY") }, AuthChoice { method: "cached_token", env: None }],
    },
];

/// L'agent ACP d'une IA (`None` pour Claude Code, Codex, OpenCode).
pub fn agent(ai: AiId) -> Option<&'static AcpAgent> {
    AGENTS.iter().find(|a| a.ai == ai)
}

type Waiter = oneshot::Sender<Result<Value, RpcError>>;

#[derive(Default)]
struct Shared {
    pending: Mutex<HashMap<u64, Waiter>>,
    approvals: Mutex<HashMap<String, PendingPermission>>,
    /// `session/prompt` en cours : identifiant de la requête, début du tour.
    prompt: Mutex<Option<(u64, Instant)>>,
    /// `session/load` en cours (0 : aucun) : l'historique rejoué jusqu'à sa réponse est ignoré.
    load: AtomicU64,
    replaying: AtomicBool,
    running: AtomicBool,
    alive: AtomicBool,
    killed: AtomicBool,
}

/// Ce que le lecteur sait pour répondre d'office aux demandes d'accord.
struct ReaderContext {
    agent: &'static AcpAgent,
    events: mpsc::UnboundedSender<AiEvent>,
    background: bool,
    full: bool,
    cwd: PathBuf,
    /// Dossiers ouverts au lancement (worktrees).
    dirs: Vec<PathBuf>,
    granted: Option<DirGrants>,
}

/// Réponse d'office à une demande d'accord, sans carte : « Auto » accorde tout ; une
/// modification dans un worktree ouvert à la session passe ; en fond (personne pour répondre),
/// les outils passent, une modification dans le dossier de travail aussi, le reste est refusé.
fn automatic(pending: &PendingPermission, ctx: &ReaderContext) -> Option<ApprovalDecision> {
    if ctx.full {
        return Some(ApprovalDecision::Allow);
    }
    let mut dirs = ctx.dirs.clone();
    dirs.extend(ctx.granted.as_ref().map(|g| g()).unwrap_or_default());
    if ctx.background {
        dirs.push(ctx.cwd.clone());
    }
    let covered = pending.kind == ApprovalKind::FileChange
        && !pending.paths.is_empty()
        && pending.paths.iter().all(|p| grants::covering(Path::new(p), &dirs).is_some());
    if covered {
        return Some(ApprovalDecision::Allow);
    }
    ctx.background.then_some(match pending.kind {
        ApprovalKind::Tool => ApprovalDecision::Allow,
        ApprovalKind::Command | ApprovalKind::FileChange => ApprovalDecision::Deny,
    })
}

async fn write_line(stdin: &tokio::sync::Mutex<Option<ChildStdin>>, value: &Value) -> AppResult<()> {
    let mut stdin = stdin.lock().await;
    let pipe = stdin.as_mut().ok_or_else(|| AppError::Internal("entrée de l'agent ACP fermée".into()))?;
    let mut line = value.to_string();
    line.push('\n');
    pipe.write_all(line.as_bytes()).await?;
    pipe.flush().await?;
    Ok(())
}

/// Processus d'un agent ACP et sa lecture.
struct Conn {
    agent: &'static AcpAgent,
    stdin: Arc<tokio::sync::Mutex<Option<ChildStdin>>>,
    shared: Arc<Shared>,
    child: Arc<tokio::sync::Mutex<TreeChild>>,
    reader: JoinHandle<()>,
    next_id: AtomicU64,
    tail: Tail,
}

impl Conn {
    fn spawn(cli: &Path, extra: &[String], ctx: ReaderContext) -> AppResult<Self> {
        let agent = ctx.agent;
        let mut command = super::process::command(cli);
        command
            .args(agent.args)
            .args(extra)
            .current_dir(&ctx.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = TreeChild::spawn(command).map_err(|e| AppError::Internal(format!("{} ne démarre pas : {e}", agent.name)))?;
        let stdin = Arc::new(tokio::sync::Mutex::new(child.stdin()));
        let stdout = child.stdout().ok_or_else(|| AppError::Internal(format!("sortie de {} absente", agent.name)))?;
        let tail = child.stderr().map(|s| Tail::follow(s, agent.name)).unwrap_or_default();
        let shared = Arc::new(Shared { alive: AtomicBool::new(true), ..Shared::default() });
        let reader = tokio::spawn(read(stdout, shared.clone(), stdin.clone(), tail.clone(), ctx));
        Ok(Self {
            agent,
            stdin,
            shared,
            child: Arc::new(tokio::sync::Mutex::new(child)),
            reader,
            next_id: AtomicU64::new(1),
            tail,
        })
    }

    /// Requête `id` ; `Err` si l'agent est parti, ne répond pas ou renvoie une erreur (message
    /// lisible, commande de connexion pour une erreur d'authentification).
    async fn call_id(&self, id: u64, method: &str, params: Value, timeout: Duration) -> AppResult<Value> {
        let (tx, rx) = oneshot::channel();
        self.shared.pending.lock().unwrap().insert(id, tx);
        if let Err(err) = write_line(&self.stdin, &request(id, method, params)).await {
            self.shared.pending.lock().unwrap().remove(&id);
            return Err(err);
        }
        let name = self.agent.name;
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(error))) => {
                let message = error_message(&error, name, self.agent.login);
                Err(match error.kind() {
                    AiErrorKind::Auth | AiErrorKind::Quota => AppError::Validation(message),
                    _ => AppError::Internal(format!("{message} ({method})")),
                })
            }
            Ok(Err(_)) => {
                let detail = self.tail.text();
                Err(AppError::Internal(if detail.is_empty() {
                    format!("{name} s'est arrêté ({method}). Vérifiez que la version installée prend en charge ACP.")
                } else {
                    format!("{name} s'est arrêté ({method}) : {detail}")
                }))
            }
            Err(_) => {
                self.shared.pending.lock().unwrap().remove(&id);
                Err(AppError::Internal(format!("{name} ne répond pas à {method}.")))
            }
        }
    }

    async fn call(&self, method: &str, params: Value, timeout: Duration) -> AppResult<Value> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.call_id(id, method, params, timeout).await
    }

    /// `session/load` : les mises à jour rejouées avant sa réponse sont ignorées.
    async fn load(&self, params: Value) -> AppResult<Value> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.shared.load.store(id, Ordering::SeqCst);
        self.shared.replaying.store(true, Ordering::SeqCst);
        let result = self.call_id(id, "session/load", params, HANDSHAKE_TIMEOUT).await;
        self.shared.replaying.store(false, Ordering::SeqCst);
        self.shared.load.store(0, Ordering::SeqCst);
        result
    }

    /// Lance un tour : la réponse de `session/prompt`, lue par le lecteur, le termine.
    async fn prompt(&self, session: &str, text: &str) -> AppResult<()> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        *self.shared.prompt.lock().unwrap() = Some((id, Instant::now()));
        self.shared.running.store(true, Ordering::SeqCst);
        let written = write_line(&self.stdin, &request(id, "session/prompt", json!({ "sessionId": session, "prompt": text_prompt(text) }))).await;
        if written.is_err() {
            self.shared.prompt.lock().unwrap().take();
            self.shared.running.store(false, Ordering::SeqCst);
        }
        written
    }

    /// `initialize`, puis `authenticate` si l'agent propose une méthode attendue.
    async fn initialize(&self) -> AppResult<Value> {
        let init = self.call("initialize", initialize_params(), HANDSHAKE_TIMEOUT).await?;
        let offered: Vec<&str> =
            init.get("authMethods").and_then(Value::as_array).into_iter().flatten().filter_map(|m| m.get("id").and_then(Value::as_str)).collect();
        let usable = |choice: &&AuthChoice| {
            offered.contains(&choice.method) && choice.env.is_none_or(|var| std::env::var_os(var).is_some_and(|v| !v.is_empty()))
        };
        if let Some(choice) = self.agent.auth.iter().find(usable) {
            self.call("authenticate", json!({ "methodId": choice.method, "_meta": { "headless": true } }), HANDSHAKE_TIMEOUT).await?;
        }
        Ok(init)
    }

    async fn kill(&self) {
        self.shared.killed.store(true, Ordering::SeqCst);
        self.child.lock().await.kill().await;
    }
}

/// Lit l'agent jusqu'à sa fin : réponses aux requêtes, événements, demandes d'accord.
async fn read(
    stdout: tokio::process::ChildStdout,
    shared: Arc<Shared>,
    stdin: Arc<tokio::sync::Mutex<Option<ChildStdin>>>,
    tail: Tail,
    ctx: ReaderContext,
) {
    let prefix: String = random_secret().chars().take(8).collect();
    let mut stream = AcpStream::new(&prefix, ctx.agent.name, ctx.agent.login);
    let events = ctx.events.clone();
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        stream.replaying = shared.replaying.load(Ordering::SeqCst);
        let mut answered: Vec<String> = Vec::new();
        for item in stream.push_line(&line) {
            match item {
                AcpItem::Response { id, result } => {
                    if shared.load.load(Ordering::SeqCst) == id {
                        shared.replaying.store(false, Ordering::SeqCst);
                    }
                    let turn = {
                        let mut slot = shared.prompt.lock().unwrap();
                        if slot.as_ref().is_some_and(|(prompt, _)| *prompt == id) { slot.take() } else { None }
                    };
                    match turn {
                        Some((_, started)) => {
                            let duration = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
                            let finished = stream.end_turn(result, duration);
                            shared.running.store(false, Ordering::SeqCst);
                            shared.approvals.lock().unwrap().clear();
                            for event in finished {
                                let _ = events.send(event);
                            }
                        }
                        None => {
                            if let Some(waiter) = shared.pending.lock().unwrap().remove(&id) {
                                let _ = waiter.send(result);
                            }
                        }
                    }
                }
                AcpItem::Permission(pending) => match automatic(&pending, &ctx) {
                    Some(decision) => {
                        answered.push(pending.request.clone());
                        if let Err(err) = write_line(&stdin, &permission_reply(&pending, decision)).await {
                            tracing::warn!(%err, agent = ctx.agent.name, "réponse d'office non transmise");
                        }
                    }
                    None => {
                        shared.approvals.lock().unwrap().insert(pending.request.clone(), pending);
                    }
                },
                AcpItem::Event(AiEvent::ApprovalRequested { request, .. }) if answered.contains(&request) => {}
                AcpItem::Event(event) => {
                    let _ = events.send(event);
                }
                AcpItem::Reply(reply) => {
                    if let Err(err) = write_line(&stdin, &reply).await {
                        tracing::warn!(%err, agent = ctx.agent.name, "réponse à l'agent non envoyée");
                    }
                }
            }
        }
    }
    shared.alive.store(false, Ordering::SeqCst);
    // Requêtes sans réponse : le processus est parti (les attentes voient le canal fermé).
    shared.pending.lock().unwrap().clear();
    shared.prompt.lock().unwrap().take();
    let killed = shared.killed.load(Ordering::SeqCst);
    if shared.running.swap(false, Ordering::SeqCst) {
        let error = (!killed).then(|| tail.crash_message(ctx.agent.name));
        if let Some(message) = &error {
            let _ = events.send(AiEvent::Error { kind: AiErrorKind::Crash, message: message.clone() });
        }
        let _ = events.send(AiEvent::TurnCompleted { ok: false, interrupted: killed, error, duration_ms: 0 });
    }
}

/// Session ACP vivante.
pub struct AcpSession {
    conn: Conn,
    session_id: String,
    /// Consignes de Cadence, placées devant le premier message d'une nouvelle session.
    preamble: Mutex<Option<String>>,
    _files: SessionFiles,
}

/// Session ouverte : identifiant, modèle en service, nouvelle (pas reprise).
struct Opened {
    session: String,
    model: Option<String>,
    fresh: bool,
}

impl AcpSession {
    pub async fn start(launch: AiLaunch, events: mpsc::UnboundedSender<AiEvent>) -> AppResult<Self> {
        let agent = agent(launch.ai).ok_or_else(|| AppError::Internal(format!("{:?} n'est pas une IA ACP", launch.ai)))?;
        std::fs::create_dir_all(&launch.cwd)?;
        if let Err(err) = staging::copy_skills_to_workdir(&launch.files, &launch.cwd) {
            tracing::warn!(%err, agent = agent.name, "skills non copiés dans le dossier de travail");
        }
        let extra = launch.model.as_deref().map(agent.model_args).unwrap_or_default();
        let conn = Conn::spawn(
            &launch.cli,
            &extra,
            ReaderContext {
                agent,
                events: events.clone(),
                background: launch.mode == SessionMode::Background,
                full: launch.permissions == Permissions::Full,
                cwd: launch.cwd.clone(),
                dirs: launch.add_dirs.clone(),
                granted: launch.granted.clone(),
            },
        )?;
        match open(&conn, &launch).await {
            Ok(opened) => {
                let _ = events.send(AiEvent::SessionStarted { native_id: opened.session.clone(), model: opened.model });
                Ok(Self {
                    conn,
                    session_id: opened.session,
                    preamble: Mutex::new(opened.fresh.then(|| staging::INSTRUCTIONS.to_string())),
                    _files: launch.files,
                })
            }
            Err(err) => {
                conn.kill().await;
                Err(err)
            }
        }
    }

    pub fn native_id(&self) -> Option<String> {
        Some(self.session_id.clone())
    }

    pub fn is_alive(&self) -> bool {
        self.conn.shared.alive.load(Ordering::SeqCst)
    }

    pub fn is_running(&self) -> bool {
        self.conn.shared.running.load(Ordering::SeqCst)
    }

    /// Nouveau tour ; les consignes de Cadence précèdent le premier d'une nouvelle session.
    pub async fn send(&self, text: &str) -> AppResult<()> {
        if !self.is_alive() {
            return Err(AppError::Internal(format!("{} s'est arrêté.", self.conn.agent.name)));
        }
        let text = match self.preamble.lock().unwrap().take() {
            Some(preamble) => format!("{preamble}\n---\n\n{text}"),
            None => text.to_string(),
        };
        self.conn.prompt(&self.session_id, &text).await
    }

    /// `session/cancel` (notification) ; les demandes d'accord en attente sont annulées, comme
    /// le veut le protocole. Le tour se termine par `stopReason: cancelled`.
    pub async fn interrupt(&self) -> AppResult<()> {
        if !self.is_running() {
            return Err(AppError::Validation(format!("Aucun tour de {} en cours.", self.conn.agent.name)));
        }
        let pending: Vec<PendingPermission> = self.conn.shared.approvals.lock().unwrap().drain().map(|(_, p)| p).collect();
        for pending in pending {
            write_line(&self.conn.stdin, &permission_cancelled(&pending)).await?;
        }
        write_line(&self.conn.stdin, &notification("session/cancel", json!({ "sessionId": self.session_id }))).await
    }

    pub async fn answer(&self, request: &str, decision: ApprovalDecision) -> AppResult<()> {
        let pending = self
            .conn
            .shared
            .approvals
            .lock()
            .unwrap()
            .remove(request)
            .ok_or_else(|| AppError::Validation("Cette demande d'approbation n'attend plus de réponse.".into()))?;
        write_line(&self.conn.stdin, &permission_reply(&pending, decision)).await
    }

    /// ACP ne pose pas de question à choix : rien n'attend de réponse.
    pub async fn answer_question(&self, _request: &str, _answers: &[QuestionAnswer]) -> AppResult<()> {
        Err(AppError::Validation("Cette question n'attend plus de réponse.".into()))
    }

    pub async fn kill(&self) {
        self.conn.kill().await;
    }

    /// Ferme stdin (l'agent s'arrête), laisse `grace`, puis tue le processus.
    pub async fn close(self, grace: Duration) {
        self.conn.stdin.lock().await.take();
        let exited = {
            let child = self.conn.child.clone();
            tokio::time::timeout(grace, async move { child.lock().await.wait().await }).await.is_ok()
        };
        if !exited {
            self.conn.kill().await;
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), self.conn.reader).await;
    }
}

/// Poignée de main, session reprise (`session/load`) ou nouvelle, modèle choisi.
async fn open(conn: &Conn, launch: &AiLaunch) -> AppResult<Opened> {
    let agent = conn.agent;
    let init = conn.initialize().await?;
    let caps = init.get("agentCapabilities").cloned().unwrap_or(Value::Null);
    let can_load = caps.get("loadSession").and_then(Value::as_bool).unwrap_or(false);
    let http = caps.pointer("/mcpCapabilities/http").and_then(Value::as_bool).unwrap_or(false);
    let token = launch.token.as_ref().map(|t| t.expose_secret().to_string());
    let (servers, passed) = mcp_servers(launch.gateway_url.as_deref(), token.as_deref(), http);
    if !passed {
        tracing::warn!(agent = agent.name, "serveurs MCP HTTP non pris en charge : outils des plugins indisponibles pour cet agent");
    }
    let mut params = json!({ "cwd": launch.cwd.display().to_string(), "mcpServers": servers });
    if !launch.add_dirs.is_empty() {
        params["additionalDirectories"] = json!(launch.add_dirs.iter().map(|d| d.display().to_string()).collect::<Vec<_>>());
    }

    let mut opened: Option<(String, Value)> = None;
    match launch.resume.as_deref() {
        Some(resume) if can_load => {
            let mut load = params.clone();
            load["sessionId"] = json!(resume);
            match conn.load(load).await {
                Ok(result) => opened = Some((resume.to_string(), result)),
                // Session introuvable (historique de la CLI nettoyé…) : nouvelle session.
                Err(err) => tracing::warn!(%err, agent = agent.name, session = resume, "session ACP non reprise"),
            }
        }
        Some(resume) => tracing::warn!(agent = agent.name, session = resume, "l'agent ne sait pas reprendre une session : nouvelle session"),
        None => {}
    }
    let fresh = opened.is_none();
    let (session, result) = match opened {
        Some(opened) => opened,
        None => {
            let result = conn.call("session/new", params, HANDSHAKE_TIMEOUT).await?;
            let id = result
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| AppError::Internal(format!("{} n'a pas ouvert de session.", agent.name)))?
                .to_string();
            (id, result)
        }
    };
    let model = select_model(conn, &session, &session_models(&result), launch.model.as_deref()).await;
    Ok(Opened { session, model, fresh })
}

/// Applique le modèle choisi (option de configuration, sinon `session/set_model`) ; renvoie le
/// modèle en service, s'il est connu.
async fn select_model(conn: &Conn, session: &str, found: &SessionModels, wanted: Option<&str>) -> Option<String> {
    let Some(wanted) = wanted else { return found.current.clone() };
    if found.current.as_deref() == Some(wanted) {
        return Some(wanted.to_string());
    }
    let name = conn.agent.name;
    match &found.control {
        ModelControl::Config(option) => {
            let params = json!({ "sessionId": session, "configId": option, "value": wanted });
            match conn.call("session/set_config_option", params, REQUEST_TIMEOUT).await {
                Ok(result) => current_model(&result).or_else(|| Some(wanted.to_string())),
                Err(err) => {
                    tracing::warn!(%err, agent = name, model = wanted, "modèle non appliqué");
                    found.current.clone()
                }
            }
        }
        ModelControl::SetModel => {
            match conn.call("session/set_model", json!({ "sessionId": session, "modelId": wanted }), REQUEST_TIMEOUT).await {
                Ok(_) => Some(wanted.to_string()),
                Err(err) => {
                    tracing::warn!(%err, agent = name, model = wanted, "modèle non appliqué");
                    found.current.clone()
                }
            }
        }
        // Pas de choix par ACP : seul l'argument de lancement a pu le passer.
        ModelControl::None if !(conn.agent.model_args)(wanted).is_empty() => Some(wanted.to_string()),
        ModelControl::None => {
            tracing::warn!(agent = name, model = wanted, "l'agent ne propose pas de choix de modèle");
            None
        }
    }
}

/// Connexion jetable (découverte des modèles, session de test) dans un dossier neutre.
fn probe_conn(ai: AiId, cli: &Path, events: mpsc::UnboundedSender<AiEvent>) -> AppResult<(Conn, PathBuf)> {
    let agent = agent(ai).ok_or_else(|| AppError::Internal(format!("{ai:?} n'est pas une IA ACP")))?;
    let dir = std::env::temp_dir().join("cadence-acp").join(agent.args.join("-"));
    std::fs::create_dir_all(&dir)?;
    let conn = Conn::spawn(
        cli,
        &[],
        ReaderContext { agent, events, background: true, full: false, cwd: dir.clone(), dirs: Vec::new(), granted: None },
    )?;
    Ok((conn, dir))
}

async fn new_probe_session(conn: &Conn, dir: &Path) -> AppResult<Value> {
    conn.initialize().await?;
    conn.call("session/new", json!({ "cwd": dir.display().to_string(), "mcpServers": [] }), HANDSHAKE_TIMEOUT).await
}

/// Modèles annoncés par l'agent à l'ouverture d'une session (sans serveur MCP, dans un dossier
/// neutre), le modèle courant marqué par défaut. Aucun appel au modèle.
pub async fn discover_models(ai: AiId, cli: &Path) -> AppResult<Vec<AiModel>> {
    let (events, _ignored) = mpsc::unbounded_channel();
    let (conn, dir) = probe_conn(ai, cli, events)?;
    let found = new_probe_session(&conn, &dir).await.map(|result| session_models(&result).models);
    conn.kill().await;
    found
}

/// Session de test : un message, une réponse complète (`TurnCompleted` réussi).
pub async fn test_prompt(ai: AiId, cli: &Path, prompt: &str) -> AppResult<()> {
    let (events, mut received) = mpsc::unbounded_channel();
    let (conn, dir) = probe_conn(ai, cli, events)?;
    let result = async {
        let session = new_probe_session(&conn, &dir).await?;
        let id = session.get("sessionId").and_then(Value::as_str).unwrap_or_default().to_string();
        conn.prompt(&id, prompt).await?;
        let mut last_error = None;
        while let Some(event) = received.recv().await {
            match event {
                AiEvent::Error { message, .. } => last_error = Some(message),
                AiEvent::TurnCompleted { ok: true, .. } => return Ok(()),
                AiEvent::TurnCompleted { error, .. } => {
                    return Err(AppError::Validation(error.or(last_error).unwrap_or_else(|| "le tour a échoué".into())));
                }
                _ => {}
            }
        }
        Err(AppError::Internal(format!("{} s'est arrêté.", conn.agent.name)))
    }
    .await;
    conn.kill().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::acp_stream::PermissionChoice;

    fn pending(kind: ApprovalKind, paths: &[&str]) -> PendingPermission {
        PendingPermission {
            id: json!(1),
            request: "r".into(),
            kind,
            options: vec![PermissionChoice { id: "y".into(), kind: "allow_once".into() }],
            paths: paths.iter().map(|p| p.to_string()).collect(),
            cadence_tool: false,
        }
    }

    fn context(background: bool, full: bool) -> ReaderContext {
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        ReaderContext {
            agent: agent(AiId::Grok).unwrap(),
            events: mpsc::unbounded_channel().0,
            background,
            full,
            cwd: PathBuf::from(root).join("sessions").join("s1"),
            dirs: vec![PathBuf::from(root).join("wt")],
            granted: None,
        }
    }

    #[test]
    fn answers_some_requests_on_its_own() {
        let root = if cfg!(windows) { "C:\\" } else { "/" };
        let in_worktree = PathBuf::from(root).join("wt").join("a.rs").display().to_string();
        let in_cwd = PathBuf::from(root).join("sessions").join("s1").join("n.md").display().to_string();
        let elsewhere = PathBuf::from(root).join("etc").join("x").display().to_string();
        let chat = context(false, false);
        assert_eq!(automatic(&pending(ApprovalKind::FileChange, &[&in_worktree]), &chat), Some(ApprovalDecision::Allow));
        assert_eq!(automatic(&pending(ApprovalKind::FileChange, &[&in_cwd]), &chat), None, "carte en « Demander »");
        assert_eq!(automatic(&pending(ApprovalKind::Command, &[]), &chat), None);
        let background = context(true, false);
        assert_eq!(automatic(&pending(ApprovalKind::FileChange, &[&in_cwd]), &background), Some(ApprovalDecision::Allow));
        assert_eq!(automatic(&pending(ApprovalKind::FileChange, &[&elsewhere]), &background), Some(ApprovalDecision::Deny));
        assert_eq!(automatic(&pending(ApprovalKind::Command, &[]), &background), Some(ApprovalDecision::Deny));
        assert_eq!(automatic(&pending(ApprovalKind::Tool, &[]), &background), Some(ApprovalDecision::Allow));
        assert_eq!(automatic(&pending(ApprovalKind::Command, &[]), &context(false, true)), Some(ApprovalDecision::Allow));
    }

    #[test]
    fn describes_the_three_agents() {
        for ai in [AiId::Antigravity, AiId::Copilot, AiId::Grok] {
            let agent = agent(ai).unwrap();
            assert!(!agent.args.is_empty() && agent.login.contains(" login"));
            assert_eq!(crate::tools::ToolId::from_ai(ai).binary(), agent.login.split(' ').next().unwrap());
        }
        assert!(agent(AiId::Codex).is_none());
        assert_eq!((agent(AiId::Copilot).unwrap().model_args)("gpt-5"), ["--model=gpt-5"]);
        assert!((agent(AiId::Grok).unwrap().model_args)("grok-5").is_empty());
    }
}
