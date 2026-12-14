//! Lecture du protocole ACP (Agent Client Protocol, version 1 : JSON-RPC 2.0 sur la sortie
//! standard de l'agent, un objet par ligne), commun aux CLI pilotées par `ai::acp` : réponses aux
//! requêtes de Cadence, `session/update` traduits en `AiEvent`, demandes d'accord
//! (`session/request_permission`) à relayer, autres requêtes de l'agent refusées. Lecture
//! tolérante : champs et variantes inconnus ignorés (référence : agentclientprotocol.com).
//!
//! Correspondances :
//! - `agent_message_chunk` → `MessageDelta`, puis `MessageCompleted` avant un appel d'outil et en
//!   fin de tour (un message par segment de texte) ;
//! - `agent_thought_chunk` → un `Reasoning` par bloc de réflexion (morceaux regroupés) ;
//! - `tool_call` / `tool_call_update` → `Command` (genre `execute`), sinon `ToolStarted` /
//!   `ToolCompleted`, et `FileChanged` pour les modifications (`edit`, `delete`, `move`, diffs) ;
//! - `plan` → `Plan` ; réponse de `session/prompt` → `TurnCompleted` (`stopReason`).

use std::collections::HashMap;

use serde_json::{Value, json};

use super::{
    events::{AiErrorKind, AiEvent, ApprovalDecision, ApprovalKind, FileChange, PlanItem, PlanStatus, ToolSource, truncate},
    models::AiModel,
};

/// Version du protocole demandée à l'agent.
pub const PROTOCOL_VERSION: u64 = 1;

/// Code JSON-RPC d'ACP « authentification requise ».
pub const AUTH_REQUIRED: i64 = -32000;

/// Erreur JSON-RPC renvoyée par l'agent.
#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn of(error: &Value) -> Self {
        Self {
            code: error.get("code").and_then(Value::as_i64).unwrap_or(0),
            message: str_of(error, "message").unwrap_or("erreur JSON-RPC").to_string(),
            data: error.get("data").filter(|d| !d.is_null()).cloned(),
        }
    }

    /// Message et précision éventuelle (`data.details`, `data.message` ou `data` texte).
    pub fn text(&self) -> String {
        let detail = self.data.as_ref().and_then(|d| {
            d.as_str().or_else(|| str_of(d, "details")).or_else(|| str_of(d, "message")).map(str::to_string)
        });
        match detail {
            Some(detail) if !detail.is_empty() && detail != self.message => format!("{} ({detail})", self.message),
            _ => self.message.clone(),
        }
    }

    pub fn kind(&self) -> AiErrorKind {
        error_kind(self.code, &self.text())
    }
}

/// Connexion absente ou expirée, quota atteint, ou autre erreur.
pub fn error_kind(code: i64, message: &str) -> AiErrorKind {
    let lower = message.to_lowercase();
    let auth = ["authenticat", "unauthorized", "not logged in", "log in", "login", "sign in", "credential", "401"];
    let quota = ["quota", "rate limit", "usage limit", "resource_exhausted", "429", "insufficient credit", "out of credits"];
    if code == AUTH_REQUIRED || auth.iter().any(|w| lower.contains(w)) {
        AiErrorKind::Auth
    } else if quota.iter().any(|w| lower.contains(w)) {
        AiErrorKind::Quota
    } else {
        AiErrorKind::Other
    }
}

/// Message lisible d'une erreur de l'agent `name` (connexion : la commande `login` à lancer).
pub fn error_message(error: &RpcError, name: &str, login: &str) -> String {
    match error.kind() {
        AiErrorKind::Auth => {
            format!("{name} n'est pas connecté : lancez « {login} » dans un terminal (ou Réglages › IA de code), puis relancez le message.")
        }
        AiErrorKind::Quota => format!("Quota de {name} atteint : {}", error.text()),
        _ => format!("{name} : {}", error.text()),
    }
}

/// Choix proposé par une demande d'accord (`PermissionOption`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionChoice {
    pub id: String,
    /// `allow_once`, `allow_always`, `reject_once`, `reject_always`.
    pub kind: String,
}

/// Demande d'accord en attente de la réponse de l'utilisateur.
#[derive(Debug, Clone, PartialEq)]
pub struct PendingPermission {
    /// Identifiant de la requête JSON-RPC, renvoyé tel quel.
    pub id: Value,
    pub request: String,
    pub kind: ApprovalKind,
    pub options: Vec<PermissionChoice>,
    /// Fichiers visés (emplacements et diffs de l'appel d'outil).
    pub paths: Vec<String>,
    /// Outil servi par la passerelle de Cadence.
    pub cadence_tool: bool,
}

/// Option retenue pour une décision : la même famille d'abord (`allow_once` pour « Autoriser »,
/// `allow_always` pour « Pour la session », `reject_once` pour « Refuser »), sinon la première
/// option de la famille (autoriser ou refuser).
pub fn choose_option(options: &[PermissionChoice], decision: ApprovalDecision) -> Option<&str> {
    let (preferred, family) = match decision {
        ApprovalDecision::Allow => ("allow_once", "allow_"),
        ApprovalDecision::AllowSession => ("allow_always", "allow_"),
        ApprovalDecision::Deny => ("reject_once", "reject_"),
    };
    options
        .iter()
        .find(|o| o.kind == preferred)
        .or_else(|| options.iter().find(|o| o.kind.starts_with(family)))
        .map(|o| o.id.as_str())
}

/// Réponse à `session/request_permission` ; sans option de la bonne famille (refus impossible),
/// la demande est annulée.
pub fn permission_reply(pending: &PendingPermission, decision: ApprovalDecision) -> Value {
    let outcome = match choose_option(&pending.options, decision) {
        Some(option) => json!({ "outcome": "selected", "optionId": option }),
        None => json!({ "outcome": "cancelled" }),
    };
    json!({ "jsonrpc": "2.0", "id": pending.id, "result": { "outcome": outcome } })
}

/// Réponse d'une demande d'accord annulée (tour interrompu).
pub fn permission_cancelled(pending: &PendingPermission) -> Value {
    json!({ "jsonrpc": "2.0", "id": pending.id, "result": { "outcome": { "outcome": "cancelled" } } })
}

/// Requête de Cadence.
pub fn request(id: u64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

/// Notification de Cadence (sans réponse).
pub fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

/// Contenu d'un `session/prompt` : un bloc de texte.
pub fn text_prompt(text: &str) -> Value {
    json!([{ "type": "text", "text": text }])
}

/// Paramètres de `initialize` : ni système de fichiers ni terminal fournis par Cadence (l'agent
/// utilise les siens).
pub fn initialize_params() -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
        "clientInfo": { "name": "cadence", "title": "Cadence", "version": env!("CARGO_PKG_VERSION") }
    })
}

/// Serveurs MCP de `session/new` : la passerelle de Cadence (HTTP, jeton en en-tête) si l'agent
/// accepte les serveurs HTTP (`agentCapabilities.mcpCapabilities.http`). `false` en second :
/// passerelle non transmise (agent sans HTTP).
pub fn mcp_servers(gateway_url: Option<&str>, token: Option<&str>, http: bool) -> (Value, bool) {
    match (gateway_url, token) {
        (Some(url), Some(token)) if http => (
            json!([{
                "type": "http",
                "name": "cadence",
                "url": url,
                "headers": [{ "name": "Authorization", "value": format!("Bearer {token}") }]
            }]),
            true,
        ),
        (Some(_), _) => (json!([]), false),
        (None, _) => (json!([]), true),
    }
}

/// Comment choisir le modèle d'une session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelControl {
    /// Option de configuration de catégorie `model` (`session/set_config_option`).
    Config(String),
    /// Ancienne méthode instable `session/set_model` (champ `models` de la réponse).
    SetModel,
    None,
}

/// Modèles annoncés à l'ouverture d'une session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionModels {
    pub models: Vec<AiModel>,
    pub current: Option<String>,
    pub control: ModelControl,
}

/// Modèles d'une réponse de `session/new` ou `session/load` : `configOptions` (catégorie
/// `model`, type `select`, options à plat ou groupées), sinon `models` (`availableModels`,
/// `currentModelId`, forme de Gemini CLI). Le modèle courant est marqué par défaut.
pub fn session_models(result: &Value) -> SessionModels {
    let text = |v: &Value, k: &str| str_of(v, k).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    if let Some(option) = model_option(result) {
        let current = text(option, "currentValue");
        let mut models = Vec::new();
        let mut push = |item: &Value, group: Option<&str>| {
            let Some(id) = text(item, "value") else { return };
            if models.iter().any(|m: &AiModel| m.id == id) {
                return;
            }
            let description = text(item, "description").or_else(|| group.map(str::to_string));
            models.push(AiModel {
                label: text(item, "name").unwrap_or_else(|| id.clone()),
                description,
                is_default: current.as_deref() == Some(id.as_str()),
                id,
            });
        };
        for item in option.get("options").and_then(Value::as_array).into_iter().flatten() {
            match item.get("options").and_then(Value::as_array) {
                Some(grouped) => {
                    let group = str_of(item, "name").or_else(|| str_of(item, "group"));
                    grouped.iter().for_each(|o| push(o, group));
                }
                None => push(item, None),
            }
        }
        let id = text(option, "id").unwrap_or_else(|| "model".into());
        return SessionModels { models, current, control: ModelControl::Config(id) };
    }
    if let Some(state) = result.get("models").filter(|m| m.is_object()) {
        let current = text(state, "currentModelId");
        let models: Vec<AiModel> = state
            .get("availableModels")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let id = text(m, "modelId").or_else(|| text(m, "id"))?;
                Some(AiModel {
                    label: text(m, "name").unwrap_or_else(|| id.clone()),
                    description: text(m, "description"),
                    is_default: current.as_deref() == Some(id.as_str()),
                    id,
                })
            })
            .collect();
        return SessionModels { models, current, control: ModelControl::SetModel };
    }
    SessionModels { models: Vec::new(), current: None, control: ModelControl::None }
}

/// Option de configuration du modèle (`category: "model"`, à défaut `id: "model"`).
fn model_option(result: &Value) -> Option<&Value> {
    let options = result.get("configOptions")?.as_array()?;
    let select = |o: &&Value| str_of(o, "type").is_none_or(|t| t == "select");
    options
        .iter()
        .filter(select)
        .find(|o| str_of(o, "category") == Some("model"))
        .or_else(|| options.iter().filter(select).find(|o| str_of(o, "id") == Some("model")))
}

/// Modèle courant d'une liste `configOptions` (réponse de `session/set_config_option`).
pub fn current_model(result: &Value) -> Option<String> {
    model_option(result).and_then(|o| str_of(o, "currentValue")).map(str::to_string)
}

/// Appel d'outil suivi pendant le tour.
#[derive(Debug, Clone, Default)]
struct ToolState {
    kind: String,
    title: String,
    name: Option<String>,
    raw_input: Value,
    raw_output: Value,
    locations: Vec<String>,
    /// Diffs : chemin, fichier créé (`oldText` absent).
    diffs: Vec<(String, bool)>,
    /// Textes du contenu (`type: content`).
    texts: Vec<String>,
    status: String,
    announced: bool,
    done: bool,
}

impl ToolState {
    /// Fusionne un `tool_call` ou un `tool_call_update` (absent ou nul : inchangé).
    fn merge(&mut self, update: &Value) {
        if let Some(kind) = str_of(update, "kind") {
            self.kind = kind.to_string();
        }
        if let Some(title) = str_of(update, "title") {
            self.title = title.to_string();
        }
        if let Some(name) = str_of(update, "name") {
            self.name = Some(name.to_string());
        }
        if let Some(status) = str_of(update, "status") {
            self.status = status.to_string();
        }
        if let Some(input) = update.get("rawInput").filter(|v| !v.is_null()) {
            self.raw_input = input.clone();
        }
        if let Some(output) = update.get("rawOutput").filter(|v| !v.is_null()) {
            self.raw_output = output.clone();
        }
        if let Some(locations) = update.get("locations").and_then(Value::as_array) {
            self.locations = locations.iter().filter_map(|l| str_of(l, "path").map(str::to_string)).collect();
        }
        if let Some(content) = update.get("content").and_then(Value::as_array) {
            self.diffs.clear();
            self.texts.clear();
            for block in content {
                match str_of(block, "type") {
                    Some("diff") => {
                        if let Some(path) = str_of(block, "path") {
                            let created = block.get("oldText").is_none_or(Value::is_null);
                            self.diffs.push((path.to_string(), created));
                        }
                    }
                    Some("content") => {
                        if let Some(text) = block.get("content").and_then(|c| str_of(c, "text")) {
                            self.texts.push(text.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    fn approval_kind(&self) -> ApprovalKind {
        match self.kind.as_str() {
            "execute" => ApprovalKind::Command,
            "edit" | "delete" | "move" => ApprovalKind::FileChange,
            _ => ApprovalKind::Tool,
        }
    }

    /// Ligne de commande d'un appel `execute` : `rawInput.command` (texte ou liste), sinon le
    /// titre (souvent la commande elle-même).
    fn command(&self) -> String {
        let from_input = match self.raw_input.get("command") {
            Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
            Some(Value::Array(parts)) => {
                let parts: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
                (!parts.is_empty()).then(|| parts.join(" "))
            }
            _ => None,
        };
        from_input.unwrap_or_else(|| self.title.trim().trim_matches('`').to_string())
    }

    /// Outil de la passerelle (`mcp__cadence__<plugin>__<outil>`), reconnu à son nom, son titre
    /// ou son identifiant ; `None` pour un outil natif ou d'un autre serveur.
    fn cadence_tool(&self, call: &str) -> Option<String> {
        [self.name.as_deref(), Some(self.title.as_str()), Some(call)].into_iter().flatten().find_map(cadence_exposed)
    }

    /// Nom de l'outil tel que le chat le montre.
    fn display_name(&self, call: &str) -> String {
        self.cadence_tool(call)
            .or_else(|| self.name.clone())
            .or_else(|| (!self.title.is_empty()).then(|| self.title.clone()))
            .unwrap_or_else(|| if self.kind.is_empty() { "outil".into() } else { self.kind.clone() })
    }

    fn paths(&self) -> Vec<String> {
        let mut paths = self.locations.clone();
        for (path, _) in &self.diffs {
            if !paths.contains(path) {
                paths.push(path.clone());
            }
        }
        paths
    }

    fn output_text(&self) -> Option<String> {
        if !self.texts.is_empty() {
            return Some(self.texts.join("\n"));
        }
        match &self.raw_output {
            Value::String(s) => Some(s.clone()),
            Value::Object(_) => ["output", "stdout", "result", "text"].iter().find_map(|k| str_of(&self.raw_output, k)).map(str::to_string),
            _ => None,
        }
    }

    fn exit_code(&self) -> i32 {
        let code = ["exitCode", "exit_code", "code"].iter().find_map(|k| self.raw_output.get(*k).and_then(Value::as_i64));
        // Sans code rendu par l'agent : 0 si l'appel a réussi, 1 s'il a échoué.
        code.map(|c| c as i32).unwrap_or(if self.status == "failed" { 1 } else { 0 })
    }
}

/// `<plugin>__<outil>` d'un nom d'outil de la passerelle, sous les formes que prennent les agents
/// (`mcp__cadence__…`, `cadence__…` pour le cœur, `cadence_…`, `cadence-…`, `cadence/…`, ou un
/// titre « gestion-projet__list_issues (cadence MCP Server) »).
pub fn cadence_exposed(text: &str) -> Option<String> {
    let valid = |token: &str| {
        crate::gateway::scope::split(token).is_some()
            && token.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            && !token.starts_with('_')
    };
    text.split(|c: char| c.is_whitespace() || "()[]{}`'\"«»:,".contains(c)).find_map(|token| {
        let token = token.trim_matches(|c: char| c == '.' || c == '/');
        if token.starts_with("mcp__") && !token.starts_with("mcp__cadence__") {
            return None; // outil d'un autre serveur MCP
        }
        let stripped = token
            .strip_prefix("mcp__cadence__")
            .or_else(|| token.strip_prefix("cadence/"))
            .or_else(|| token.strip_prefix("cadence."))
            .or_else(|| token.strip_prefix("cadence-"))
            .or_else(|| token.strip_prefix("cadence_").filter(|rest| !rest.starts_with('_')))
            .unwrap_or(token);
        valid(stripped).then(|| format!("mcp__cadence__{stripped}"))
    })
}

/// Ce qu'une ligne de l'agent demande à la session.
#[derive(Debug, Clone, PartialEq)]
pub enum AcpItem {
    /// Réponse à une requête de Cadence.
    Response { id: u64, result: Result<Value, RpcError> },
    Event(AiEvent),
    /// Demande d'accord relayée au chat (l'événement `ApprovalRequested` suit).
    Permission(PendingPermission),
    /// Requête de l'agent que Cadence ne traite pas : réponse immédiate.
    Reply(Value),
}

/// État de lecture d'une session ACP.
#[derive(Debug)]
pub struct AcpStream {
    /// Préfixe des identifiants de messages et de demandes (uniques d'un processus à l'autre).
    prefix: String,
    name: &'static str,
    login: &'static str,
    next_message: u32,
    /// Message en cours : identifiant, texte reçu.
    message: Option<(String, String)>,
    thought: String,
    tools: HashMap<String, ToolState>,
    /// Historique rejoué par `session/load` : ignoré.
    pub replaying: bool,
    /// Contexte annoncé par `usage_update` (`used`, `size`), stable depuis juin 2026.
    context: Option<(u32, Option<u32>)>,
    /// Jetons des appels du tour (`token_usage`, brouillon du protocole) : entrée, sortie, cache.
    turn_tokens: [u32; 3],
}

fn str_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

/// Texte d'un bloc de contenu (`{ type: "text", text }`) ; les autres blocs sont ignorés.
fn content_text(content: Option<&Value>) -> Option<&str> {
    let content = content?;
    match str_of(content, "type") {
        Some("text") | None => str_of(content, "text"),
        _ => None,
    }
}

impl AcpStream {
    /// `name` et `login` servent aux messages d'erreur (« lancez « copilot login » »).
    pub fn new(prefix: &str, name: &'static str, login: &'static str) -> Self {
        Self {
            prefix: prefix.to_string(),
            name,
            login,
            next_message: 0,
            message: None,
            thought: String::new(),
            tools: HashMap::new(),
            replaying: false,
            context: None,
            turn_tokens: [0; 3],
        }
    }

    /// Traduit une ligne de l'agent.
    pub fn push_line(&mut self, line: &str) -> Vec<AcpItem> {
        let Ok(message) = serde_json::from_str::<Value>(line.trim()) else { return Vec::new() };
        let method = str_of(&message, "method");
        let params = message.get("params").unwrap_or(&Value::Null);
        match (method, message.get("id").filter(|id| !id.is_null())) {
            (None, Some(id)) => {
                let Some(id) = id.as_u64() else { return Vec::new() };
                let result = match message.get("error") {
                    Some(error) => Err(RpcError::of(error)),
                    None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                };
                vec![AcpItem::Response { id, result }]
            }
            (Some("session/request_permission"), Some(id)) => self.permission(id.clone(), params),
            (Some(method), Some(id)) => vec![AcpItem::Reply(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("{method} n'est pas pris en charge par Cadence") }
            }))],
            (Some("session/update"), None) if !self.replaying => {
                self.update(params.get("update").unwrap_or(&Value::Null)).into_iter().map(AcpItem::Event).collect()
            }
            _ => Vec::new(),
        }
    }

    fn flush_thought(&mut self) -> Option<AiEvent> {
        let text = std::mem::take(&mut self.thought);
        let text = text.trim();
        (!text.is_empty()).then(|| AiEvent::Reasoning { text: text.to_string() })
    }

    fn flush_message(&mut self) -> Option<AiEvent> {
        let (message, text) = self.message.take()?;
        (!text.trim().is_empty()).then_some(AiEvent::MessageCompleted { message, text })
    }

    fn update(&mut self, update: &Value) -> Vec<AiEvent> {
        match str_of(update, "sessionUpdate") {
            Some("usage_update") => {
                let used = super::events::saturating_u32(update.get("used"));
                let size = update.get("size").and_then(Value::as_u64).map(|n| u32::try_from(n).unwrap_or(u32::MAX));
                if used > 0 {
                    self.context = Some((used, size));
                }
                Vec::new()
            }
            Some("token_usage") => {
                let usage = update.get("usage").unwrap_or(&Value::Null);
                let n = |k: &str| super::events::saturating_u32(usage.get(k));
                for (slot, value) in self.turn_tokens.iter_mut().zip([n("inputTokens"), n("outputTokens"), n("cachedReadTokens")]) {
                    *slot = slot.saturating_add(value);
                }
                Vec::new()
            }
            Some("agent_message_chunk") => {
                let Some(text) = content_text(update.get("content")).filter(|t| !t.is_empty()) else { return Vec::new() };
                let mut events: Vec<AiEvent> = self.flush_thought().into_iter().collect();
                if self.message.is_none() {
                    self.next_message += 1;
                    self.message = Some((format!("{}-m{}", self.prefix, self.next_message), String::new()));
                }
                let (id, buffer) = self.message.as_mut().expect("message ouvert");
                buffer.push_str(text);
                events.push(AiEvent::MessageDelta { message: id.clone(), text: text.to_string() });
                events
            }
            Some("agent_thought_chunk") => {
                if let Some(text) = content_text(update.get("content")) {
                    self.thought.push_str(text);
                }
                Vec::new()
            }
            Some("tool_call") | Some("tool_call_update") => {
                let Some(call) = str_of(update, "toolCallId").map(str::to_string) else { return Vec::new() };
                let announced = {
                    let state = self.tools.entry(call.clone()).or_default();
                    state.merge(update);
                    state.announced
                };
                let mut events: Vec<AiEvent> = Vec::new();
                if !announced {
                    events.extend(self.thought_and_message());
                }
                events.extend(self.tool_events(&call));
                events
            }
            Some("plan") => {
                let items = update
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|entries| {
                        entries
                            .iter()
                            .filter_map(|e| {
                                let status = match str_of(e, "status") {
                                    Some("completed") => PlanStatus::Completed,
                                    Some("in_progress") => PlanStatus::InProgress,
                                    _ => PlanStatus::Pending,
                                };
                                Some(PlanItem { text: str_of(e, "content")?.to_string(), status })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let mut events: Vec<AiEvent> = self.flush_thought().into_iter().collect();
                events.push(AiEvent::Plan { items });
                events
            }
            _ => Vec::new(),
        }
    }

    /// Réflexion et message en cours, terminés avant un appel d'outil.
    fn thought_and_message(&mut self) -> Vec<AiEvent> {
        self.flush_thought().into_iter().chain(self.flush_message()).collect()
    }

    /// Annonce d'un appel, puis sa fin quand son état est final.
    fn tool_events(&mut self, call: &str) -> Vec<AiEvent> {
        let Some(state) = self.tools.get_mut(call) else { return Vec::new() };
        let mut events = Vec::new();
        let execute = state.kind == "execute";
        if !state.announced {
            state.announced = true;
            if execute {
                events.push(AiEvent::Command { call: call.into(), command: state.command(), exit_code: None, output: None });
            } else {
                let name = state.display_name(call);
                events.push(AiEvent::ToolStarted {
                    call: call.into(),
                    source: match state.cadence_tool(call) {
                        Some(tool) => ToolSource::from_claude_name(&tool),
                        None => ToolSource::Builtin,
                    },
                    name,
                    input: state.raw_input.clone(),
                });
            }
        }
        let finished = matches!(state.status.as_str(), "completed" | "failed");
        if finished && !state.done {
            state.done = true;
            let ok = state.status == "completed";
            if execute {
                events.push(AiEvent::Command {
                    call: call.into(),
                    command: state.command(),
                    exit_code: Some(state.exit_code()),
                    output: Some(state.output_text().map(|t| truncate(&t)).unwrap_or_default()),
                });
            } else {
                events.push(AiEvent::ToolCompleted {
                    call: call.into(),
                    ok,
                    summary: state.output_text().map(|t| truncate(&t)),
                    output: Some(state.raw_output.clone()).filter(|o| o.is_object() || o.is_array()),
                });
                if ok {
                    events.extend(file_changes(state));
                }
            }
        }
        events
    }

    fn permission(&mut self, id: Value, params: &Value) -> Vec<AcpItem> {
        let tool_call = params.get("toolCall").unwrap_or(&Value::Null);
        let call = str_of(tool_call, "toolCallId").unwrap_or_default().to_string();
        let mut state = self.tools.get(&call).cloned().unwrap_or_default();
        state.merge(tool_call);
        if !call.is_empty() {
            // Garde ce que la demande apprend de l'appel, sans l'annoncer (son `tool_call` suit).
            let known = self.tools.entry(call.clone()).or_default();
            let announced = (known.announced, known.done);
            *known = state.clone();
            (known.announced, known.done) = announced;
        }
        let kind = state.approval_kind();
        let cadence = state.cadence_tool(&call);
        let command = (kind == ApprovalKind::Command).then(|| state.command());
        let title = match kind {
            ApprovalKind::Command => command.clone().unwrap_or_default(),
            _ if !state.title.is_empty() => state.title.clone(),
            ApprovalKind::FileChange => "Modifier des fichiers".into(),
            ApprovalKind::Tool => state.display_name(&call),
        };
        let options = params
            .get("options")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|o| Some(PermissionChoice { id: str_of(o, "optionId")?.into(), kind: str_of(o, "kind").unwrap_or_default().into() }))
            .collect();
        let raw = match &id {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let request = format!("{}-p{raw}", self.prefix);
        let mut detail = json!({ "toolCall": tool_call, "options": params.get("options").cloned().unwrap_or(Value::Null) });
        if let Some(command) = &command {
            detail["command"] = json!(command);
        }
        let tool = match kind {
            ApprovalKind::Tool => Some(cadence.clone().unwrap_or_else(|| state.display_name(&call))),
            _ => None,
        };
        vec![
            AcpItem::Permission(PendingPermission {
                id,
                request: request.clone(),
                kind,
                options,
                paths: state.paths(),
                cadence_tool: cadence.is_some(),
            }),
            AcpItem::Event(AiEvent::ApprovalRequested { request, kind, title, detail, tool, scope: None }),
        ]
    }

    /// Fin du tour (réponse de `session/prompt`) : message et réflexion en cours, consommation
    /// (`usage`, champ instable), erreur éventuelle, `TurnCompleted`.
    pub fn end_turn(&mut self, result: Result<Value, RpcError>, duration_ms: u32) -> Vec<AiEvent> {
        let mut events = self.thought_and_message();
        self.tools.clear();
        match result {
            Ok(value) => {
                let mut tokens = std::mem::take(&mut self.turn_tokens);
                if let Some(usage) = value.get("usage").filter(|u| u.is_object()) {
                    let n = |k: &str| super::events::saturating_u32(usage.get(k));
                    tokens = [n("inputTokens"), n("outputTokens"), n("cachedReadTokens")];
                }
                let context = self.context.take();
                if tokens[0] > 0 || tokens[1] > 0 || context.is_some() {
                    events.push(AiEvent::Usage {
                        input_tokens: tokens[0],
                        output_tokens: tokens[1],
                        cost_usd: None,
                        cached_tokens: (tokens[2] > 0).then_some(tokens[2]),
                        context_tokens: context.map(|c| c.0),
                        context_window: context.and_then(|c| c.1),
                    });
                }
                let stop = str_of(&value, "stopReason").unwrap_or("end_turn");
                let completed = |ok, interrupted, error| AiEvent::TurnCompleted { ok, interrupted, error, duration_ms };
                match stop {
                    "cancelled" => events.push(completed(false, true, None)),
                    "refusal" => {
                        let message = format!("{} a refusé de poursuivre ce tour.", self.name);
                        events.push(AiEvent::Error { kind: AiErrorKind::Other, message: message.clone() });
                        events.push(completed(false, false, Some(message)));
                    }
                    // `end_turn`, `max_tokens`, `max_turn_requests` : le tour s'est terminé.
                    _ => events.push(completed(true, false, None)),
                }
            }
            Err(error) => {
                let message = error_message(&error, self.name, self.login);
                events.push(AiEvent::Error { kind: error.kind(), message: message.clone() });
                events.push(AiEvent::TurnCompleted { ok: false, interrupted: false, error: Some(message), duration_ms });
            }
        }
        events
    }
}

/// Fichiers touchés par un appel réussi : diffs (créé ou modifié), sinon emplacements selon le
/// genre (`delete` → supprimé, `edit` / `move` → modifié).
fn file_changes(state: &ToolState) -> Vec<AiEvent> {
    if !state.diffs.is_empty() {
        return state
            .diffs
            .iter()
            .map(|(path, created)| AiEvent::FileChanged {
                path: path.clone(),
                change: if *created { FileChange::Added } else { FileChange::Modified },
            })
            .collect();
    }
    let change = match state.kind.as_str() {
        "delete" => FileChange::Deleted,
        "edit" | "move" => FileChange::Modified,
        _ => return Vec::new(),
    };
    state.locations.iter().map(|path| AiEvent::FileChanged { path: path.clone(), change }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream() -> AcpStream {
        AcpStream::new("t", "Grok Build", "grok login")
    }

    fn events(stream: &mut AcpStream, lines: &[Value]) -> Vec<AiEvent> {
        lines
            .iter()
            .flat_map(|l| stream.push_line(&l.to_string()))
            .filter_map(|i| if let AcpItem::Event(e) = i { Some(e) } else { None })
            .collect()
    }

    fn update(update: Value) -> Value {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1", "update": update } })
    }

    fn chunk(kind: &str, text: &str) -> Value {
        update(json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } }))
    }

    #[test]
    fn reads_a_turn_with_text_thoughts_tools_and_a_plan() {
        let mut s = stream();
        let got = events(
            &mut s,
            &[
                chunk("agent_thought_chunk", "Je "),
                chunk("agent_thought_chunk", "réfléchis."),
                chunk("agent_message_chunk", "Je lance "),
                chunk("agent_message_chunk", "la commande."),
                update(json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "title": "`ls -la`", "kind": "execute", "status": "pending", "rawInput": { "command": ["ls", "-la"] } })),
                update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed", "content": [{ "type": "content", "content": { "type": "text", "text": "a.txt" } }] })),
                update(json!({ "sessionUpdate": "tool_call", "toolCallId": "c2", "title": "Écrire notes.md", "kind": "edit", "status": "in_progress", "locations": [{ "path": "/w/notes.md" }] })),
                update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c2", "status": "completed", "content": [{ "type": "diff", "path": "/w/notes.md", "oldText": null, "newText": "x" }] })),
                update(json!({ "sessionUpdate": "plan", "entries": [{ "content": "Lire", "priority": "high", "status": "completed" }, { "content": "Écrire", "priority": "low", "status": "in_progress" }] })),
                chunk("agent_message_chunk", "Fini."),
                update(json!({ "sessionUpdate": "available_commands_update", "availableCommands": [] })),
                chunk("user_message_chunk", "ignoré"),
            ],
        );
        assert_eq!(got[0], AiEvent::Reasoning { text: "Je réfléchis.".into() });
        assert_eq!(got[1], AiEvent::MessageDelta { message: "t-m1".into(), text: "Je lance ".into() });
        assert_eq!(got[3], AiEvent::MessageCompleted { message: "t-m1".into(), text: "Je lance la commande.".into() });
        assert_eq!(got[4], AiEvent::Command { call: "c1".into(), command: "ls -la".into(), exit_code: None, output: None });
        assert_eq!(got[5], AiEvent::Command { call: "c1".into(), command: "ls -la".into(), exit_code: Some(0), output: Some("a.txt".into()) });
        assert!(matches!(&got[6], AiEvent::ToolStarted { name, source: ToolSource::Builtin, .. } if name == "Écrire notes.md"));
        assert!(matches!(&got[7], AiEvent::ToolCompleted { ok: true, .. }));
        assert_eq!(got[8], AiEvent::FileChanged { path: "/w/notes.md".into(), change: FileChange::Added });
        assert!(matches!(&got[9], AiEvent::Plan { items } if items.len() == 2 && items[1].status == PlanStatus::InProgress));
        assert_eq!(got[10], AiEvent::MessageDelta { message: "t-m2".into(), text: "Fini.".into() });
        assert_eq!(got.len(), 11);

        let end = s.end_turn(Ok(json!({ "stopReason": "end_turn", "usage": { "inputTokens": 120, "outputTokens": 8 } })), 900);
        assert_eq!(end[0], AiEvent::MessageCompleted { message: "t-m2".into(), text: "Fini.".into() });
        assert!(matches!(end[1], AiEvent::Usage { input_tokens: 120, output_tokens: 8, .. }));
        assert_eq!(end[2], AiEvent::TurnCompleted { ok: true, interrupted: false, error: None, duration_ms: 900 });
    }

    #[test]
    fn recognizes_gateway_tools_and_failed_calls() {
        let mut s = stream();
        let got = events(
            &mut s,
            &[
                update(json!({ "sessionUpdate": "tool_call", "toolCallId": "m1", "title": "exemple__echo (cadence MCP Server)", "kind": "other", "status": "pending", "rawInput": { "text": "x" } })),
                update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "m1", "status": "failed", "rawOutput": { "error": "boom" }, "content": [{ "type": "content", "content": { "type": "text", "text": "boom" } }] })),
                update(json!({ "sessionUpdate": "tool_call", "toolCallId": "m2", "name": "cadence-cadence__run_report", "title": "Rapport", "kind": "other", "status": "completed" })),
            ],
        );
        assert!(matches!(&got[0], AiEvent::ToolStarted { source: ToolSource::Cadence { plugin, tool }, name, .. }
            if plugin == "exemple" && tool == "echo" && name == "mcp__cadence__exemple__echo"));
        assert!(matches!(&got[1], AiEvent::ToolCompleted { ok: false, summary: Some(s), output: Some(_), .. } if s == "boom"));
        assert!(matches!(&got[2], AiEvent::ToolStarted { name, .. } if name == "mcp__cadence__cadence__run_report"));
        assert!(matches!(&got[3], AiEvent::ToolCompleted { ok: true, .. }));
        assert_eq!(cadence_exposed("mcp__cadence__gestion-projet__list_issues").as_deref(), Some("mcp__cadence__gestion-projet__list_issues"));
        assert_eq!(cadence_exposed("Lire le fichier a.txt"), None);
        assert_eq!(cadence_exposed("__init__"), None);
        assert_eq!(cadence_exposed("mcp__github__search"), None);
    }

    #[test]
    fn relays_permission_requests_and_answers_with_the_right_option() {
        let mut s = stream();
        s.push_line(
            &update(json!({ "sessionUpdate": "tool_call", "toolCallId": "e1", "title": "Modifier a.rs", "kind": "edit", "status": "pending", "locations": [{ "path": "/wt/a.rs" }] }))
                .to_string(),
        );
        let options = json!([
            { "optionId": "yes", "name": "Autoriser", "kind": "allow_once" },
            { "optionId": "always", "name": "Toujours", "kind": "allow_always" },
            { "optionId": "no", "name": "Refuser", "kind": "reject_once" }
        ]);
        let line = json!({ "jsonrpc": "2.0", "id": 4, "method": "session/request_permission", "params": { "sessionId": "s1", "toolCall": { "toolCallId": "e1" }, "options": options } });
        let items = s.push_line(&line.to_string());
        let AcpItem::Permission(pending) = &items[0] else { panic!("{items:?}") };
        assert_eq!((pending.request.as_str(), pending.kind), ("t-p4", ApprovalKind::FileChange));
        assert_eq!(pending.paths, ["/wt/a.rs"]);
        assert!(matches!(&items[1], AcpItem::Event(AiEvent::ApprovalRequested { title, tool: None, .. }) if title == "Modifier a.rs"));
        assert_eq!(permission_reply(pending, ApprovalDecision::Allow)["result"]["outcome"]["optionId"], "yes");
        assert_eq!(permission_reply(pending, ApprovalDecision::AllowSession)["result"]["outcome"]["optionId"], "always");
        assert_eq!(permission_reply(pending, ApprovalDecision::Deny)["result"]["outcome"]["optionId"], "no");
        assert_eq!(permission_reply(pending, ApprovalDecision::Deny)["id"], 4);
        assert_eq!(permission_cancelled(pending)["result"]["outcome"]["outcome"], "cancelled");

        // Repli dans la famille ; sans option de refus, la demande est annulée.
        let only = [PermissionChoice { id: "ok".into(), kind: "allow_always".into() }];
        assert_eq!(choose_option(&only, ApprovalDecision::Allow), Some("ok"));
        assert_eq!(choose_option(&only, ApprovalDecision::Deny), None);

        // Commande : titre = commande, `detail.command` lu par les accords de session.
        let line = json!({ "jsonrpc": "2.0", "id": "r2", "method": "session/request_permission", "params": { "sessionId": "s1", "toolCall": { "toolCallId": "x1", "kind": "execute", "title": "Run", "rawInput": { "command": "git status" } }, "options": options } });
        let items = s.push_line(&line.to_string());
        let AcpItem::Event(AiEvent::ApprovalRequested { request, kind, title, detail, .. }) = &items[1] else { panic!("{items:?}") };
        assert_eq!((request.as_str(), *kind, title.as_str()), ("t-pr2", ApprovalKind::Command, "git status"));
        assert_eq!(detail["command"], "git status");
        // Outil MCP : nom de la passerelle, pour les règles du chat (N12).
        let line = json!({ "jsonrpc": "2.0", "id": 9, "method": "session/request_permission", "params": { "sessionId": "s1", "toolCall": { "toolCallId": "x2", "title": "gestion-projet__create_issue" }, "options": options } });
        let items = s.push_line(&line.to_string());
        assert!(matches!(&items[0], AcpItem::Permission(p) if p.cadence_tool && p.kind == ApprovalKind::Tool));
        assert!(matches!(&items[1], AcpItem::Event(AiEvent::ApprovalRequested { tool: Some(t), .. }) if t == "mcp__cadence__gestion-projet__create_issue"));
    }

    #[test]
    fn refuses_other_requests_and_reads_responses() {
        let mut s = stream();
        let items = s.push_line(r#"{"jsonrpc":"2.0","id":3,"method":"fs/read_text_file","params":{"path":"/a"}}"#);
        assert!(matches!(&items[0], AcpItem::Reply(v) if v["error"]["code"] == -32601 && v["id"] == 3));
        let items = s.push_line(r#"{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}"#);
        assert!(matches!(&items[0], AcpItem::Response { id: 2, result: Ok(v) } if v["sessionId"] == "s1"));
        let items = s.push_line(r#"{"jsonrpc":"2.0","id":5,"error":{"code":-32000,"message":"Authentication required"}}"#);
        let AcpItem::Response { result: Err(error), .. } = &items[0] else { panic!("{items:?}") };
        assert_eq!(error.kind(), AiErrorKind::Auth);
        assert!(error_message(error, "Grok Build", "grok login").contains("« grok login »"));
        assert_eq!(error_kind(-32603, "Rate limit exceeded (429)"), AiErrorKind::Quota);
        assert_eq!(error_kind(-32603, "Internal error"), AiErrorKind::Other);
        assert!(s.push_line("pas du json").is_empty());

        // Historique rejoué par `session/load` : ignoré.
        s.replaying = true;
        assert!(s.push_line(&chunk("agent_message_chunk", "ancien").to_string()).is_empty());
    }

    #[test]
    fn ends_turns_by_stop_reason() {
        let mut s = stream();
        assert_eq!(
            s.end_turn(Ok(json!({ "stopReason": "cancelled" })), 5),
            [AiEvent::TurnCompleted { ok: false, interrupted: true, error: None, duration_ms: 5 }]
        );
        let refusal = s.end_turn(Ok(json!({ "stopReason": "refusal" })), 5);
        assert!(matches!(&refusal[1], AiEvent::TurnCompleted { ok: false, error: Some(_), .. }));
        assert!(matches!(s.end_turn(Ok(json!({ "stopReason": "max_tokens" })), 5)[0], AiEvent::TurnCompleted { ok: true, .. }));
        let failed = s.end_turn(Err(RpcError { code: -32000, message: "Authentication required".into(), data: None }), 5);
        assert!(matches!(&failed[0], AiEvent::Error { kind: AiErrorKind::Auth, .. }));
        assert!(matches!(&failed[1], AiEvent::TurnCompleted { ok: false, interrupted: false, error: Some(_), .. }));
    }

    #[test]
    fn reads_models_from_config_options_or_the_models_field() {
        let config = json!({ "sessionId": "s", "configOptions": [
            { "id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": "ask", "options": [{ "value": "ask", "name": "Ask" }] },
            { "id": "llm", "name": "Modèle", "category": "model", "type": "select", "currentValue": "grok-5", "options": [
                { "group": "xai", "name": "xAI", "options": [{ "value": "grok-5", "name": "Grok 5" }, { "value": "grok-5-mini", "name": "Grok 5 mini", "description": "Rapide" }] },
                { "value": "autre", "name": "Autre" }
            ] }
        ]});
        let found = session_models(&config);
        assert_eq!(found.control, ModelControl::Config("llm".into()));
        assert_eq!(found.current.as_deref(), Some("grok-5"));
        assert_eq!(found.models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["grok-5", "grok-5-mini", "autre"]);
        assert!(found.models[0].is_default && !found.models[1].is_default);
        assert_eq!(found.models[0].description.as_deref(), Some("xAI"));
        assert_eq!(found.models[1].description.as_deref(), Some("Rapide"));
        assert_eq!(current_model(&config).as_deref(), Some("grok-5"));

        let gemini = json!({ "sessionId": "s", "models": { "currentModelId": "gemini-3-pro", "availableModels": [
            { "modelId": "gemini-3-pro", "name": "Gemini 3 Pro" }, { "modelId": "gemini-3-flash", "name": "Gemini 3 Flash", "description": "Rapide" }
        ]}});
        let found = session_models(&gemini);
        assert_eq!(found.control, ModelControl::SetModel);
        assert_eq!(found.models.len(), 2);
        assert!(found.models[0].is_default);
        assert_eq!(session_models(&json!({ "sessionId": "s" })).control, ModelControl::None);
    }

    #[test]
    fn passes_the_gateway_only_over_http() {
        let (servers, ok) = mcp_servers(Some("http://127.0.0.1:5000/mcp"), Some("jeton"), true);
        assert!(ok);
        assert_eq!(servers[0]["type"], "http");
        assert_eq!(servers[0]["headers"][0], json!({ "name": "Authorization", "value": "Bearer jeton" }));
        let (servers, ok) = mcp_servers(Some("http://127.0.0.1:5000/mcp"), Some("jeton"), false);
        assert!(!ok && servers == json!([]));
        assert_eq!(mcp_servers(None, None, false), (json!([]), true));
    }
}
