//! Modèles proposés dans le chat, découverts auprès de chaque CLI (pas de liste figée : un
//! nouveau modèle apparaît dès que l'outil le connaît).
//!
//! - Claude Code : requête de contrôle `initialize` du mode stream-json (aucun appel au modèle),
//!   dont la réponse liste les modèles de l'abonnement (`value`, `displayName`, `description`) ;
//!   repli : les alias `opus`, `sonnet`, `haiku`.
//! - Codex CLI : méthode `model/list` de `codex app-server` (JSON-RPC sur stdio) ; repli : le
//!   cache que la CLI tient dans `$CODEX_HOME/models_cache.json`.
//! - OpenCode : `opencode models`, une ligne `fournisseur/modèle` par modèle connecté.
//! - Antigravity, Copilot, Grok (ACP) : réponse de `session/new` dans un dossier neutre
//!   (`configOptions` de catégorie `model`, ou `models.availableModels`), le modèle courant
//!   marqué par défaut ; repli : « Par défaut » seulement.
//!
//! Une découverte réussie est gardée une heure (`refresh` la relance), un échec deux minutes ;
//! l'échec donne la liste de repli avec une note. « Par défaut » (aucun modèle passé à la CLI)
//! n'est pas dans la liste : le composeur l'ajoute toujours.
//!
//! Ajouter une CLI : une fonction `discover_<cli>` (lancement, lecture) qui s'appuie sur un
//! `parse_<cli>` pur (testé), un `fallback`, et un bras dans `discover`.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};

use serde::Serialize;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    sync::Mutex,
};
use ts_rs::TS;

use super::process::{Tail, TreeChild};
use crate::{
    app_settings::AiId,
    error::{AppError, AppResult},
};

/// Un modèle proposé dans le composeur.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AiModel {
    /// Valeur passée à la CLI (`--model sonnet`, `model: gpt-5-codex`, `anthropic/claude-…`).
    pub id: String,
    /// Nom affiché (« Sonnet », « GPT-5 Codex »).
    pub label: String,
    /// Précision (fournisseur, usage, prix), quand l'outil la donne.
    pub description: Option<String>,
    /// Modèle que la CLI prend sans choix (« Par défaut »).
    pub is_default: bool,
}

/// Modèles d'une IA.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AiModels {
    pub ai: AiId,
    pub models: Vec<AiModel>,
    /// Liste lue auprès de l'outil ; faux pour la liste de repli.
    pub discovered: bool,
    /// Pourquoi la liste n'a pas pu être lue (repli).
    pub note: Option<String>,
}

const DISCOVER_TIMEOUT: Duration = Duration::from_secs(30);
const KEEP_FOUND: Duration = Duration::from_secs(60 * 60);
const KEEP_FAILED: Duration = Duration::from_secs(2 * 60);

/// Dernière liste lue pour une IA (avec son heure), verrouillée pendant une découverte.
type Slot = Arc<Mutex<Option<(Instant, AiModels)>>>;

/// Modèles de chaque IA, gardés en mémoire ; une découverte à la fois par IA.
pub struct ModelCatalog {
    slots: HashMap<AiId, Slot>,
}

impl Default for ModelCatalog {
    fn default() -> Self {
        Self { slots: AiId::ALL.iter().map(|ai| (*ai, Arc::default())).collect() }
    }
}

impl ModelCatalog {
    /// Liste déjà lue auprès de l'outil, sans attendre ni relancer de découverte.
    pub fn peek(&self, ai: AiId) -> Option<AiModels> {
        let slot = self.slots.get(&ai)?;
        let cached = slot.try_lock().ok()?;
        cached.as_ref().map(|(_, models)| models.clone()).filter(|m| m.discovered)
    }

    /// Modèles de `ai` : depuis le cache s'il est frais, sinon lus auprès de la CLI (`cli`,
    /// ou l'erreur qui dit pourquoi elle n'est pas disponible).
    pub async fn get(&self, ai: AiId, cli: AppResult<PathBuf>, refresh: bool) -> AiModels {
        let slot = self.slots[&ai].clone();
        let mut cached = slot.lock().await;
        if !refresh
            && let Some((at, models)) = cached.as_ref()
            && at.elapsed() < if models.discovered { KEEP_FOUND } else { KEEP_FAILED }
        {
            return models.clone();
        }
        let found = match cli {
            Ok(cli) => tokio::time::timeout(DISCOVER_TIMEOUT, discover(ai, &cli))
                .await
                .unwrap_or_else(|_| Err(AppError::Internal("l'outil ne répond pas".into()))),
            Err(err) => Err(err),
        };
        let models = match found {
            Ok(models) if !models.is_empty() => AiModels { ai, models, discovered: true, note: None },
            Ok(_) => fallback(ai, "l'outil n'a listé aucun modèle".into()),
            Err(err) => {
                tracing::info!(?ai, %err, "modèles non découverts, liste de repli");
                fallback(ai, err.to_string())
            }
        };
        *cached = Some((Instant::now(), models.clone()));
        models
    }
}

/// Liste de repli : les alias de Claude Code (toujours valides), rien pour les autres (le
/// composeur garde « Par défaut »).
pub fn fallback(ai: AiId, reason: String) -> AiModels {
    let models = match ai {
        AiId::ClaudeCode => [("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku")]
            .into_iter()
            .map(|(id, label)| AiModel { id: id.into(), label: label.into(), description: None, is_default: false })
            .collect(),
        AiId::Codex | AiId::Opencode | AiId::Antigravity | AiId::Copilot | AiId::Grok => Vec::new(),
    };
    AiModels { ai, models, discovered: false, note: Some(format!("Liste des modèles non lue ({reason}).")) }
}

async fn discover(ai: AiId, cli: &Path) -> AppResult<Vec<AiModel>> {
    match ai {
        AiId::ClaudeCode => discover_claude(cli).await,
        AiId::Codex => match discover_codex(cli).await {
            Ok(models) if !models.is_empty() => Ok(models),
            other => codex_cache().ok_or_else(|| other.err().unwrap_or_else(|| AppError::Internal("liste vide".into()))),
        },
        AiId::Opencode => discover_opencode(cli).await,
        AiId::Antigravity | AiId::Copilot | AiId::Grok => super::acp::discover_models(ai, cli).await,
    }
}

/// Dossier neutre des découvertes (aucun projet chargé par la CLI).
fn neutral_dir() -> PathBuf {
    let dir = std::env::temp_dir().join("cadence-models");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Lance la CLI, écrit `input` (une ligne JSON par valeur), lit ses lignes JSON jusqu'à ce que
/// `answer` en reconnaisse une ; le processus est ensuite tué.
async fn exchange<T>(
    cli: &Path,
    args: &[&str],
    input: &[Value],
    name: &'static str,
    answer: impl Fn(&Value) -> Option<AppResult<T>>,
) -> AppResult<T> {
    let mut command = super::process::command(cli);
    command
        .args(args)
        .current_dir(neutral_dir())
        .env_remove("ANTHROPIC_API_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = TreeChild::spawn(command).map_err(|e| AppError::Internal(format!("{name} ne démarre pas : {e}")))?;
    let tail = child.stderr().map(|s| Tail::follow(s, name)).unwrap_or_default();
    let mut stdin = child.stdin().ok_or_else(|| AppError::Internal(format!("entrée de {name} absente")))?;
    let stdout = child.stdout().ok_or_else(|| AppError::Internal(format!("sortie de {name} absente")))?;
    let result = async {
        for value in input {
            stdin.write_all(format!("{value}\n").as_bytes()).await?;
        }
        stdin.flush().await?;
        let mut lines = BufReader::new(stdout).lines();
        while let Some(line) = lines.next_line().await? {
            if let Ok(value) = serde_json::from_str::<Value>(line.trim())
                && let Some(found) = answer(&value)
            {
                return found;
            }
        }
        Err(AppError::Internal(tail.crash_message(name)))
    }
    .await;
    child.kill().await;
    result
}

async fn discover_claude(cli: &Path) -> AppResult<Vec<AiModel>> {
    let args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config"];
    let init = json!({ "type": "control_request", "request_id": "cadence-models", "request": { "subtype": "initialize" } });
    exchange(cli, &args, &[init], "Claude Code", |line| {
        (line.get("type")?.as_str()? == "control_response"
            && line.pointer("/response/request_id")?.as_str()? == "cadence-models")
            .then(|| match line.pointer("/response/response") {
                Some(response) => Ok(parse_claude(response)),
                None => Err(AppError::Internal(
                    line.pointer("/response/error").and_then(Value::as_str).unwrap_or("initialisation refusée").to_string(),
                )),
            })
    })
    .await
}

/// Réponse de `initialize` de Claude Code : `models[]` (`value`, `displayName`, `description`,
/// `resolvedModel`). L'entrée `default` n'est pas un modèle : elle désigne celui qu'elle résout.
pub fn parse_claude(response: &Value) -> Vec<AiModel> {
    let Some(items) = response.get("models").and_then(Value::as_array) else { return Vec::new() };
    let text = |item: &Value, key: &str| item.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let default = items.iter().find(|i| text(i, "value").as_deref() == Some("default")).and_then(|i| text(i, "resolvedModel"));
    let mut models: Vec<AiModel> = items
        .iter()
        .filter_map(|item| {
            let id = text(item, "value").filter(|v| v != "default")?;
            Some(AiModel {
                label: text(item, "displayName").unwrap_or_else(|| id.clone()),
                description: text(item, "description"),
                is_default: default.is_some() && text(item, "resolvedModel") == default,
                id,
            })
        })
        .collect();
    // Un seul « par défaut » : le premier qui résout le même modèle.
    if let Some(first) = models.iter().position(|m| m.is_default) {
        models.iter_mut().skip(first + 1).for_each(|m| m.is_default = false);
    }
    models
}

async fn discover_codex(cli: &Path) -> AppResult<Vec<AiModel>> {
    let version = env!("CARGO_PKG_VERSION");
    let input = [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "clientInfo": { "name": "cadence", "title": "Cadence", "version": version },
            "capabilities": { "experimentalApi": true, "requestAttestation": false }
        }}),
        json!({ "jsonrpc": "2.0", "method": "initialized" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "model/list", "params": { "limit": 200 } }),
    ];
    exchange(cli, &["app-server"], &input, "Codex", |line| {
        match line.get("id").and_then(Value::as_u64) {
            Some(1) => line.get("error").map(|e| Err(AppError::Internal(rpc_error(e)))),
            Some(2) => Some(match line.get("error") {
                Some(error) => Err(AppError::Internal(rpc_error(error))),
                None => Ok(parse_codex(line.get("result").unwrap_or(&Value::Null))),
            }),
            _ => None,
        }
    })
    .await
}

fn rpc_error(error: &Value) -> String {
    error.get("message").and_then(Value::as_str).unwrap_or("erreur").to_string()
}

/// Réponse de `model/list` (`data[]` : `model`/`id`, `displayName`, `description`, `isDefault`,
/// `hidden`), ou cache de la CLI (`models[]` : `slug`, `display_name`, `description`,
/// `visibility`). Les modèles cachés sont omis.
pub fn parse_codex(result: &Value) -> Vec<AiModel> {
    let items = ["data", "models", "items"].iter().find_map(|k| result.get(*k).and_then(Value::as_array));
    let text = |item: &Value, keys: &[&str]| {
        keys.iter().find_map(|k| item.get(*k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
    };
    let mut seen = std::collections::HashSet::new();
    items
        .into_iter()
        .flatten()
        .filter(|item| {
            !item.get("hidden").and_then(Value::as_bool).unwrap_or(false)
                && item.get("visibility").and_then(Value::as_str).is_none_or(|v| v == "list")
        })
        .filter_map(|item| {
            let id = text(item, &["model", "slug", "id"])?;
            seen.insert(id.clone()).then(|| AiModel {
                label: text(item, &["displayName", "display_name"]).unwrap_or_else(|| id.clone()),
                description: text(item, &["description"]),
                is_default: item.get("isDefault").or_else(|| item.get("is_default")).and_then(Value::as_bool).unwrap_or(false),
                id,
            })
        })
        .collect()
}

/// Cache des modèles tenu par Codex (`$CODEX_HOME/models_cache.json`, sinon `~/.codex`).
fn codex_cache() -> Option<Vec<AiModel>> {
    let home = std::env::var_os("CODEX_HOME").map(PathBuf::from).or_else(|| {
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(|h| PathBuf::from(h).join(".codex"))
    })?;
    let text = std::fs::read_to_string(home.join("models_cache.json")).ok()?;
    let models = parse_codex(&serde_json::from_str(&text).ok()?);
    (!models.is_empty()).then_some(models)
}

async fn discover_opencode(cli: &Path) -> AppResult<Vec<AiModel>> {
    let mut command = super::process::command(cli);
    command.arg("models").current_dir(neutral_dir()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = TreeChild::spawn(command).map_err(|e| AppError::Internal(format!("OpenCode ne démarre pas : {e}")))?;
    let tail = child.stderr().map(|s| Tail::follow(s, "opencode")).unwrap_or_default();
    let mut text = String::new();
    if let Some(mut stdout) = child.stdout() {
        stdout.read_to_string(&mut text).await?;
    }
    let status = child.wait().await?;
    let models = parse_opencode(&text);
    if models.is_empty() && !status.success() {
        return Err(AppError::Internal(tail.crash_message("OpenCode")));
    }
    Ok(models)
}

/// Sortie de `opencode models` : une ligne `fournisseur/modèle` par modèle (couleurs et lignes
/// d'information ignorées).
pub fn parse_opencode(text: &str) -> Vec<AiModel> {
    let mut seen = std::collections::HashSet::new();
    text.lines()
        .map(strip_ansi)
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty() && !line.contains(char::is_whitespace))
        .filter_map(|line| {
            let (provider, model) = line.split_once('/')?;
            if provider.is_empty() || model.is_empty() || !seen.insert(line.clone()) {
                return None;
            }
            Some(AiModel { label: model.to_string(), description: Some(provider.to_string()), is_default: false, id: line })
        })
        .collect()
}

fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// Modèle OpenCode `fournisseur/modèle` → `{ providerID, modelID }` (corps de `prompt_async`).
pub fn opencode_model(model: &str) -> Option<Value> {
    let (provider, id) = model.trim().split_once('/')?;
    (!provider.is_empty() && !id.is_empty()).then(|| json!({ "providerID": provider, "modelID": id }))
}

/// Modèle choisi d'une conversation : vide ou `default` = celui de la CLI.
pub fn chosen(model: Option<&str>) -> Option<String> {
    model.map(str::trim).filter(|m| !m.is_empty() && *m != "default").map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_models_come_from_initialize() {
        let response = json!({ "commands": [], "models": [
            { "value": "default", "resolvedModel": "claude-opus-5[1m]", "displayName": "Default (recommended)", "description": "Use the default model" },
            { "value": "opus[1m]", "resolvedModel": "claude-opus-5[1m]", "displayName": "Opus (1M context)", "description": "Opus 5 with 1M context" },
            { "value": "sonnet", "resolvedModel": "claude-sonnet-5", "displayName": "Sonnet", "description": "Sonnet 5 · Efficient" },
            { "value": "haiku", "resolvedModel": "claude-haiku-4-5-20251001", "displayName": "Haiku" },
            { "value": "  ", "displayName": "vide" }
        ]});
        let models = parse_claude(&response);
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["opus[1m]", "sonnet", "haiku"], "« default » n'est pas un modèle");
        assert!(models[0].is_default && !models[1].is_default);
        assert_eq!(models[1].label, "Sonnet");
        assert_eq!(models[2].description, None);
        assert!(parse_claude(&json!({ "commands": [] })).is_empty());
    }

    #[test]
    fn codex_models_come_from_model_list_or_its_cache() {
        let listed = json!({ "data": [
            { "id": "gpt-5-codex", "model": "gpt-5-codex", "displayName": "GPT-5 Codex", "description": "Optimisé code", "isDefault": true },
            { "id": "gpt-5", "model": "gpt-5", "displayName": "GPT-5", "isDefault": false },
            { "id": "interne", "model": "interne", "hidden": true },
            { "id": "gpt-5", "model": "gpt-5" }
        ], "nextCursor": null });
        let models = parse_codex(&listed);
        assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["gpt-5-codex", "gpt-5"]);
        assert!(models[0].is_default && models[0].label == "GPT-5 Codex");
        let cache = json!({ "fetched_at": "2026-12-01", "models": [
            { "slug": "gpt-5.2-codex", "display_name": "GPT-5.2 Codex", "visibility": "list" },
            { "slug": "codex-auto-review", "visibility": "hide" }
        ]});
        let models = parse_codex(&cache);
        assert_eq!(models.len(), 1);
        assert_eq!((models[0].id.as_str(), models[0].label.as_str()), ("gpt-5.2-codex", "GPT-5.2 Codex"));
        assert!(parse_codex(&Value::Null).is_empty());
    }

    #[test]
    fn opencode_models_are_provider_slash_model_lines() {
        let text = "\u{1b}[32manthropic/claude-sonnet-5\u{1b}[0m\nopenai/gpt-5\n\nopenrouter/meta/llama-4\nINFO chargement des fournisseurs\nopenai/gpt-5\n/rien\n";
        let models = parse_opencode(text);
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["anthropic/claude-sonnet-5", "openai/gpt-5", "openrouter/meta/llama-4"]);
        assert_eq!(models[0].label, "claude-sonnet-5");
        assert_eq!(models[2].description.as_deref(), Some("openrouter"));
        assert_eq!(opencode_model("openrouter/meta/llama-4"), Some(json!({ "providerID": "openrouter", "modelID": "meta/llama-4" })));
        assert_eq!(opencode_model("sans-fournisseur"), None);
    }

    #[test]
    fn fallback_and_chosen_model() {
        let claude = fallback(AiId::ClaudeCode, "absent".into());
        assert!(!claude.discovered && claude.note.as_deref().is_some_and(|n| n.contains("absent")));
        assert_eq!(claude.models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["opus", "sonnet", "haiku"]);
        assert!(fallback(AiId::Opencode, "x".into()).models.is_empty());
        assert_eq!(chosen(Some(" sonnet ")), Some("sonnet".into()));
        assert_eq!(chosen(Some("default")), None);
        assert_eq!(chosen(Some("")), None);
        assert_eq!(chosen(None), None);
    }

    /// Contre les vraies CLI : `CADENCE_MODELS_<IA>=<chemin> cargo test -- --ignored models`.
    #[tokio::test]
    #[ignore = "lance les CLI installées"]
    async fn discovers_the_installed_clis() {
        for (ai, var) in [(AiId::ClaudeCode, "CADENCE_MODELS_CLAUDE"), (AiId::Codex, "CADENCE_MODELS_CODEX"), (AiId::Opencode, "CADENCE_MODELS_OPENCODE")] {
            let Some(cli) = std::env::var_os(var) else { continue };
            let models = ModelCatalog::default().get(ai, Ok(PathBuf::from(cli)), true).await;
            println!("{ai:?} : découverts={} note={:?}", models.discovered, models.note);
            for m in &models.models {
                println!("  {}{} — {} ({:?})", m.id, if m.is_default { " [défaut]" } else { "" }, m.label, m.description);
            }
        }
    }

    #[tokio::test]
    async fn a_missing_cli_gives_the_fallback_and_is_cached() {
        let catalog = ModelCatalog::default();
        let models = catalog.get(AiId::ClaudeCode, Err(AppError::Validation("Claude Code est introuvable".into())), false).await;
        assert!(!models.discovered && models.models.len() == 3);
        // En cache : pas de nouvelle tentative avec un chemin, même invalide.
        let again = catalog.get(AiId::ClaudeCode, Ok(PathBuf::from("/nulle/part/claude")), false).await;
        assert_eq!(again, models);
    }
}
