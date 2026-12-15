//! Sous-chats : une conversation orchestratrice délègue des tâches à d'autres conversations
//! (IA et modèle au choix, worktree propre, partagé ou aucun). L'IA orchestratrice les pilote
//! par les outils `cadence__subchat_*` de la passerelle, l'utilisateur par « Déléguer ». Le
//! compte rendu de chaque tour terminé d'un sous-chat revient à l'orchestrateur : par
//! `cadence__subchat_wait` s'il attend, sinon par un message dès qu'il est libre.

use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

use serde::Deserialize;
use serde_json::{Map, Value, json};
use ts_rs::TS;

use super::{
    ChatSendInput, ChatService, new_id,
    store::{ChatMode, ChatSessionRow, ChatState, Delegation, SubCode},
    title_of,
};
use crate::{
    ai::{claude_code::Permissions, events::AiEvent, models, saving::ChatWork},
    app_settings::AiId,
    domain::version::now_iso,
    error::{AppError, AppResult},
};

/// Sous-chats d'une conversation qui travaillent en même temps, au plus.
pub const MAX_RUNNING: usize = 4;
/// Sous-chats d'une conversation, au plus.
pub const MAX_CHILDREN: usize = 16;
/// Attente maximale de `cadence__subchat_wait` (sous le délai d'appel d'outil de 600 s).
pub const MAX_WAIT: Duration = Duration::from_secs(540);
/// Début du message qui rapporte un compte rendu à l'orchestrateur (l'interface le reconnaît).
pub const REPORT_PREFIX: &str = "[Compte rendu du sous-chat";

/// Délégation demandée par l'utilisateur (« Déléguer ») ou par l'IA orchestratrice.
#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatDelegateInput {
    /// Conversation orchestratrice.
    pub parent: String,
    /// Tâche confiée au sous-chat.
    pub task: String,
    #[serde(default)]
    #[ts(optional)]
    pub title: Option<String>,
    /// IA du sous-chat (défaut : celle de l'orchestrateur).
    #[serde(default)]
    #[ts(optional)]
    pub ai: Option<AiId>,
    /// Modèle : absent = celui de l'orchestrateur (même IA) ou « Par défaut », chaîne vide =
    /// « Par défaut » de la CLI.
    #[serde(default)]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default)]
    pub code: SubCode,
    /// Renvoyer le résultat à l'orchestrateur (défaut : oui).
    #[serde(default)]
    #[ts(optional)]
    pub report: Option<bool>,
    /// Mode des approbations (défaut : celui de l'orchestrateur).
    #[serde(default)]
    #[ts(optional)]
    pub permissions: Option<Permissions>,
}

/// Consigne envoyée au sous-chat : sa tâche, son espace de travail et la forme du compte rendu.
pub fn brief(parent_title: &str, task: &str, code: SubCode, repos: &[String]) -> String {
    let work = match code {
        _ if repos.is_empty() && code != SubCode::None => "Aucun dépôt n'est ouvert à cette tâche.".to_string(),
        SubCode::Own => format!(
            "Tu as ton propre worktree de {} : crée ta branche dedans (`sub/<nom-court>`), commite ton travail, ne pousse pas ; l'orchestrateur rassemblera les branches.",
            repos.join(", ")
        ),
        SubCode::Parent => format!(
            "Tu partages le worktree de l'orchestrateur ({}) : d'autres peuvent y écrire en même temps. Ne change pas de branche et ne touche qu'aux fichiers de ta tâche.",
            repos.join(", ")
        ),
        SubCode::None => "Aucun dépôt : tâche de recherche, de revue ou de rédaction.".to_string(),
    };
    format!(
        "Tu es un sous-agent lancé par la conversation « {parent_title} » (l'orchestrateur), dans Cadence.\n\n\
         Ta tâche :\n{task}\n\n{work}\n\n\
         Travaille seul jusqu'au bout, sans demander de confirmation sauf blocage réel. Termine par un \
         compte rendu clair : ce qui est fait, fichiers et branches, tests, ce qui reste ou bloque. Ce \
         dernier message revient à l'orchestrateur."
    )
}

/// Libellé de l'état d'un sous-chat dans un compte rendu.
fn state_label(state: ChatState) -> &'static str {
    match state {
        ChatState::Idle => "terminé",
        ChatState::WaitingReply => "attend une réponse",
        ChatState::Failed => "en échec",
        ChatState::Interrupted => "arrêté",
        ChatState::Running => "en cours",
        ChatState::WaitingApproval => "attend un accord de l'utilisateur",
    }
}

/// Message de compte rendu d'un sous-chat pour son orchestrateur.
pub fn report_text(child: &ChatSessionRow, last: Option<&str>) -> String {
    let body = last.map(str::trim).filter(|t| !t.is_empty()).unwrap_or("(aucun message)");
    format!("{REPORT_PREFIX} « {} » ({}) : {}]\n\n{body}", child.title, child.id, state_label(child.state))
}

/// Un sous-chat a fini de travailler pour l'instant (tour terminé).
fn settled(state: ChatState) -> bool {
    !matches!(state, ChatState::Running | ChatState::WaitingApproval)
}

fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max { text.to_string() } else { format!("{}…", text.chars().take(max).collect::<String>()) }
}

impl ChatService {
    /// Lance un sous-chat de `input.parent` : conversation créée, consigne envoyée.
    pub async fn delegate(self: &Arc<Self>, input: ChatDelegateInput, by_ai: bool) -> AppResult<ChatSessionRow> {
        let task = input.task.trim();
        if task.is_empty() {
            return Err(AppError::Validation("La tâche du sous-chat est vide.".into()));
        }
        let parent = self.store.get(&input.parent).await?;
        if parent.parent.is_some() {
            return Err(AppError::Validation("Un sous-chat ne lance pas de sous-chat : demande à l'orchestrateur.".into()));
        }
        let children = self.store.children(&parent.id).await?;
        if children.len() >= MAX_CHILDREN {
            return Err(AppError::Validation(format!("{MAX_CHILDREN} sous-chats au plus par conversation.")));
        }
        if children.iter().filter(|c| !settled(c.state)).count() >= MAX_RUNNING {
            return Err(AppError::Validation(format!(
                "{MAX_RUNNING} sous-chats travaillent déjà : attends qu'un d'eux ait fini (cadence__subchat_wait)."
            )));
        }
        let ai = input.ai.unwrap_or(parent.ai);
        let chosen_model = match input.model.as_deref() {
            Some(model) => models::chosen(Some(model)),
            None if ai == parent.ai => parent.chosen_model.clone(),
            None => None,
        };
        let repos = if input.code == SubCode::None { Vec::new() } else { parent.repos.clone() };
        let now = now_iso();
        let title = input.title.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(title_of).unwrap_or_else(|| title_of(task));
        let row = ChatSessionRow {
            id: new_id(),
            title,
            ai,
            model: None,
            chosen_model,
            origin: "user".into(),
            mode: ChatMode::Chat,
            permissions: input.permissions.unwrap_or(parent.permissions),
            state: ChatState::Idle,
            created_at: now.clone(),
            updated_at: now,
            group: parent.group.clone(),
            hidden: parent.hidden,
            economy: parent.economy,
            work: if input.code == SubCode::None { ChatWork::NoCode } else { parent.work },
            repos,
            context: None,
            parent: Some(parent.id.clone()),
            delegation: Some(Delegation { code: input.code, report: input.report.unwrap_or(true), by_ai }),
        };
        self.store.create(&row).await?;
        let text = brief(&parent.title, task, input.code, &row.repos);
        let turn = self.store.next_turn(&row.id).await?;
        self.record(&row.id, turn, AiEvent::UserMessage { text: text.clone() }).await?;
        // L'orchestrateur voit apparaître son sous-chat (liste et tableau).
        self.notify_state(&parent.id, parent.state).await;
        self.turn(&row.id, turn, &text, super::SessionMode::Chat, None).await?;
        self.store.get(&row.id).await
    }

    /// Dernier message de l'IA d'une conversation.
    async fn last_message(&self, id: &str) -> Option<String> {
        let events = self.store.events(id).await.ok()?;
        events.into_iter().rev().find_map(|row| match row.event {
            AiEvent::MessageCompleted { text, .. } if !text.trim().is_empty() => Some(text),
            _ => None,
        })
    }

    /// Fin d'un tour : le compte rendu d'un sous-chat attend son orchestrateur, et un
    /// orchestrateur libre reçoit les comptes rendus arrivés pendant son tour.
    pub(super) async fn turn_settled(self: &Arc<Self>, id: &str, state: ChatState) {
        let Ok(row) = self.store.get(id).await else {
            return;
        };
        if let (Some(parent), Some(delegation)) = (&row.parent, &row.delegation) {
            if delegation.report {
                let mut reports = self.reports.lock().unwrap();
                let list = reports.entry(parent.clone()).or_default();
                if !list.contains(&row.id) {
                    list.push(row.id.clone());
                }
            }
            self.subchat_done.notify_waiters();
            tokio::spawn(self.clone().deliver_reports(parent.clone()));
        } else if state == ChatState::Idle {
            tokio::spawn(self.clone().deliver_reports(id.to_string()));
        }
    }

    /// Envoie à l'orchestrateur, s'il est libre, les comptes rendus qu'il n'a pas encore lus.
    /// Future en boîte : l'envoi relance un tour, dont la fin repasse par ici.
    fn deliver_reports(self: Arc<Self>, parent: String) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(async move { self.deliver_reports_now(&parent).await })
    }

    async fn deliver_reports_now(self: &Arc<Self>, parent: &str) {
        let Ok(row) = self.store.get(parent).await else {
            return;
        };
        // Occupé, ou une question posée à l'utilisateur attend sa réponse : plus tard.
        if row.state != ChatState::Idle && row.state != ChatState::Failed && row.state != ChatState::Interrupted {
            return;
        }
        let pending = self.reports.lock().unwrap().remove(parent).unwrap_or_default();
        if pending.is_empty() {
            return;
        }
        let mut parts = Vec::new();
        for child in &pending {
            if let Ok(child_row) = self.store.get(child).await {
                parts.push(report_text(&child_row, self.last_message(child).await.as_deref()));
            }
        }
        if parts.is_empty() {
            return;
        }
        let input = ChatSendInput {
            session: Some(parent.to_string()),
            text: parts.join("\n\n"),
            ai: None,
            attachments: None,
            permissions: None,
            plugin: None,
            repos: None,
            model: None,
            economy: None,
            work: None,
        };
        if let Err(err) = self.send(input).await {
            tracing::warn!(session = parent, %err, "compte rendu non remis à l'orchestrateur");
            let mut reports = self.reports.lock().unwrap();
            let list = reports.entry(parent.to_string()).or_default();
            for child in pending {
                if !list.contains(&child) {
                    list.push(child);
                }
            }
        }
    }

    /// Compte rendu lu par l'orchestrateur (outil) : il ne lui sera pas renvoyé par message.
    fn mark_read(&self, parent: &str, child: &str) {
        if let Some(list) = self.reports.lock().unwrap().get_mut(parent) {
            list.retain(|c| c != child);
        }
    }

    /// Sous-chat de `parent` (refus s'il ne lui appartient pas).
    async fn child_of(&self, parent: &str, id: &str) -> Result<ChatSessionRow, String> {
        match self.store.get(id).await {
            Ok(row) if row.parent.as_deref() == Some(parent) => Ok(row),
            _ => Err(format!("« {id} » n'est pas un sous-chat de cette conversation (cadence__subchat_list).")),
        }
    }

    async fn status(&self, row: &ChatSessionRow, full: bool) -> Value {
        let last = self.last_message(&row.id).await;
        json!({
            "id": row.id,
            "title": row.title,
            "ai": row.ai,
            "model": row.model.clone().or_else(|| row.chosen_model.clone()),
            "state": row.state,
            "settled": settled(row.state),
            "code": row.delegation.as_ref().map(|d| d.code),
            "repos": row.repos,
            "lastMessage": last.map(|t| if full { cut(&t, 12_000) } else { cut(&t, 400) }),
        })
    }

    /// Outils `cadence__subchat_*` de la passerelle, pour la conversation `caller`.
    pub async fn subchat_tool(self: &Arc<Self>, caller: &str, tool: &str, args: Map<String, Value>) -> Result<Value, String> {
        let text = |key: &str| args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        let me = self.store.get(caller).await.map_err(|e| e.to_string())?;
        match tool {
            "subchat_start" => {
                if me.mode == ChatMode::Background {
                    return Err("Une exécution de fond ne lance pas de sous-chat.".into());
                }
                let task = text("task").ok_or("`task` est obligatoire.")?;
                let ai = match text("ai") {
                    Some(ai) => Some(
                        serde_json::from_value::<AiId>(Value::String(ai.clone()))
                            .map_err(|_| format!("IA inconnue « {ai} » : claude-code, codex, opencode, antigravity, copilot ou grok."))?,
                    ),
                    None => None,
                };
                let code = match text("code").as_deref() {
                    None | Some("own") => SubCode::Own,
                    Some("parent") => SubCode::Parent,
                    Some("none") => SubCode::None,
                    Some(other) => {
                        return Err(format!("`code` inconnu « {other} » : own, parent ou none."));
                    }
                };
                let input = ChatDelegateInput {
                    parent: caller.to_string(),
                    task,
                    title: text("title"),
                    ai,
                    model: args.get("model").and_then(Value::as_str).map(str::to_string),
                    code,
                    report: args.get("report").and_then(Value::as_bool),
                    permissions: None,
                };
                let row = self.delegate(input, true).await.map_err(|e| e.to_string())?;
                Ok(json!({
                    "id": row.id,
                    "title": row.title,
                    "ai": row.ai,
                    "state": row.state,
                    "note": "Sous-chat lancé. Son compte rendu te reviendra : appelle cadence__subchat_wait pour l'attendre, ou termine ton tour et il t'arrivera en message."
                }))
            }
            "subchat_list" => {
                let mut list = Vec::new();
                for row in self.store.children(caller).await.map_err(|e| e.to_string())? {
                    list.push(self.status(&row, false).await);
                }
                Ok(json!({ "subchats": list }))
            }
            "subchat_send" => {
                let id = text("id").ok_or("`id` est obligatoire.")?;
                let message = text("text").ok_or("`text` est obligatoire.")?;
                let row = self.child_of(caller, &id).await?;
                if !settled(row.state) {
                    return Err("Ce sous-chat travaille encore : attends la fin de son tour (cadence__subchat_wait).".into());
                }
                let input = ChatSendInput {
                    session: Some(id.clone()),
                    text: message,
                    ai: None,
                    attachments: None,
                    permissions: None,
                    plugin: None,
                    repos: None,
                    model: None,
                    economy: None,
                    work: None,
                };
                self.send(input).await.map_err(|e| e.to_string())?;
                Ok(json!({ "sent": true, "id": id }))
            }
            "subchat_result" => {
                let id = text("id").ok_or("`id` est obligatoire.")?;
                let row = self.child_of(caller, &id).await?;
                if settled(row.state) {
                    self.mark_read(caller, &id);
                }
                Ok(self.status(&row, true).await)
            }
            "subchat_stop" => {
                let id = text("id").ok_or("`id` est obligatoire.")?;
                self.child_of(caller, &id).await?;
                self.interrupt(&id).await.map_err(|e| e.to_string())?;
                Ok(json!({ "stopping": true, "id": id }))
            }
            "subchat_wait" => {
                let ids: Vec<String> = args
                    .get("ids")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_default();
                let all = args.get("all").and_then(Value::as_bool).unwrap_or(false);
                let timeout = args.get("timeout").and_then(Value::as_u64).map(Duration::from_secs).unwrap_or(MAX_WAIT).min(MAX_WAIT);
                let deadline = tokio::time::Instant::now() + timeout;
                loop {
                    // Inscrit avant la lecture : une fin de tour entre les deux n'est pas perdue.
                    let notified = self.subchat_done.notified();
                    let children = self.store.children(caller).await.map_err(|e| e.to_string())?;
                    let watched: Vec<&ChatSessionRow> = children.iter().filter(|c| ids.is_empty() || ids.contains(&c.id)).collect();
                    if watched.is_empty() {
                        return Err("Aucun sous-chat à attendre (cadence__subchat_list).".into());
                    }
                    let unread: Vec<String> = self.reports.lock().unwrap().get(caller).cloned().unwrap_or_default();
                    // Fini et pas encore lu (compte rendu en attente), ou fini tout court quand on
                    // attend des sous-chats précis.
                    let done: Vec<&ChatSessionRow> =
                        watched.iter().copied().filter(|c| settled(c.state) && (unread.contains(&c.id) || !ids.is_empty())).collect();
                    let ready = if all { watched.iter().all(|c| settled(c.state)) } else { !done.is_empty() };
                    let now = tokio::time::Instant::now();
                    if ready || now >= deadline {
                        let mut finished = Vec::new();
                        for row in &done {
                            self.mark_read(caller, &row.id);
                            finished.push(self.status(row, true).await);
                        }
                        let running: Vec<Value> = watched
                            .iter()
                            .filter(|c| !settled(c.state))
                            .map(|c| json!({ "id": c.id, "title": c.title, "state": c.state }))
                            .collect();
                        return Ok(json!({ "finished": finished, "stillRunning": running, "timedOut": !ready }));
                    }
                    let _ = tokio::time::timeout_at(deadline, notified).await;
                }
            }
            _ => Err(format!("Outil inconnu : {tool}.")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn briefs_say_where_to_work() {
        let own = brief("Sprint 0.5", "Ajoute la route PDF.", SubCode::Own, &["o/app".into()]);
        assert!(own.contains("« Sprint 0.5 »") && own.contains("Ajoute la route PDF.") && own.contains("ton propre worktree de o/app"));
        let shared = brief("S", "T", SubCode::Parent, &["o/app".into()]);
        assert!(shared.contains("partages le worktree"));
        assert!(brief("S", "T", SubCode::None, &[]).contains("Aucun dépôt : tâche de recherche"));
        assert!(brief("S", "T", SubCode::Own, &[]).contains("Aucun dépôt n'est ouvert"));
    }

    #[test]
    fn reports_name_the_subchat_and_its_state() {
        let row = ChatSessionRow {
            id: "c1".into(),
            title: "API : route PDF".into(),
            ai: AiId::ClaudeCode,
            model: None,
            chosen_model: None,
            origin: "user".into(),
            mode: ChatMode::Chat,
            permissions: Permissions::Ask,
            state: ChatState::Failed,
            created_at: String::new(),
            updated_at: String::new(),
            group: None,
            hidden: false,
            economy: true,
            work: ChatWork::Auto,
            repos: Vec::new(),
            context: None,
            parent: Some("p".into()),
            delegation: None,
        };
        let text = report_text(&row, Some("  Route ajoutée.  "));
        assert!(text.starts_with(REPORT_PREFIX));
        assert_eq!(text, "[Compte rendu du sous-chat « API : route PDF » (c1) : en échec]\n\nRoute ajoutée.");
        assert!(report_text(&row, None).ends_with("(aucun message)"));
        assert!(settled(ChatState::WaitingReply) && !settled(ChatState::WaitingApproval));
    }
}
