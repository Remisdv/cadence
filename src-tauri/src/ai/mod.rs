//! IA de code (Claude Code, Codex CLI, OpenCode ; Antigravity CLI, GitHub Copilot CLI et Grok
//! Build par ACP), plan Cadence 2 § 4.
//!
//! - `events` : format d'événements normalisé (`AiEvent`) ;
//! - `staging` : dossier de travail et fichiers de préparation d'une session ;
//! - `grants` : worktrees ouverts en cours de session, accordés d'office ;
//! - `session_rules` : « Autoriser pour la session » par famille (programme, fichiers, outil) ;
//! - `claude_stream` : lecture du flux stream-json de Claude Code ;
//! - `claude_code` : processus `claude` d'une session (tours, interruption, approbations) ;
//! - `codex_stream`, `codex` : protocole et processus `codex app-server` ;
//! - `opencode_stream`, `opencode` : flux et serveur `opencode serve` ;
//! - `acp_stream`, `acp` : Agent Client Protocol (JSON-RPC sur stdio), commun aux CLI qui le
//!   parlent (Antigravity, Copilot, Grok) ;
//! - `models` : modèles proposés dans le chat, découverts auprès de chaque CLI ;
//! - `saving` : économie de tokens (options, profil de lancement, consigne de style) ;
//! - `usage` : usage de l'abonnement (fenêtres de 5 h et de la semaine) ;
//! - `session` : contrat commun (`AiSession`), seul connu du chat ;
//! - `claude` : reprise de l'ancien moteur d'agents (session headless d'un seul tour).

pub mod acp;
pub mod acp_stream;
pub mod claude;
pub mod claude_code;
pub mod claude_stream;
pub mod codex;
pub mod codex_stream;
pub mod events;
pub mod grants;
pub mod models;
pub mod opencode;
pub mod opencode_stream;
pub mod process;
pub mod prompt;
pub mod saving;
pub mod session;
pub mod session_rules;
pub mod staging;
pub mod usage;
