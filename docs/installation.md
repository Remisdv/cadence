# Installation

Cadence fonctionne sous **Windows 10 / 11 (x64)** ; une version **Linux x64** (AppImage, .deb) est aussi publiée. L'installeur est publié sur la page des
[releases GitHub de Cadence](https://github.com/RemiSDV/cadence/releases) :
`Cadence_<version>_x64-setup.exe` (recommandé) ou `Cadence_<version>_x64_en-US.msi`.

## Avant d'installer

Cadence s'appuie sur des outils déjà présents sur votre machine :

- **Git** — pour les copies locales des dépôts et les worktrees de l'IA :
  [Git pour Windows](https://git-scm.com/download/win) (fournit aussi Git Credential Manager,
  utile à la connexion GitHub).
- **Facultatif : une IA de code** — Claude Code, Codex CLI, OpenCode, Antigravity CLI, GitHub
  Copilot CLI ou Grok Build, installée et connectée à
  votre compte. Aucune n'est obligatoire : Cadence s'utilise sans, et vous en connecterez une
  quand vous voudrez (onboarding, ou Réglages › IA de code).
- **Facultatif : la CLI GitHub (`gh`)** connectée (`gh auth login`) : Cadence peut reprendre sa
  session en un clic.

## Installer

1. Lancez `Cadence_<version>_x64-setup.exe`. L'installation se fait pour l'utilisateur courant,
   sans droits administrateur.
2. Cadence utilise **WebView2**, déjà présent sur Windows 10 à jour et Windows 11 ; s'il manque,
   l'installeur le télécharge.
3. Le jeton GitHub est rangé dans le **Gestionnaire d'identifiants Windows**.

Le `.msi` convient aux déploiements gérés (GPO, Intune). Les deux installeurs sont signés : si
SmartScreen avertit malgré tout, vérifiez que l'éditeur affiché est bien celui de Cadence.

## Mises à jour

Cadence vérifie discrètement au lancement si une nouvelle version est publiée. Le résultat
apparaît dans **Réglages › À propos** (et en pied de la navigation des réglages) :

1. **Rechercher une mise à jour** relance la vérification à la demande ;
2. **Télécharger et installer** récupère l'installeur, dont la signature est vérifiée sur votre
   machine avant toute installation (une mise à jour non signée par Cadence est refusée) ;
3. **Redémarrer maintenant** relance l'app sur la nouvelle version : l'installeur ferme et
   relance Cadence lui-même.

Les agents en cours reprennent leur file au lancement suivant. Aucune donnée n'est perdue : tout
l'état métier est sur GitHub, le cache local est conservé.

## Désinstaller

Paramètres › Applications › Cadence › Désinstaller ; les données restent dans
`%APPDATA%\app.cadence.desktop` et `%LOCALAPPDATA%\app.cadence.desktop`.

Pour retirer aussi le jeton GitHub, déconnectez-vous avant de désinstaller (Réglages › Comptes et
jetons › Se déconnecter), ou supprimez l'entrée `app.cadence.desktop` (compte `github`) du
Gestionnaire d'identifiants Windows.
