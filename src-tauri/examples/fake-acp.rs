//! `fake-acp` : agent ACP (Agent Client Protocol, JSON-RPC sur stdio) pour les tests de
//! l'adaptateur `ai::acp` et du chat (aucun appel réseau, aucun compte).
//!
//! Les arguments de lancement choisissent la variante imitée :
//! - `acp` (Antigravity) : pas de `loadSession`, pas de serveur MCP HTTP, modèles par
//!   `configOptions` ;
//! - `--acp` (Copilot) : `loadSession`, MCP HTTP, modèles par `configOptions`, `--model=<id>` lu ;
//! - `agent stdio` (Grok) : `loadSession`, MCP HTTP, `authenticate` (`cached_token`) exigé avant
//!   `session/new` / `session/load`, modèles par le champ instable `models` (`session/set_model`).
//!
//! Selon le message reçu (les consignes de Cadence qui précèdent le premier message, séparées
//! par `---`, sont retirées) :
//! - par défaut : « écho : <message> » (« écho [reprise <id>] : … » après `session/load`), en
//!   plusieurs morceaux, précédé d'une réflexion ;
//! - « consignes » : « consignes : oui | non » (consignes de Cadence reçues avec ce message) ;
//! - « approbation » : appel `edit` de `<cwd>/ok.txt` et demande d'accord ; répond « autorisé
//!   (<option>) », « refusé (<option>) » ou « annulé » ;
//! - « commande » : appel `execute` (`git status`) et demande d'accord ; « commande : autorisé |
//!   refusé » ;
//! - « outil » : appel d'un outil de la passerelle (`exemple__echo`), sans demande ;
//! - « plan » : un plan de deux étapes, puis « plan fait » ;
//! - « long » : diffuse jusqu'à `session/cancel` (fin `cancelled`) ;
//! - « modèle » : « modèle : <modèle courant> » ;
//! - « mcp » : « mcp : <nom> (<type>, jeton|sans jeton) … » ou « mcp : aucun » ;
//! - « skills » : « skills : <dossiers de .cadence/skills> » ;
//! - « auth » : erreur -32000 « Authentication required » en réponse au prompt ;
//! - « plante » : écrit sur stderr et quitte (code 1).

use std::{
    io::{BufRead, Write},
    sync::mpsc,
    time::Duration,
};

use serde_json::{Value, json};

fn emit(value: Value) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{value}").unwrap();
    out.flush().unwrap();
}

#[derive(Clone, Copy, PartialEq)]
enum Flavor {
    Antigravity,
    Copilot,
    Grok,
}

struct Agent {
    flavor: Flavor,
    session: String,
    resumed: bool,
    model: String,
    authenticated: bool,
    mcp: Vec<Value>,
    cwd: String,
    next_request: u64,
    rx: mpsc::Receiver<Value>,
}

const MODELS: [(&str, &str); 2] = [("fake-pro", "Fake Pro"), ("fake-mini", "Fake Mini")];

impl Agent {
    fn update(&self, update: Value) {
        emit(json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": self.session, "update": update } }));
    }

    fn chunk(&self, kind: &str, text: &str) {
        self.update(json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } }));
    }

    fn say(&self, text: &str) {
        for (i, word) in text.split(' ').enumerate() {
            self.chunk("agent_message_chunk", &if i == 0 { word.to_string() } else { format!(" {word}") });
        }
    }

    fn models(&self) -> Value {
        match self.flavor {
            Flavor::Grok => json!({ "models": {
                "currentModelId": self.model,
                "availableModels": MODELS.iter().map(|(id, name)| json!({ "modelId": id, "name": name })).collect::<Vec<_>>()
            }}),
            _ => json!({ "configOptions": [
                { "id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": "default", "options": [{ "value": "default", "name": "Défaut" }] },
                { "id": "model", "name": "Modèle", "category": "model", "type": "select", "currentValue": self.model,
                  "options": MODELS.iter().map(|(id, name)| json!({ "value": id, "name": name })).collect::<Vec<_>>() }
            ]}),
        }
    }

    /// Requête vers Cadence ; attend sa réponse (les autres messages reçus entre-temps sont
    /// ignorés, sauf `session/cancel`, renvoyé en `None`).
    fn ask(&mut self, method: &str, params: Value) -> Option<Value> {
        self.next_request += 1;
        let id = format!("req-{}", self.next_request);
        emit(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        loop {
            let message = self.rx.recv().ok()?;
            if message.get("id") == Some(&json!(id)) {
                return Some(message.get("result").cloned().unwrap_or(Value::Null));
            }
            if message.get("method").and_then(Value::as_str) == Some("session/cancel") {
                return None;
            }
        }
    }

    /// Demande d'accord pour l'appel `call` ; `(famille, option)` choisie, `None` si annulée.
    fn permission(&mut self, call: Value) -> Option<(String, String)> {
        let options = json!([
            { "optionId": "allow-once", "name": "Autoriser", "kind": "allow_once" },
            { "optionId": "allow-always", "name": "Toujours autoriser", "kind": "allow_always" },
            { "optionId": "reject-once", "name": "Refuser", "kind": "reject_once" }
        ]);
        let session = self.session.clone();
        let result = self.ask("session/request_permission", json!({ "sessionId": session, "toolCall": call, "options": options }))?;
        let outcome = result.get("outcome")?;
        if outcome.get("outcome").and_then(Value::as_str) != Some("selected") {
            return None;
        }
        let option = outcome.get("optionId").and_then(Value::as_str).unwrap_or_default().to_string();
        let family = if option.starts_with("allow") { "autorisé" } else { "refusé" };
        Some((family.to_string(), option))
    }

    /// Un tour ; renvoie `stopReason` ou une erreur JSON-RPC.
    fn prompt(&mut self, text: &str) -> Result<&'static str, Value> {
        let (preamble, text) = match text.rsplit_once("\n---\n\n") {
            Some((_, rest)) => (true, rest.trim().to_string()),
            None => (false, text.trim().to_string()),
        };
        let first = text.split_whitespace().next().unwrap_or_default().to_string();
        match first.as_str() {
            "consignes" => self.say(&format!("consignes : {}", if preamble { "oui" } else { "non" })),
            "approbation" => {
                let path = format!("{}/ok.txt", self.cwd.trim_end_matches(['/', '\\']));
                self.update(json!({ "sessionUpdate": "tool_call", "toolCallId": "edit-1", "title": "Écrire ok.txt", "kind": "edit", "status": "pending", "locations": [{ "path": path }] }));
                match self.permission(json!({ "toolCallId": "edit-1" })) {
                    Some((family, option)) => {
                        let done = if family == "autorisé" {
                            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "edit-1", "status": "completed", "content": [{ "type": "diff", "path": path, "oldText": null, "newText": "ok" }] })
                        } else {
                            json!({ "sessionUpdate": "tool_call_update", "toolCallId": "edit-1", "status": "failed" })
                        };
                        self.update(done);
                        self.say(&format!("{family} ({option})"));
                    }
                    None => return Ok("cancelled"),
                }
            }
            "commande" => {
                let call = json!({ "toolCallId": "cmd-1", "title": "git status", "kind": "execute", "status": "pending", "rawInput": { "command": "git status" } });
                let mut announce = call.clone();
                announce["sessionUpdate"] = json!("tool_call");
                self.update(announce);
                match self.permission(call) {
                    Some((family, _)) => {
                        let status = if family == "autorisé" { "completed" } else { "failed" };
                        self.update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "cmd-1", "status": status,
                            "content": [{ "type": "content", "content": { "type": "text", "text": "On branch main" } }], "rawOutput": { "exitCode": if status == "completed" { 0 } else { 1 } } }));
                        self.say(&format!("commande : {family}"));
                    }
                    None => return Ok("cancelled"),
                }
            }
            "outil" => {
                self.update(json!({ "sessionUpdate": "tool_call", "toolCallId": "mcp-1", "title": "exemple__echo (cadence MCP Server)", "kind": "other", "status": "in_progress", "rawInput": { "text": "bonjour" } }));
                self.update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "mcp-1", "status": "completed", "content": [{ "type": "content", "content": { "type": "text", "text": "bonjour" } }] }));
                self.say("outil : bonjour");
            }
            "plan" => {
                self.update(json!({ "sessionUpdate": "plan", "entries": [
                    { "content": "Lire", "priority": "high", "status": "completed" },
                    { "content": "Écrire", "priority": "medium", "status": "in_progress" }
                ]}));
                self.say("plan fait");
            }
            "long" => {
                let mut n = 0;
                loop {
                    n += 1;
                    self.chunk("agent_message_chunk", &format!("morceau {n} "));
                    match self.rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(message) if message.get("method").and_then(Value::as_str) == Some("session/cancel") => return Ok("cancelled"),
                        Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => std::process::exit(0),
                    }
                    if n > 400 {
                        return Ok("end_turn");
                    }
                }
            }
            "modèle" => self.say(&format!("modèle : {}", self.model)),
            "mcp" => {
                let servers: Vec<String> = self
                    .mcp
                    .iter()
                    .map(|s| {
                        let auth = s["headers"].as_array().into_iter().flatten().any(|h| {
                            h["name"] == "Authorization" && h["value"].as_str().is_some_and(|v| v.starts_with("Bearer ") && v.len() > 7)
                        });
                        format!("{} ({}, {})", s["name"].as_str().unwrap_or("?"), s["type"].as_str().unwrap_or("stdio"), if auth { "jeton" } else { "sans jeton" })
                    })
                    .collect();
                self.say(&format!("mcp : {}", if servers.is_empty() { "aucun".into() } else { servers.join(" | ") }));
            }
            "skills" => {
                let dir = std::path::Path::new(&self.cwd).join(".cadence").join("skills");
                let mut names: Vec<String> = std::fs::read_dir(&dir)
                    .map(|entries| entries.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
                    .unwrap_or_default();
                names.sort();
                self.say(&format!("skills : {}", if names.is_empty() { "aucun".into() } else { names.join(" | ") }));
            }
            "auth" => return Err(json!({ "code": -32000, "message": "Authentication required" })),
            "plante" => {
                eprintln!("fake-acp : plantage demandé");
                std::process::exit(1);
            }
            _ => {
                self.chunk("agent_thought_chunk", "Je réponds ");
                self.chunk("agent_thought_chunk", "par un écho.");
                let reply = if self.resumed { format!("écho [reprise {}] : {text}", self.session) } else { format!("écho : {text}") };
                self.say(&reply);
            }
        }
        Ok("end_turn")
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let flavor = if args.iter().any(|a| a == "stdio") {
        Flavor::Grok
    } else if args.iter().any(|a| a == "--acp") {
        Flavor::Copilot
    } else {
        Flavor::Antigravity
    };
    let model = args.iter().find_map(|a| a.strip_prefix("--model=")).unwrap_or("fake-pro").to_string();

    let (tx, rx) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if let Ok(value) = serde_json::from_str::<Value>(&line)
                && tx.send(value).is_err()
            {
                break;
            }
        }
    });
    let mut agent = Agent {
        flavor,
        session: String::new(),
        resumed: false,
        model,
        authenticated: false,
        mcp: Vec::new(),
        cwd: std::env::current_dir().unwrap().display().to_string(),
        next_request: 0,
        rx,
    };
    let can_load = flavor != Flavor::Antigravity;

    while let Ok(message) = agent.rx.recv() {
        let Some(method) = message.get("method").and_then(Value::as_str).map(str::to_string) else { continue };
        let id = message.get("id").cloned();
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let reply = |result: Result<Value, Value>| {
            let Some(id) = id.clone() else { return };
            match result {
                Ok(result) => emit(json!({ "jsonrpc": "2.0", "id": id, "result": result })),
                Err(error) => emit(json!({ "jsonrpc": "2.0", "id": id, "error": error })),
            }
        };
        let needs_auth = flavor == Flavor::Grok && !agent.authenticated;
        let auth_error = json!({ "code": -32000, "message": "Authentication required" });
        match method.as_str() {
            "initialize" => reply(Ok(json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": can_load,
                    "promptCapabilities": { "image": false, "audio": false, "embeddedContext": false },
                    "mcpCapabilities": { "http": flavor != Flavor::Antigravity, "sse": false }
                },
                "agentInfo": { "name": "fake-acp", "version": "0.1.0" },
                "authMethods": if flavor == Flavor::Grok { json!([{ "id": "cached_token", "name": "Jeton en cache" }]) } else { json!([]) }
            }))),
            "authenticate" => {
                agent.authenticated = params["methodId"] == "cached_token";
                reply(if agent.authenticated { Ok(json!({})) } else { Err(auth_error) });
            }
            "session/new" | "session/load" if needs_auth => reply(Err(auth_error)),
            "session/new" => {
                agent.session = "fake-acp-1".into();
                agent.resumed = false;
                agent.mcp = params["mcpServers"].as_array().cloned().unwrap_or_default();
                agent.cwd = params["cwd"].as_str().map(str::to_string).unwrap_or(agent.cwd.clone());
                let mut result = agent.models();
                result["sessionId"] = json!(agent.session);
                reply(Ok(result));
            }
            "session/load" if can_load => {
                agent.session = params["sessionId"].as_str().unwrap_or("?").to_string();
                agent.resumed = true;
                agent.mcp = params["mcpServers"].as_array().cloned().unwrap_or_default();
                agent.cwd = params["cwd"].as_str().map(str::to_string).unwrap_or(agent.cwd.clone());
                // Historique rejoué avant la réponse (le client doit l'ignorer).
                agent.chunk("user_message_chunk", "ancienne question");
                agent.chunk("agent_message_chunk", "ancienne réponse");
                reply(Ok(agent.models()));
            }
            "session/set_config_option" if flavor != Flavor::Grok => {
                agent.model = params["value"].as_str().unwrap_or_default().to_string();
                reply(Ok(json!({ "configOptions": agent.models()["configOptions"] })));
            }
            "session/set_model" if flavor == Flavor::Grok => {
                agent.model = params["modelId"].as_str().unwrap_or_default().to_string();
                reply(Ok(json!({})));
            }
            "session/prompt" => {
                let text = params["prompt"].as_array().into_iter().flatten().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("");
                let result = agent.prompt(&text);
                reply(result.map(|stop| json!({ "stopReason": stop, "usage": { "inputTokens": 10, "outputTokens": 3 } })));
            }
            "session/cancel" => {}
            _ if id.is_some() => reply(Err(json!({ "code": -32601, "message": format!("{method} inconnu") }))),
            _ => {}
        }
    }
}
