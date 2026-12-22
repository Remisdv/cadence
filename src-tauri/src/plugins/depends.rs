//! Dépendances entre plugins (`depends = ["gestion-projet"]` dans `plugin.toml`, `depends` dans
//! `catalog.json`).
//!
//! - installer depuis le catalogue installe d'abord les dépendances manquantes (`install_plan`) ;
//! - une archive locale ou un dossier de dev est refusé tant qu'une dépendance manque
//!   (`check_installed`) ;
//! - un plugin dont dépend un autre plugin installé ne se désinstalle pas (`check_uninstall`), ni
//!   ne se désactive tant que le dépendant est actif (`check_enabled`) ;
//! - l'interface d'un plugin peut appeler les outils de ses dépendances (`check_call`).

use super::{catalog::RawCatalog, manifest::Manifest, registry::PluginRegistry};
use crate::error::{AppError, AppResult};

/// Nom lisible d'un plugin qui n'est pas (encore) installé : celui du catalogue, sinon `None`.
pub type NameOf<'a> = &'a dyn Fn(&str) -> Option<String>;

/// Aucun nom connu : l'id sert de nom.
pub fn no_names(_: &str) -> Option<String> {
    None
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::Validation(message.into())
}

/// Nom d'un plugin : celui de son manifeste s'il est installé, sinon `names`, sinon l'id.
fn display_name(registry: &PluginRegistry, id: &str, names: NameOf) -> String {
    registry.manifest(id).map(|m| m.name).ok().or_else(|| names(id)).unwrap_or_else(|| id.to_string())
}

/// Les dépendances du manifeste doivent être installées (archive locale, dossier de dev).
pub fn check_installed(registry: &PluginRegistry, manifest: &Manifest, names: NameOf) -> AppResult<()> {
    match manifest.depends.iter().find(|dep| registry.entry(dep).is_err()) {
        Some(dep) => Err(invalid(format!(
            "Ce plugin nécessite « {} » : installez-le d'abord.",
            names(dep).unwrap_or_else(|| dep.clone())
        ))),
        None => Ok(()),
    }
}

/// Plugins installés qui dépendent de `id` (id, nom, activé). Un manifeste illisible ne compte pas.
pub fn dependents(registry: &PluginRegistry, id: &str) -> Vec<(String, String, bool)> {
    registry
        .ordered_ids()
        .into_iter()
        .filter(|other| other != id)
        .filter_map(|other| {
            let manifest = registry.manifest(&other).ok()?;
            let enabled = registry.entry(&other).is_ok_and(|e| e.enabled);
            manifest.depends.iter().any(|d| d == id).then_some((other, manifest.name, enabled))
        })
        .collect()
}

/// Refuse de désinstaller un plugin dont dépend un autre plugin installé.
pub fn check_uninstall(registry: &PluginRegistry, id: &str) -> AppResult<()> {
    match dependents(registry, id).into_iter().next() {
        Some((_, name, _)) => Err(invalid(format!("« {name} » dépend de ce plugin : désinstallez-le d'abord."))),
        None => Ok(()),
    }
}

/// Désactiver : refusé si un plugin actif en dépend. Activer : refusé si une dépendance est
/// absente ou désactivée.
pub fn check_enabled(registry: &PluginRegistry, id: &str, enabled: bool) -> AppResult<()> {
    if !enabled {
        if let Some((_, name, _)) = dependents(registry, id).into_iter().find(|(_, _, on)| *on) {
            return Err(invalid(format!("« {name} » dépend de ce plugin : désactivez-le d'abord.")));
        }
        return Ok(());
    }
    let Ok(manifest) = registry.manifest(id) else { return Ok(()) };
    for dep in &manifest.depends {
        match registry.entry(dep) {
            Err(_) => return Err(invalid(format!("Ce plugin nécessite « {dep} » : installez-le d'abord."))),
            Ok(entry) if !entry.enabled => {
                let name = display_name(registry, dep, &no_names);
                return Err(invalid(format!("Ce plugin nécessite « {name} » : activez-le d'abord.")));
            }
            Ok(_) => {}
        }
    }
    Ok(())
}

/// L'interface de `caller` peut appeler les outils de `target` : `target` est déclaré dans ses
/// `depends`, et les deux plugins sont installés et activés.
pub fn check_call(registry: &PluginRegistry, caller: &str, target: &str) -> AppResult<()> {
    if caller == target {
        return Ok(());
    }
    if !registry.entry(caller)?.enabled {
        return Err(invalid(format!("Le plugin « {caller} » est désactivé.")));
    }
    let manifest = registry.manifest(caller)?;
    if !manifest.depends.iter().any(|d| d == target) {
        return Err(invalid(format!("Le plugin « {caller} » ne dépend pas de « {target} » : appel refusé.")));
    }
    // L'activation de `target` est vérifiée par l'appelant, comme pour un appel direct.
    registry.entry(target).map(|_| ())
}

/// Ordre d'installation depuis le catalogue : les dépendances manquantes (récursivement, les
/// plus profondes d'abord), puis `id` lui-même (toujours présent, même déjà installé : mise à
/// jour). Une dépendance déjà installée n'est pas parcourue. Refuse une dépendance absente du
/// catalogue et un cycle.
pub fn install_plan(catalog: &RawCatalog, registry: &PluginRegistry, id: &str) -> AppResult<Vec<String>> {
    fn visit(
        catalog: &RawCatalog,
        registry: &PluginRegistry,
        id: &str,
        stack: &mut Vec<String>,
        plan: &mut Vec<String>,
    ) -> AppResult<()> {
        let entry = catalog
            .plugins
            .iter()
            .find(|e| e.id == id)
            .ok_or_else(|| invalid(format!("« {id} » n'est pas au catalogue.")))?;
        stack.push(id.to_string());
        for dep in &entry.depends {
            if registry.entry(dep).is_ok() || plan.contains(dep) {
                continue;
            }
            if stack.contains(dep) {
                let mut cycle = stack.clone();
                cycle.push(dep.clone());
                return Err(invalid(format!("Dépendances circulaires entre plugins : {}.", cycle.join(" → "))));
            }
            if !catalog.plugins.iter().any(|e| &e.id == dep) {
                return Err(invalid(format!(
                    "« {} » nécessite « {dep} », absent du catalogue : installez-le d'abord depuis un fichier.",
                    entry.name
                )));
            }
            visit(catalog, registry, dep, stack, plan)?;
        }
        stack.pop();
        if !plan.iter().any(|p| p == id) {
            plan.push(id.to_string());
        }
        Ok(())
    }
    let mut plan = Vec::new();
    visit(catalog, registry, id, &mut Vec::new(), &mut plan)?;
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::plugins::registry::{InstalledEntry, PluginSource};

    fn catalog(entries: &[(&str, &[&str])]) -> RawCatalog {
        let plugins: Vec<serde_json::Value> = entries
            .iter()
            .map(|(id, deps)| {
                serde_json::json!({
                    "id": id, "name": format!("Nom {id}"), "version": "1.0.0",
                    "url": format!("https://x/{id}.zip"), "depends": deps,
                })
            })
            .collect();
        serde_json::from_value(serde_json::json!({ "plugins": plugins })).unwrap()
    }

    /// Plugin installé dans `root`, avec ses `depends`.
    fn installed(registry: &PluginRegistry, id: &str, depends: &[&str], enabled: bool) {
        let dir = registry.root().join(id).join("0.1.0");
        fs::create_dir_all(&dir).unwrap();
        let deps = depends.iter().map(|d| format!("\"{d}\"")).collect::<Vec<_>>().join(", ");
        fs::write(
            dir.join("plugin.toml"),
            format!(
                "api = 1\nid = \"{id}\"\nname = \"Nom {id}\"\nversion = \"0.1.0\"\nauthors = [\"a\"]\nmin_cadence = \"0.1.0\"\ndepends = [{deps}]\n"
            ),
        )
        .unwrap();
        let entry = InstalledEntry { version: "0.1.0".into(), previous: None, source: PluginSource::Catalog, dev_path: None, enabled };
        registry.put(id, entry).unwrap();
    }

    #[test]
    fn plans_missing_dependencies_first() {
        let root = crate::app_settings::temp_dir("depends-plan");
        let registry = PluginRegistry::load(root.clone(), "0.3.0");
        let raw = catalog(&[
            ("developpement", &["gestion-projet", "outils-git"]),
            ("gestion-projet", &["socle"]),
            ("outils-git", &["socle"]),
            ("socle", &[]),
            ("orphelin", &["absent"]),
            ("boucle-a", &["boucle-b"]),
            ("boucle-b", &["boucle-a"]),
        ]);
        assert_eq!(
            install_plan(&raw, &registry, "developpement").unwrap(),
            ["socle", "gestion-projet", "outils-git", "developpement"],
            "dépendances partagées installées une fois, les plus profondes d'abord"
        );
        installed(&registry, "gestion-projet", &[], true);
        assert_eq!(install_plan(&raw, &registry, "developpement").unwrap(), ["socle", "outils-git", "developpement"]);
        assert_eq!(install_plan(&raw, &registry, "gestion-projet").unwrap(), ["socle", "gestion-projet"], "mise à jour");
        let err = install_plan(&raw, &registry, "orphelin").unwrap_err().to_string();
        assert!(err.contains("« absent »") && err.contains("absent du catalogue"), "{err}");
        let err = install_plan(&raw, &registry, "boucle-a").unwrap_err().to_string();
        assert!(err.contains("boucle-a → boucle-b → boucle-a"), "{err}");
        assert!(install_plan(&raw, &registry, "inconnu").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn guards_uninstall_disable_and_calls() {
        let root = crate::app_settings::temp_dir("depends-guards");
        let registry = PluginRegistry::load(root.clone(), "0.3.0");
        installed(&registry, "gestion-projet", &[], true);
        installed(&registry, "developpement", &["gestion-projet"], true);
        installed(&registry, "journal", &[], true);

        let m = registry.manifest("developpement").unwrap();
        assert!(check_installed(&registry, &m, &no_names).is_ok());
        let mut orphan = m.clone();
        orphan.depends = vec!["revue".into()];
        let names = |id: &str| (id == "revue").then(|| "Revue de code".to_string());
        assert_eq!(
            check_installed(&registry, &orphan, &names).unwrap_err().to_string(),
            "Ce plugin nécessite « Revue de code » : installez-le d'abord."
        );
        assert!(check_installed(&registry, &orphan, &no_names).unwrap_err().to_string().contains("« revue »"));

        assert_eq!(
            check_uninstall(&registry, "gestion-projet").unwrap_err().to_string(),
            "« Nom developpement » dépend de ce plugin : désinstallez-le d'abord."
        );
        assert!(check_uninstall(&registry, "developpement").is_ok());
        assert!(check_enabled(&registry, "gestion-projet", false).unwrap_err().to_string().contains("désactivez-le d'abord"));
        registry.set_enabled("developpement", false).unwrap();
        assert!(check_enabled(&registry, "gestion-projet", false).is_ok(), "dépendant désactivé");
        assert!(check_uninstall(&registry, "gestion-projet").is_err(), "mais toujours installé");
        registry.set_enabled("gestion-projet", false).unwrap();
        assert!(check_enabled(&registry, "developpement", true).unwrap_err().to_string().contains("activez-le d'abord"));
        registry.set_enabled("gestion-projet", true).unwrap();
        assert!(check_enabled(&registry, "developpement", true).is_ok());

        assert!(check_call(&registry, "developpement", "gestion-projet").is_err(), "appelant désactivé");
        registry.set_enabled("developpement", true).unwrap();
        assert!(check_call(&registry, "developpement", "gestion-projet").is_ok());
        assert!(check_call(&registry, "developpement", "developpement").is_ok());
        assert!(check_call(&registry, "developpement", "journal").unwrap_err().to_string().contains("ne dépend pas"));
        assert!(check_call(&registry, "gestion-projet", "developpement").is_err(), "pas dans l'autre sens");
        assert!(check_call(&registry, "inconnu", "gestion-projet").is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
