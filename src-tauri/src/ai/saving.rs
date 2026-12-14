//! Économie de tokens (Réglages › Économie de tokens), pour les petits abonnements.
//!
//! Règle : le code produit ne se dégrade jamais. Les options qui touchent au modèle ou à sa
//! réflexion (modèle moins cher, réflexion réduite, sous-agents légers, compactage plus tôt) ne
//! valent que pour les conversations **hors code** ; les autres visent la prose (réponses
//! concises, style télégraphique) ou les résultats des outils de plugins, jamais le code.
//!
//! Deux moments :
//! - au **lancement** de la CLI (`LaunchSaving`) : modèle, effort, variables d'environnement,
//!   mode de la passerelle. Ils sont figés pour la vie du processus : les changer en cours de
//!   route videraient le cache du fournisseur (le chat relance la CLI au tour suivant) ;
//! - à **chaque tour** (`turn_note`) : la consigne de style, ajoutée à la fin du message envoyé à
//!   la CLI (pas au prompt système, que Claude Code fige à la création de la conversation).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::app_settings::AiId;

/// Options d'économie choisies dans les réglages (valeurs par défaut des conversations).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(export)]
pub struct TokenSaving {
    /// « Petit token » (expérimental) : la passerelle expose `cadence__search_tools` et
    /// `cadence__execute` ; l'IA enchaîne les outils de plugins en lecture seule dans un script.
    pub code_mode: bool,
    /// Prose concise : ni préambule ni récapitulatif.
    pub concise: bool,
    /// Prose télégraphique (« caveman ») ; prend le pas sur `concise`.
    pub caveman: bool,
    /// Résultats des outils de plugins compactés (JSON sans espaces ni `null`, très longs
    /// résultats tronqués avec une consigne de filtrer).
    pub compact_results: bool,
    /// Le chat propose une nouvelle conversation quand le contexte devient lourd.
    pub suggest_new_chat: bool,
    /// Hors code : modèle moins cher quand le composeur est sur « Par défaut ».
    pub cheaper_model: bool,
    /// Hors code : effort de réflexion bas.
    pub low_effort: bool,
    /// Hors code : sous-agents de Claude Code sur Haiku.
    pub light_subagents: bool,
    /// Hors code : l'historique est compacté plus tôt.
    pub early_compact: bool,
}

impl Default for TokenSaving {
    fn default() -> Self {
        Self {
            code_mode: false,
            concise: true,
            caveman: false,
            compact_results: true,
            suggest_new_chat: true,
            cheaper_model: false,
            low_effort: false,
            light_subagents: false,
            early_compact: false,
        }
    }
}

impl TokenSaving {
    /// Tout désactivé (tests, conversation « Économie » coupée).
    pub const OFF: TokenSaving = TokenSaving {
        code_mode: false,
        concise: false,
        caveman: false,
        compact_results: false,
        suggest_new_chat: false,
        cheaper_model: false,
        low_effort: false,
        light_subagents: false,
        early_compact: false,
    };
}

/// Nature d'une conversation, pour les options réservées au hors code.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ChatWork {
    /// Déduite : code dès qu'un dépôt ou un worktree est ouvert à la conversation, ou qu'elle
    /// vient d'une action de plugin (qui peut ouvrir un worktree en cours de route).
    #[default]
    Auto,
    Code,
    /// Études, résumés, discussions.
    NoCode,
}

impl ChatWork {
    pub fn as_str(self) -> &'static str {
        match self {
            ChatWork::Auto => "auto",
            ChatWork::Code => "code",
            ChatWork::NoCode => "no-code",
        }
    }

    pub fn parse(value: Option<&str>) -> Self {
        match value {
            Some("code") => ChatWork::Code,
            Some("no-code") => ChatWork::NoCode,
            _ => ChatWork::Auto,
        }
    }

    /// La conversation peut produire du code. `auto_code` : dépôt ou worktree ouvert, ou
    /// conversation ouverte par une action.
    pub fn is_code(self, auto_code: bool) -> bool {
        match self {
            ChatWork::Auto => auto_code,
            ChatWork::Code => true,
            ChatWork::NoCode => false,
        }
    }
}

/// Ce qui est fixé au lancement de la CLI ; un changement relance la CLI au tour suivant.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LaunchSaving {
    pub code_mode: bool,
    pub compact_results: bool,
    pub cheaper_model: bool,
    pub low_effort: bool,
    pub light_subagents: bool,
    pub early_compact: bool,
}

impl LaunchSaving {
    /// Profil d'une conversation : rien si son économie est coupée ; les options hors code
    /// seulement quand elle ne fait pas de code.
    pub fn resolve(settings: &TokenSaving, economy: bool, code: bool) -> Self {
        if !economy {
            return Self::default();
        }
        let prose = !code;
        Self {
            code_mode: settings.code_mode,
            compact_results: settings.compact_results,
            cheaper_model: prose && settings.cheaper_model,
            low_effort: prose && settings.low_effort,
            light_subagents: prose && settings.light_subagents,
            early_compact: prose && settings.early_compact,
        }
    }

    /// Mode de la passerelle pour la session.
    pub fn gateway(&self) -> GatewaySaving {
        GatewaySaving { code_mode: self.code_mode, compact_results: self.compact_results }
    }

    /// Modèle passé à la CLI : le choix du composeur d'abord, sinon le modèle moins cher.
    /// `cheap` : modèle « mini » connu de l'IA (Codex), quand il y en a un.
    pub fn model(&self, ai: AiId, chosen: Option<&str>, cheap: Option<&str>) -> Option<String> {
        if let Some(chosen) = chosen {
            return Some(chosen.to_string());
        }
        if !self.cheaper_model {
            return None;
        }
        match ai {
            AiId::ClaudeCode => Some("sonnet".into()),
            _ => cheap.map(str::to_string),
        }
    }

    /// Arguments en plus pour `claude`.
    pub fn claude_args(&self) -> Vec<String> {
        if self.low_effort { vec!["--effort".into(), "low".into()] } else { Vec::new() }
    }

    /// Variables d'environnement en plus pour `claude`.
    pub fn claude_env(&self) -> Vec<(&'static str, &'static str)> {
        let mut env = Vec::new();
        if self.light_subagents {
            env.push(("CLAUDE_CODE_SUBAGENT_MODEL", "haiku"));
        }
        if self.early_compact {
            env.push(("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "60"));
        }
        env
    }

    /// Surcharges de configuration d'un fil Codex.
    pub fn codex_config(&self, config: &mut serde_json::Value) {
        if !config.is_object() {
            *config = serde_json::json!({});
        }
        if self.low_effort {
            config["model_reasoning_effort"] = "low".into();
        }
        if self.early_compact {
            config["model_auto_compact_token_limit"] = 120_000.into();
        }
    }
}

/// Mode de la passerelle MCP pour une session (porté par son jeton).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GatewaySaving {
    pub code_mode: bool,
    pub compact_results: bool,
}

/// Consigne de prose concise, ajoutée à la fin du message envoyé à la CLI.
pub const CONCISE: &str = "[Cadence · économie de tokens] Réponds de façon concise : pas de préambule, ne reformule pas \
la demande, pas de récapitulatif final. Cette consigne ne vaut que pour ta prose : le code, les diffs, les commandes, \
les arguments d'outils et le contenu des fichiers restent complets et d'une qualité inchangée.";

/// Consigne de prose télégraphique.
pub const CAVEMAN: &str = "[Cadence · économie de tokens] Style télégraphique pour ta prose : phrases courtes, sans \
formules ni transitions, listes et mots-clés ; garde les chiffres, les négations, les noms exacts et les nuances qui \
changent le sens. Ne s'applique jamais au code, aux diffs, aux commandes, aux arguments d'outils ni au contenu des \
fichiers, qui restent complets et d'une qualité inchangée.";

/// Consigne de style du tour, selon les réglages et l'économie de la conversation.
pub fn turn_note(settings: &TokenSaving, economy: bool) -> Option<&'static str> {
    if !economy {
        return None;
    }
    if settings.caveman {
        Some(CAVEMAN)
    } else if settings.concise {
        Some(CONCISE)
    } else {
        None
    }
}

/// Message envoyé à la CLI : le texte, puis la consigne du tour.
pub fn with_note(text: &str, note: Option<&str>) -> String {
    match note {
        Some(note) => format!("{text}\n\n{note}"),
        None => text.to_string(),
    }
}

/// Modèle « mini » d'une liste de modèles (Codex), le premier trouvé.
pub fn cheap_model<'a>(ids: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    ids.into_iter().find(|id| id.contains("mini"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_code_options_never_reach_a_code_conversation() {
        let all = TokenSaving {
            code_mode: true,
            concise: true,
            caveman: false,
            compact_results: true,
            suggest_new_chat: true,
            cheaper_model: true,
            low_effort: true,
            light_subagents: true,
            early_compact: true,
        };
        let code = LaunchSaving::resolve(&all, true, true);
        assert!(code.code_mode && code.compact_results);
        assert!(!code.cheaper_model && !code.low_effort && !code.light_subagents && !code.early_compact);
        assert_eq!(code.model(AiId::ClaudeCode, None, None), None);
        assert!(code.claude_args().is_empty() && code.claude_env().is_empty());

        let prose = LaunchSaving::resolve(&all, true, false);
        assert_eq!(prose.model(AiId::ClaudeCode, None, None).as_deref(), Some("sonnet"));
        assert_eq!(prose.model(AiId::ClaudeCode, Some("opus"), None).as_deref(), Some("opus"), "le composeur prime");
        assert_eq!(prose.model(AiId::Codex, None, Some("gpt-5.2-mini")).as_deref(), Some("gpt-5.2-mini"));
        assert_eq!(prose.model(AiId::Copilot, None, None), None);
        assert_eq!(prose.claude_args(), ["--effort", "low"]);
        assert_eq!(prose.claude_env().len(), 2);
        let mut config = serde_json::json!({ "mcp_servers": {} });
        prose.codex_config(&mut config);
        assert_eq!(config["model_reasoning_effort"], "low");

        assert_eq!(LaunchSaving::resolve(&all, false, false), LaunchSaving::default(), "économie coupée");
    }

    #[test]
    fn style_note_goes_after_the_message() {
        let mut settings = TokenSaving::default();
        assert_eq!(turn_note(&settings, true), Some(CONCISE));
        assert_eq!(turn_note(&settings, false), None);
        settings.caveman = true;
        assert_eq!(turn_note(&settings, true), Some(CAVEMAN));
        assert_eq!(turn_note(&TokenSaving::OFF, true), None);
        let sent = with_note("/cadence:documents-qcm\n\nAction : QCM", Some(CONCISE));
        assert!(sent.starts_with("/cadence:documents-qcm"), "la commande de skill reste en tête");
        assert!(sent.ends_with(CONCISE));
    }

    #[test]
    fn work_kind_round_trips_and_decides() {
        for work in [ChatWork::Auto, ChatWork::Code, ChatWork::NoCode] {
            assert_eq!(ChatWork::parse(Some(work.as_str())), work);
        }
        assert_eq!(ChatWork::parse(None), ChatWork::Auto);
        assert!(ChatWork::Auto.is_code(true) && !ChatWork::Auto.is_code(false));
        assert!(ChatWork::Code.is_code(false) && !ChatWork::NoCode.is_code(true));
        assert_eq!(cheap_model(["gpt-5.2", "gpt-5.2-mini"]), Some("gpt-5.2-mini"));
    }
}
