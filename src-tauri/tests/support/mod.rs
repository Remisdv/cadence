//! Outils partagés des tests d'intégration.

use std::path::PathBuf;

/// Binaire d'exemple (`examples/<name>.rs`) construit par `cargo test` : cherché dans le dossier
/// `examples` d'un parent de l'exécutable de test, car selon la version de Cargo ce dernier vit
/// dans `target/debug/deps` ou dans `target/debug/build/<crate>/<hash>/deps`.
#[allow(dead_code)]
pub fn example(name: &str) -> PathBuf {
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    let exe = std::env::current_exe().unwrap();
    exe.ancestors()
        .map(|dir| dir.join("examples").join(&file))
        .find(|path| path.is_file())
        .unwrap_or_else(|| panic!("`cargo build --example {name}` d'abord (introuvable au-dessus de {})", exe.display()))
}
