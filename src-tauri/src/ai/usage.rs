//! Usage de l'abonnement chez le fournisseur : part consommée de la fenêtre glissante de 5 h et
//! de la semaine, avec l'heure de remise à zéro. Montré dans le composeur du chat.
//!
//! Claude Code seulement pour l'instant (les autres IA viendront ensuite) :
//! - **sonde** : un processus `claude -p` en stream-json, dans un dossier neutre, reçoit la
//!   commande locale `/usage` (pas d'appel au modèle) ; la réponse porte `usage_report`
//!   (`rate_limits.limits[]` : `kind`, `percent`, `resets_at`). Aucun jeton n'est lu : la CLI
//!   reste seule à parler au fournisseur avec la connexion de l'utilisateur ;
//! - **au fil des tours** : les `rate_limit_event` du flux d'une conversation mettent à jour la
//!   fenêtre qu'ils décrivent quand ils donnent son taux (`utilization`).

use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use ts_rs::TS;

use super::process::{TreeChild, command};
use crate::{
    app_settings::AiId,
    domain::version::{iso_from_epoch, now_iso},
};

/// Fenêtre de limite d'usage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum UsageWindowKind {
    /// Fenêtre glissante de 5 h (« session »).
    Session,
    /// Semaine, tous modèles.
    Weekly,
    /// Semaine, limitée à certains modèles (Opus…).
    WeeklyScoped,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UsageWindow {
    pub kind: UsageWindowKind,
    /// Modèles concernés par une limite hebdomadaire ciblée (« Opus »).
    pub scope: Option<String>,
    /// Part consommée, de 0 à 100.
    pub percent: u32,
    /// Remise à zéro (ISO 8601, UTC).
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProviderUsage {
    pub ai: AiId,
    pub windows: Vec<UsageWindow>,
    /// Limite atteinte (`rate_limit_event` refusé) : plus de tour avant la remise à zéro.
    pub limited: bool,
    /// Dernière lecture (ISO 8601).
    pub updated_at: String,
}

/// Dernier usage connu de chaque IA, et heure de la dernière sonde.
#[derive(Default)]
struct Cache {
    usage: HashMap<AiId, ProviderUsage>,
    probed: HashMap<AiId, Instant>,
}

static CACHE: Mutex<Option<Cache>> = Mutex::new(None);

fn with_cache<T>(f: impl FnOnce(&mut Cache) -> T) -> T {
    let mut guard = CACHE.lock().unwrap();
    f(guard.get_or_insert_with(Cache::default))
}

/// IA dont Cadence sait lire l'usage.
pub fn supported(ai: AiId) -> bool {
    ai == AiId::ClaudeCode
}

/// Délai minimal entre deux sondes d'une même IA.
pub const PROBE_INTERVAL: Duration = Duration::from_secs(120);
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// Dernier usage connu, sans sonder.
pub fn cached(ai: AiId) -> Option<ProviderUsage> {
    with_cache(|c| c.usage.get(&ai).cloned())
}

/// Remplace ou complète les fenêtres connues d'une IA.
fn merge(ai: AiId, windows: Vec<UsageWindow>, limited: Option<bool>, replace: bool) {
    with_cache(|c| {
        let entry = c.usage.entry(ai).or_insert_with(|| ProviderUsage { ai, windows: Vec::new(), limited: false, updated_at: now_iso() });
        if replace {
            entry.windows = windows;
        } else {
            for window in windows {
                match entry.windows.iter_mut().find(|w| w.kind == window.kind && w.scope == window.scope) {
                    Some(known) => *known = window,
                    None => entry.windows.push(window),
                }
            }
        }
        entry.windows.sort_by_key(|w| w.kind as u8);
        if let Some(limited) = limited {
            entry.limited = limited;
        }
        entry.updated_at = now_iso();
    });
}

/// Taux 0–1 (en-têtes du fournisseur) ou 0–100, vers un pourcentage entier.
fn percent(value: &Value) -> Option<u32> {
    let n = value.as_f64()?;
    let pct = if n <= 1.0 { n * 100.0 } else { n };
    Some(pct.round().clamp(0.0, 100.0) as u32)
}

/// Instant en secondes (ou millisecondes) depuis 1970, ou déjà en ISO.
fn reset(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => {
            let n = n.as_f64()? as i64;
            Some(iso_from_epoch(if n > 100_000_000_000 { n / 1000 } else { n }))
        }
        _ => None,
    }
}

/// `usage_report` cherché dans une ligne du flux (réponse à `/usage`).
fn find_report(value: &Value, depth: u8) -> Option<&Value> {
    if depth > 6 {
        return None;
    }
    match value {
        Value::Object(map) => {
            if let Some(report) = map.get("usage_report").or_else(|| map.get("usageReport")).filter(|r| r.is_object()) {
                return Some(report);
            }
            map.values().find_map(|v| find_report(v, depth + 1))
        }
        Value::Array(items) => items.iter().find_map(|v| find_report(v, depth + 1)),
        _ => None,
    }
}

/// Fenêtres d'un `usage_report` (`rate_limits.limits[]`).
pub fn parse_report(line: &Value) -> Option<Vec<UsageWindow>> {
    let report = find_report(line, 0)?;
    let limits = report.pointer("/rate_limits/limits").or_else(|| report.pointer("/rateLimits/limits"))?.as_array()?;
    let windows = limits
        .iter()
        .filter_map(|limit| {
            let kind = match limit.get("kind").and_then(Value::as_str)? {
                "session" | "five_hour" => UsageWindowKind::Session,
                "weekly_all" | "seven_day" | "weekly" => UsageWindowKind::Weekly,
                "weekly_scoped" => UsageWindowKind::WeeklyScoped,
                _ => return None,
            };
            let scope = ["scope", "group"]
                .iter()
                .find_map(|k| limit.get(*k).and_then(Value::as_str))
                .filter(|s| !s.is_empty() && kind == UsageWindowKind::WeeklyScoped)
                .map(str::to_string);
            Some(UsageWindow {
                kind,
                scope,
                percent: percent(limit.get("percent").or_else(|| limit.get("utilization"))?)?,
                resets_at: reset(limit.get("resets_at").or_else(|| limit.get("resetsAt"))),
            })
        })
        .collect();
    Some(windows)
}

/// Fenêtres de la réponse texte de `/usage` :
/// `Current session: 47% used · resets Dec 14, 11:30pm (Europe/Paris)`,
/// `Current week (all models): 25% used · resets Dec 17, 4pm (Europe/Paris)`,
/// `Current week (Opus): 0% used · …`.
pub fn parse_text(text: &str) -> Option<Vec<UsageWindow>> {
    let windows: Vec<UsageWindow> = text
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            let (label, rest) = line.split_once(':')?;
            let (kind, scope) = if label.eq_ignore_ascii_case("current session") {
                (UsageWindowKind::Session, None)
            } else {
                let scope = label.strip_prefix("Current week")?.trim();
                match scope.strip_prefix('(').and_then(|s| s.strip_suffix(')')) {
                    None => (UsageWindowKind::Weekly, None),
                    Some(s) if s.eq_ignore_ascii_case("all models") => (UsageWindowKind::Weekly, None),
                    Some(s) => (UsageWindowKind::WeeklyScoped, Some(s.to_string())),
                }
            };
            let rest = rest.trim_start();
            let digits = rest.split('%').next()?.trim();
            let percent = percent(&json!(digits.parse::<f64>().ok()?))?;
            let resets_at = rest.split_once("resets ").and_then(|(_, when)| parse_reset_text(when, jiff::Timestamp::now()));
            Some(UsageWindow { kind, scope, percent, resets_at })
        })
        .collect();
    (!windows.is_empty()).then_some(windows)
}

/// `Dec 14, 11:30pm (Europe/Paris)` ou `4pm (Europe/Paris)` vers l'instant ISO (UTC) à venir.
fn parse_reset_text(when: &str, now: jiff::Timestamp) -> Option<String> {
    use jiff::{civil, tz::TimeZone};
    let (body, zone) = match when.rsplit_once('(') {
        Some((body, zone)) => (body.trim(), zone.trim_end_matches(')').trim()),
        None => (when.trim(), ""),
    };
    let tz = TimeZone::get(zone).unwrap_or_else(|_| TimeZone::system());
    let today = now.to_zoned(tz.clone()).date();
    let (date, time) = match body.rsplit_once(',') {
        Some((date, time)) => (Some(date.trim()), time.trim()),
        None => (None, body),
    };
    let time = time.to_ascii_lowercase();
    let (clock, pm) = if let Some(t) = time.strip_suffix("pm") {
        (t, true)
    } else {
        (time.strip_suffix("am")?, false)
    };
    let (h, m) = match clock.trim().split_once(':') {
        Some((h, m)) => (h.parse::<i8>().ok()?, m.parse::<i8>().ok()?),
        None => (clock.trim().parse::<i8>().ok()?, 0),
    };
    let hour = match (h % 12, pm) {
        (h, true) => h + 12,
        (h, false) => h,
    };
    let time = civil::Time::new(hour, m, 0, 0).ok()?;
    let mut day = match date {
        Some(date) => {
            let (month, day) = date.split_once(' ')?;
            const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
            let month = month.get(..3)?.to_ascii_lowercase();
            let month = MONTHS.iter().position(|m| *m == month)? as i8 + 1;
            civil::Date::new(today.year(), month, day.trim().parse().ok()?).ok()?
        }
        None => today,
    };
    let at = |day: civil::Date| day.to_datetime(time).to_zoned(tz.clone()).ok().map(|z| z.timestamp());
    let mut instant = at(day)?;
    // Une date déjà passée désigne l'an prochain (ou demain, sans date).
    let grace = if date.is_some() { jiff::SignedDuration::from_hours(1) } else { jiff::SignedDuration::ZERO };
    if instant < now - grace {
        day = if date.is_some() { day.checked_add(jiff::Span::new().years(1)).ok()? } else { day.tomorrow().ok()? };
        instant = at(day)?;
    }
    Some(iso_from_epoch(instant.as_second()))
}

/// `rate_limit_info` d'un `rate_limit_event` : fenêtres décrites (avec leur taux) et refus.
pub fn parse_rate_limit(info: &Value) -> (Vec<UsageWindow>, Option<bool>) {
    let kind_of = |name: &str| match name {
        "five_hour" | "session" => Some((UsageWindowKind::Session, None)),
        "seven_day" | "weekly" => Some((UsageWindowKind::Weekly, None)),
        other => other.strip_prefix("seven_day_").map(|model| (UsageWindowKind::WeeklyScoped, Some(model.to_string()))),
    };
    let mut windows = Vec::new();
    if let Some(name) = info.get("rateLimitType").and_then(Value::as_str)
        && let Some((kind, scope)) = kind_of(name)
        && let Some(pct) = info.get("utilization").and_then(percent)
    {
        windows.push(UsageWindow { kind, scope, percent: pct, resets_at: reset(info.get("resetsAt")) });
    }
    if let Some(unified) = info.get("unifiedWindows").and_then(Value::as_object) {
        for (name, window) in unified {
            if let (Some((kind, scope)), Some(pct)) = (kind_of(name), window.get("utilization").and_then(percent)) {
                windows.retain(|w: &UsageWindow| !(w.kind == kind && w.scope == scope));
                windows.push(UsageWindow { kind, scope, percent: pct, resets_at: reset(window.get("resetsAt")) });
            }
        }
    }
    let limited = match info.get("status").and_then(Value::as_str) {
        Some("rejected") => Some(true),
        Some("allowed" | "allowed_warning") => Some(false),
        _ => None,
    };
    (windows, limited)
}

/// `rate_limit_event` vu dans une conversation Claude Code.
pub fn record_rate_limit(info: &Value) {
    let (windows, limited) = parse_rate_limit(info);
    if !windows.is_empty() || limited.is_some() {
        merge(AiId::ClaudeCode, windows, limited, false);
    }
}

/// Usage d'une IA : celui en cache s'il est récent, sinon une sonde (Claude Code).
pub async fn read(ai: AiId, cli: Option<&Path>, workdir: &Path, refresh: bool) -> Option<ProviderUsage> {
    if !supported(ai) {
        return None;
    }
    let fresh = with_cache(|c| c.probed.get(&ai).is_some_and(|t| t.elapsed() < PROBE_INTERVAL));
    if fresh && !refresh {
        return cached(ai);
    }
    let Some(cli) = cli else { return cached(ai) };
    with_cache(|c| c.probed.insert(ai, Instant::now()));
    match probe_claude(cli, workdir).await {
        Ok(Some(windows)) => merge(ai, windows, None, true),
        Ok(None) => tracing::debug!("pas de usage_report dans la réponse de Claude Code à /usage"),
        Err(err) => tracing::debug!(%err, "usage de Claude Code non lu"),
    }
    cached(ai)
}

/// `/usage` envoyé à un processus `claude` éphémère ; ses fenêtres, s'il en donne.
async fn probe_claude(cli: &Path, workdir: &Path) -> std::io::Result<Option<Vec<UsageWindow>>> {
    std::fs::create_dir_all(workdir)?;
    let mut cmd = command(cli);
    cmd.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config"])
        .current_dir(workdir)
        .env_remove("ANTHROPIC_API_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = TreeChild::spawn(cmd)?;
    let (Some(mut stdin), Some(stdout)) = (child.stdin(), child.stdout()) else {
        child.kill().await;
        return Ok(None);
    };
    let message = json!({ "type": "user", "message": { "role": "user", "content": "/usage" } });
    stdin.write_all(format!("{message}\n").as_bytes()).await?;
    stdin.flush().await?;
    let read = async {
        let mut lines = BufReader::new(stdout).lines();
        let mut found = None;
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
            if let Some(windows) = parse_report(&value) {
                found = Some(windows);
            }
            if value.get("type").and_then(Value::as_str) == Some("result") {
                // Les versions actuelles répondent en texte (« Current session: 47% used · resets … »).
                if found.is_none() {
                    found = value.get("result").and_then(Value::as_str).and_then(parse_text);
                }
                break;
            }
        }
        found
    };
    let found = tokio::time::timeout(PROBE_TIMEOUT, read).await.unwrap_or(None);
    drop(stdin);
    child.kill().await;
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_usage_report() {
        let line = json!({
            "type": "assistant",
            "message": { "content": [{ "type": "text", "text": "…" }] },
            "usage_report": { "rate_limits": { "limits": [
                { "kind": "session", "percent": 42, "resets_at": "2026-12-14T23:00:00Z", "severity": "normal", "is_active": true },
                { "kind": "weekly_all", "percent": 18.4, "resets_at": "2026-12-18T08:00:00Z" },
                { "kind": "weekly_scoped", "group": "Opus", "percent": 61 },
                { "kind": "inconnue", "percent": 1 }
            ] } }
        });
        let windows = parse_report(&line).unwrap();
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0], UsageWindow { kind: UsageWindowKind::Session, scope: None, percent: 42, resets_at: Some("2026-12-14T23:00:00Z".into()) });
        assert_eq!(windows[1].percent, 18);
        assert_eq!(windows[2].scope.as_deref(), Some("Opus"));
        assert!(parse_report(&json!({ "type": "result" })).is_none());
    }

    #[test]
    fn reads_the_text_answer_of_usage() {
        let text = "You are currently using your subscription to power your Claude Code usage\n\n\
            Current session: 47% used \u{b7} resets Dec 14, 11:30pm (Europe/Paris)\n\
            Current week (all models): 25% used \u{b7} resets Dec 17, 4pm (Europe/Paris)\n\
            Current week (Fable): 0% used \u{b7} resets Dec 17, 4pm (Europe/Paris)\n\n\
            What's contributing to your limits usage?\n  82% of your usage was at >150k context\n";
        let windows = parse_text(text).unwrap();
        assert_eq!(windows.len(), 3);
        assert_eq!((windows[0].kind, windows[0].percent), (UsageWindowKind::Session, 47));
        assert_eq!((windows[1].kind, windows[1].percent), (UsageWindowKind::Weekly, 25));
        assert_eq!(windows[2].scope.as_deref(), Some("Fable"));
        assert!(parse_text("Unknown command").is_none());

        let now: jiff::Timestamp = "2026-12-14T20:45:00Z".parse().unwrap();
        // 23 h 30 à Paris (UTC+1 en hiver).
        assert_eq!(parse_reset_text("Dec 14, 11:30pm (Europe/Paris)", now).as_deref(), Some("2026-12-14T22:30:00Z"));
        assert_eq!(parse_reset_text("Dec 17, 4pm (Europe/Paris)", now).as_deref(), Some("2026-12-17T15:00:00Z"));
        assert_eq!(parse_reset_text("Jan 2, 12am (Europe/Paris)", now).as_deref(), Some("2027-01-01T23:00:00Z"));
        assert_eq!(parse_reset_text("9pm (Europe/Paris)", now).as_deref(), Some("2026-12-15T20:00:00Z"));
    }

    #[test]
    fn reads_rate_limit_events() {
        let (windows, limited) = parse_rate_limit(&json!({ "status": "allowed_warning", "rateLimitType": "five_hour", "utilization": 0.83, "resetsAt": 1_797_292_800 }));
        assert_eq!(limited, Some(false));
        assert_eq!(windows[0].kind, UsageWindowKind::Session);
        assert_eq!(windows[0].percent, 83);
        assert_eq!(windows[0].resets_at.as_deref(), Some("2026-12-15T00:00:00Z"));

        let (windows, _) = parse_rate_limit(&json!({ "status": "allowed", "unifiedWindows": {
            "five_hour": { "utilization": 12, "resetsAt": 1_797_292_800 },
            "seven_day": { "utilization": 0.5 },
            "seven_day_opus": { "utilization": 0.7 }
        } }));
        assert_eq!(windows.len(), 3);
        assert!(windows.iter().any(|w| w.kind == UsageWindowKind::WeeklyScoped && w.scope.as_deref() == Some("opus") && w.percent == 70));

        let (windows, limited) = parse_rate_limit(&json!({ "status": "rejected" }));
        assert!(windows.is_empty());
        assert_eq!(limited, Some(true));
    }

    #[test]
    fn merges_into_the_cache() {
        merge(AiId::Grok, vec![UsageWindow { kind: UsageWindowKind::Weekly, scope: None, percent: 10, resets_at: None }], None, true);
        merge(AiId::Grok, vec![UsageWindow { kind: UsageWindowKind::Session, scope: None, percent: 5, resets_at: None }], Some(true), false);
        let usage = cached(AiId::Grok).unwrap();
        assert_eq!(usage.windows.iter().map(|w| w.kind).collect::<Vec<_>>(), [UsageWindowKind::Session, UsageWindowKind::Weekly]);
        assert!(usage.limited);
    }
}
