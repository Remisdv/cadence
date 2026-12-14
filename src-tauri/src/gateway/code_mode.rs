//! Économie de tokens côté passerelle.
//!
//! **Résultats compacts** (`compact`) : le texte JSON d'un résultat d'outil de plugin est
//! réécrit sans espaces ni `null`, et un résultat très long est tronqué avec une consigne de
//! filtrer.
//!
//! **« Petit token »** (code mode, expérimental), d'après « Code execution with MCP »
//! (Anthropic, nov. 2025) et « Code Mode » (Cloudflare, sept. 2025) : au lieu d'appeler les
//! outils un à un (chaque résultat passant par le contexte du modèle), l'IA écrit un script qui
//! les enchaîne et ne renvoie que ce qui compte.
//! - `cadence__search_tools` : outils appelables depuis un script (noms, puis schémas à la
//!   demande : divulgation progressive) ;
//! - `cadence__execute` : exécute du JavaScript dans un bac à sable QuickJS embarqué (ni
//!   fichiers, ni réseau, ni minuteries ; mémoire, durée, nombre d'appels et taille de sortie
//!   bornés). Le script n'appelle que les outils **en lecture seule** : ceux qui écrivent restent
//!   des appels directs, avec leurs approbations.
//!
//! En code mode, `tools/list` ne présente plus les outils de plugins en lecture seule (ils
//! passent par le script) ; les outils qui écrivent et ceux du cœur restent listés.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use rmcp::model::{CallToolResult, ContentBlock, JsonObject, Tool, ToolAnnotations};
use serde_json::{Value, json};

use super::{
    scope::{self, CORE, exposed},
    server::GatewayContext,
};

/// Nom (sans préfixe) de l'outil de recherche du code mode.
pub const SEARCH: &str = "search_tools";
/// Nom (sans préfixe) de l'outil d'exécution du code mode.
pub const EXECUTE: &str = "execute";

/// Taille au-delà de laquelle un résultat compacté est tronqué (caractères).
pub const MAX_RESULT_CHARS: usize = 40_000;
/// Sortie d'un script (valeur rendue et journal), en caractères.
pub const MAX_SCRIPT_OUTPUT: usize = 20_000;
/// Temps de calcul JavaScript d'un script (hors attente des outils).
pub const SCRIPT_CPU: Duration = Duration::from_secs(20);
/// Durée totale d'un script, appels d'outils compris.
pub const SCRIPT_WALL: Duration = Duration::from_secs(300);
/// Appels d'outils d'un script.
pub const MAX_NESTED_CALLS: usize = 60;
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;

/* ---------- Résultats compacts ---------- */

/// Retire les `null` d'une valeur JSON (récursivement).
fn strip_nulls(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.retain(|_, v| !v.is_null());
            map.values_mut().for_each(strip_nulls);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_nulls),
        _ => {}
    }
}

/// Coupe `text` à `max` caractères (frontière de caractère), avec la consigne de filtrer.
fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let total = text.chars().count();
    let kept: String = text.chars().take(max).collect();
    format!(
        "{kept}\n[… tronqué par Cadence (économie de tokens) : {total} caractères au total. Refais l'appel avec des filtres \
         plus précis ou une page plus petite.]"
    )
}

/// Compacte un texte : JSON réécrit sans espaces ni `null`, puis tronqué au besoin.
pub fn compact_text(text: &str) -> String {
    let trimmed = text.trim();
    let rewritten = if trimmed.starts_with('{') || trimmed.starts_with('[') {
        match serde_json::from_str::<Value>(trimmed) {
            Ok(mut value) => {
                strip_nulls(&mut value);
                value.to_string()
            }
            Err(_) => text.to_string(),
        }
    } else {
        text.to_string()
    };
    cut(&rewritten, MAX_RESULT_CHARS)
}

/// Résultat d'outil compacté (blocs texte et contenu structuré).
pub fn compact(mut result: CallToolResult) -> CallToolResult {
    for block in result.content.iter_mut() {
        if let ContentBlock::Text(text) = block {
            text.text = compact_text(&text.text);
        }
    }
    if let Some(structured) = result.structured_content.as_mut() {
        strip_nulls(structured);
    }
    result
}

/* ---------- Outils du code mode ---------- */

fn tool(name: &str, description: &str, input: Value) -> Tool {
    let mut tool = Tool::new(exposed(CORE, name), description.to_string(), Arc::new(input.as_object().cloned().unwrap_or_default()));
    tool.annotations = Some(ToolAnnotations::new().read_only(true).destructive(false));
    tool
}

/// Définitions de `cadence__search_tools` et `cadence__execute`.
pub fn tools() -> Vec<Tool> {
    vec![
        tool(
            SEARCH,
            "Code mode : liste les outils de plugins en lecture seule appelables depuis `cadence__execute`. Sans \
             `query`, leurs noms ; avec `query` (mots du nom ou de la description) ou `detail: \"full\"`, leur \
             description et leur schéma d'entrée. Les outils qui écrivent ne sont pas ici : appelle-les directement.",
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Mots à chercher (vide : tous)." },
                    "plugin": { "type": "string", "description": "Limiter à un plugin." },
                    "detail": { "type": "string", "enum": ["names", "full"], "description": "`names` (défaut sans requête) ou `full`." }
                }
            }),
        ),
        tool(
            EXECUTE,
            "Code mode : exécute un script JavaScript qui enchaîne des outils de plugins en lecture seule, et ne \
             rend que ce qui compte (seule la valeur rendue et le journal entrent dans ton contexte : filtre, \
             agrège, résume dans le script). Corps d'une fonction async : `const r = await call(\"<plugin>__<outil>\", \
             { … })` ou `await tools[\"<plugin>\"].<outil>({ … })` ; `console.log(…)` ; `return <valeur JSON>`. Pas de \
             fichiers, de réseau ni de minuteries ; 60 appels et 20 s de calcul au plus. Trouve les outils avec \
             `cadence__search_tools`.",
            json!({
                "type": "object",
                "required": ["code"],
                "properties": {
                    "code": { "type": "string", "description": "Corps d'une fonction async JavaScript." }
                }
            }),
        ),
    ]
}

/// Noms exposés des outils du code mode.
pub fn names() -> Vec<String> {
    [SEARCH, EXECUTE].iter().map(|name| exposed(CORE, name)).collect()
}

/// Paragraphe ajouté aux consignes du cœur quand le code mode est actif.
pub const INSTRUCTIONS: &str = "
## Code mode (économie de tokens)

Les outils de plugins en lecture seule ne sont pas listés directement : trouve-les avec
`cadence__search_tools`, puis appelle-les dans un script `cadence__execute` qui enchaîne les appels
et ne rend que le nécessaire (filtre et résume dans le script plutôt que de lire des résultats
entiers). Les outils qui écrivent restent des appels directs.
";

/// Outils de plugins en lecture seule (nom exposé → définition), dans l'ordre des plugins.
pub async fn read_only_tools(ctx: &GatewayContext) -> BTreeMap<String, Tool> {
    let mut out = BTreeMap::new();
    for plugin in (ctx.plugins)().into_iter().filter(|p| p.has_server) {
        let Ok(tools) = ctx.host.tools(&plugin.id).await else { continue };
        for tool in scope::expose_plugin_tools(&plugin.id, tools) {
            if !scope::writes(&tool) {
                out.insert(tool.name.to_string(), tool);
            }
        }
    }
    out
}

fn text_result(text: String) -> CallToolResult {
    CallToolResult::success(vec![ContentBlock::text(text)])
}

fn error_result(text: String) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(text)])
}

/// `cadence__search_tools`.
pub async fn search(ctx: &GatewayContext, args: &JsonObject) -> CallToolResult {
    let query = args.get("query").and_then(Value::as_str).unwrap_or_default().trim().to_lowercase();
    let plugin = args.get("plugin").and_then(Value::as_str).unwrap_or_default();
    let full = args.get("detail").and_then(Value::as_str).map(|d| d == "full").unwrap_or(!query.is_empty());
    let words: Vec<&str> = query.split_whitespace().collect();
    let tools = read_only_tools(ctx).await;
    let found: Vec<&Tool> = tools
        .values()
        .filter(|t| plugin.is_empty() || scope::split(&t.name).is_some_and(|(p, _)| p == plugin))
        .filter(|t| {
            let haystack = format!("{} {}", t.name, t.description.as_deref().unwrap_or_default()).to_lowercase();
            words.iter().all(|w| haystack.contains(w))
        })
        .collect();
    if found.is_empty() {
        return text_result(if tools.is_empty() {
            "Aucun outil de plugin en lecture seule n'est disponible.".into()
        } else {
            format!("Aucun outil ne correspond. Outils disponibles : {}.", tools.keys().cloned().collect::<Vec<_>>().join(", "))
        });
    }
    let lines: Vec<String> = found
        .iter()
        .map(|t| {
            let description = t.description.as_deref().unwrap_or_default();
            if full {
                let schema = Value::Object((*t.input_schema).clone());
                format!("{} — {}\n  entrée : {}", t.name, description.trim(), schema)
            } else {
                format!("{} — {}", t.name, description.lines().next().unwrap_or_default().trim())
            }
        })
        .collect();
    text_result(lines.join("\n"))
}

/// Valeur JSON d'un résultat d'outil pour le script : contenu structuré, sinon texte (JSON
/// relu quand c'en est).
fn script_value(result: &CallToolResult) -> Value {
    if let Some(structured) = &result.structured_content {
        return structured.clone();
    }
    let text = result.content.iter().filter_map(|b| b.as_text().map(|t| t.text.as_str())).collect::<Vec<_>>().join("\n");
    serde_json::from_str(&text).unwrap_or(Value::String(text))
}

/// Préambule du script : `call`, `tools`, `console`.
const PRELUDE: &str = r#"
const __logs = [];
const __fmt = (v) => typeof v === "string" ? v : (() => { try { return JSON.stringify(v); } catch (e) { return String(v); } })();
const console = { log: (...a) => { __logs.push(a.map(__fmt).join(" ")); }, info: (...a) => console.log(...a), warn: (...a) => console.log(...a), error: (...a) => console.log(...a) };
globalThis.console = console;
async function call(name, args) {
  const out = JSON.parse(__call(String(name), JSON.stringify(args === undefined ? {} : args)));
  if (out.error !== undefined) throw new Error(out.error);
  return out.value;
}
const tools = new Proxy({}, { get: (_, plugin) => new Proxy({}, { get: (_, tool) => (args) => call(`${String(plugin)}__${String(tool)}`, args) }) });
"#;

/// Script complet : préambule, corps de l'IA dans une fonction async, sortie JSON.
fn wrap(code: &str) -> String {
    format!(
        "{PRELUDE}\n(async () => {{\n  try {{\n    const __r = await (async () => {{\n{code}\n}})();\n    return JSON.stringify({{ ok: true, \
         value: __r === undefined ? null : __r, logs: __logs }});\n  }} catch (e) {{\n    return JSON.stringify({{ ok: false, error: \
         String(e && e.stack ? e.message + \"\\n\" + e.stack : e), logs: __logs }});\n  }}\n}})()"
    )
}

/// Appel d'outil depuis le script, exécuté sur le runtime de l'app.
type HostCall = Arc<dyn Fn(String, Value) -> Result<Value, String> + Send + Sync>;

/// Exécute `code` dans QuickJS (fil bloquant) ; `host` sert les appels d'outils.
fn run_script(code: &str, host: HostCall) -> Result<Value, String> {
    use rquickjs::{CatchResultExt, Context, Function, Promise, Runtime};

    let runtime = Runtime::new().map_err(|e| e.to_string())?;
    runtime.set_memory_limit(MEMORY_LIMIT);
    runtime.set_max_stack_size(1024 * 1024);
    // Temps passé dans les outils, retiré du temps de calcul.
    let waited = Arc::new(Mutex::new(Duration::ZERO));
    let start = Instant::now();
    {
        let waited = waited.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            let elapsed = start.elapsed();
            elapsed > SCRIPT_WALL || elapsed.saturating_sub(*waited.lock().unwrap()) > SCRIPT_CPU
        })));
    }
    let context = Context::full(&runtime).map_err(|e| e.to_string())?;
    let calls = Arc::new(Mutex::new(0usize));
    context.with(|ctx| {
        let bridge = {
            let (host, waited, calls) = (host.clone(), waited.clone(), calls.clone());
            Function::new(ctx.clone(), move |name: String, args: String| -> String {
                let mut count = calls.lock().unwrap();
                *count += 1;
                if *count > MAX_NESTED_CALLS {
                    return json!({ "error": format!("Plus de {MAX_NESTED_CALLS} appels d'outils dans un script.") }).to_string();
                }
                drop(count);
                let args = serde_json::from_str(&args).unwrap_or(json!({}));
                let started = Instant::now();
                let out = host(name, args);
                *waited.lock().unwrap() += started.elapsed();
                match out {
                    Ok(value) => json!({ "value": value }).to_string(),
                    Err(error) => json!({ "error": error }).to_string(),
                }
            })
            .map_err(|e| e.to_string())?
        };
        ctx.globals().set("__call", bridge).map_err(|e| e.to_string())?;
        let promise: Promise = ctx.eval(wrap(code)).catch(&ctx).map_err(|e| format!("Script illisible : {e}"))?;
        let out: String = promise.finish().catch(&ctx).map_err(|e| {
            let text = e.to_string();
            if text.contains("interrupted") {
                "Script arrêté : durée maximale dépassée.".to_string()
            } else {
                text
            }
        })?;
        serde_json::from_str::<Value>(&out).map_err(|e| e.to_string())
    })
}

/// `cadence__execute`.
pub async fn execute(ctx: Arc<GatewayContext>, args: &JsonObject) -> CallToolResult {
    let Some(code) = args.get("code").and_then(Value::as_str).filter(|c| !c.trim().is_empty()) else {
        return error_result("`code` manquant : le corps d'une fonction async JavaScript.".into());
    };
    let allowed = read_only_tools(&ctx).await;
    let handle = tokio::runtime::Handle::current();
    let host: HostCall = {
        let ctx = ctx.clone();
        Arc::new(move |name: String, args: Value| {
            if !allowed.contains_key(&name) {
                return Err(match scope::split(&name) {
                    Some((plugin, _)) if plugin == CORE => format!("« {name} » n'est pas appelable depuis un script."),
                    Some(_) => format!(
                        "« {name} » n'est pas un outil en lecture seule disponible : s'il écrit, appelle-le directement \
                         (hors script) ; sinon vérifie son nom avec cadence__search_tools."
                    ),
                    None => format!("« {name} » : nom attendu `<plugin>__<outil>`."),
                });
            }
            let (plugin, tool) = scope::split(&name).expect("nom vérifié");
            let args = match args {
                Value::Object(map) => map,
                Value::Null => JsonObject::new(),
                _ => return Err("Les arguments d'un outil sont un objet.".into()),
            };
            let result = handle.block_on(ctx.host.call_with_timeout(plugin, tool, Some(args), ctx.call_timeout));
            match result {
                Ok(result) if result.is_error == Some(true) => Err(match script_value(&result) {
                    Value::String(s) => s,
                    other => other.to_string(),
                }),
                Ok(result) => Ok(script_value(&result)),
                Err(err) => Err(err.to_string()),
            }
        })
    };
    let code = code.to_string();
    let outcome = tokio::task::spawn_blocking(move || run_script(&code, host)).await;
    match outcome {
        Ok(Ok(out)) => {
            let logs: Vec<String> =
                out.get("logs").and_then(Value::as_array).into_iter().flatten().filter_map(|l| l.as_str().map(str::to_string)).collect();
            let mut text = String::new();
            if !logs.is_empty() {
                text.push_str("Journal :\n");
                text.push_str(&logs.join("\n"));
                text.push_str("\n\n");
            }
            if out.get("ok").and_then(Value::as_bool) == Some(true) {
                let value = out.get("value").cloned().unwrap_or(Value::Null);
                text.push_str("Résultat : ");
                text.push_str(&match value {
                    Value::String(s) => s,
                    other => other.to_string(),
                });
                text_result(cut(&text, MAX_SCRIPT_OUTPUT))
            } else {
                text.push_str("Erreur : ");
                text.push_str(out.get("error").and_then(Value::as_str).unwrap_or("erreur inconnue"));
                error_result(cut(&text, MAX_SCRIPT_OUTPUT))
            }
        }
        Ok(Err(message)) => error_result(message),
        Err(err) => error_result(format!("Script interrompu : {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host() -> HostCall {
        Arc::new(|name: String, args: Value| match name.as_str() {
            "projet__issues" => Ok(json!([
                { "number": 1, "title": "A", "state": "open", "body": "long".repeat(50) },
                { "number": 2, "title": "B", "state": "closed", "body": null },
                { "number": 3, "title": "C", "state": "open" }
            ])),
            "projet__echo" => Ok(args),
            _ => Err(format!("{name} inconnu")),
        })
    }

    #[test]
    fn a_script_chains_tools_and_returns_only_what_matters() {
        let out = run_script(
            r#"const issues = await call("projet__issues", {});
               const open = issues.filter(i => i.state === "open").map(i => i.number);
               console.log("ouvertes", open.length);
               const echo = await tools["projet"].echo({ n: open[0] });
               return { open, echo };"#,
            host(),
        )
        .unwrap();
        assert_eq!(out["ok"], true);
        assert_eq!(out["value"], json!({ "open": [1, 3], "echo": { "n": 1 } }));
        assert_eq!(out["logs"], json!(["ouvertes 2"]));
    }

    #[test]
    fn errors_and_limits_come_back_readable() {
        let out = run_script(r#"await call("projet__inconnu", {});"#, host()).unwrap();
        assert_eq!(out["ok"], false);
        assert!(out["error"].as_str().unwrap().contains("projet__inconnu inconnu"));

        let syntax = run_script("return {", host()).unwrap_err();
        assert!(syntax.contains("Script illisible"), "{syntax}");

        let out = run_script("for (let i = 0; i < 100; i++) { try { await call('projet__echo', {}); } catch (e) { return e.message; } }", host()).unwrap();
        assert!(out["value"].as_str().unwrap().contains("Plus de 60 appels"));

        // Pas de fichiers, de réseau ni de minuteries dans le bac à sable.
        let out = run_script("return [typeof require, typeof fetch, typeof setTimeout, typeof std, typeof os];", host()).unwrap();
        assert_eq!(out["value"], json!(["undefined", "undefined", "undefined", "undefined", "undefined"]));
    }

    #[test]
    fn compacts_json_results() {
        assert_eq!(compact_text("{\n  \"a\": 1,\n  \"b\": null,\n  \"c\": [ { \"d\": null } ]\n}"), r#"{"a":1,"c":[{}]}"#);
        assert_eq!(compact_text("texte libre"), "texte libre");
        let long = "x".repeat(MAX_RESULT_CHARS + 10);
        let cut = compact_text(&long);
        assert!(cut.contains("tronqué par Cadence") && cut.len() < long.len() + 200);
        let result = compact(CallToolResult::success(vec![ContentBlock::text("[1, null, 2]")]));
        assert_eq!(result.content[0].as_text().unwrap().text, "[1,null,2]", "un null de tableau garde sa place");
    }
}
