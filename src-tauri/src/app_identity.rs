//! The name this instance keeps its data under.
//!
//! Normally `com.playout.client`, the bundle identifier. With `AETHER_PROFILE=rig` in the
//! environment everything (settings, rundown, media cache, logs, recovery, WebView storage) moves
//! to `com.playout.client.rig`, so a test instance never reads or writes the operator's data.

use std::sync::OnceLock;

pub const DEFAULT_IDENTIFIER: &str = "com.playout.client";
pub const PROFILE_ENV: &str = "AETHER_PROFILE";

/// The older folder in %APPDATA%, used for templates when no engine is found.
const TEMPLATE_FOLDER: &str = "PlayOutVue";

static IDENTIFIER: OnceLock<String> = OnceLock::new();

pub fn identifier() -> &'static str {
    IDENTIFIER.get_or_init(|| identifier_for(std::env::var(PROFILE_ENV).ok().as_deref()))
}

pub fn has_profile() -> bool {
    identifier() != DEFAULT_IDENTIFIER
}

pub fn template_folder() -> String {
    template_folder_for(identifier())
}

fn template_folder_for(identifier: &str) -> String {
    format!("{TEMPLATE_FOLDER}{}", identifier.strip_prefix(DEFAULT_IDENTIFIER).unwrap_or_default())
}

/// A profile that was asked for never falls back to the operator's data: characters that do not
/// belong in a folder name become `-` instead of making the name invalid.
fn identifier_for(profile: Option<&str>) -> String {
    let profile = profile.unwrap_or_default().trim();
    if profile.is_empty() {
        return DEFAULT_IDENTIFIER.to_string();
    }
    let safe: String = profile
        .chars()
        .take(32)
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    format!("{DEFAULT_IDENTIFIER}.{safe}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_a_profile_the_data_stays_where_it_always_was() {
        assert_eq!(identifier_for(None), "com.playout.client");
        assert_eq!(identifier_for(Some("  ")), "com.playout.client");
        assert_eq!(template_folder_for("com.playout.client"), "PlayOutVue");
        assert_eq!(template_folder_for("com.playout.client.rig"), "PlayOutVue.rig");
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["identifier"], DEFAULT_IDENTIFIER);
    }

    #[test]
    fn a_profile_never_resolves_to_the_operators_data_or_leaves_the_folder() {
        assert_eq!(identifier_for(Some("Rig")), "com.playout.client.rig");
        for odd in ["..", "../../x", "a\\b", "ελ", ".", "a b"] {
            let id = identifier_for(Some(odd));
            assert!(id.starts_with("com.playout.client.") && id.len() > DEFAULT_IDENTIFIER.len() + 1, "{id}");
            assert!(!id[DEFAULT_IDENTIFIER.len() + 1..].contains(['.', '/', '\\']), "{id}");
        }
    }

    /// Every data path has to go through `identifier()`, or a profile would share that one file.
    #[test]
    fn no_other_source_file_names_the_identifier() {
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        for entry in std::fs::read_dir(src).unwrap().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "rs") && path.file_name().unwrap() != "app_identity.rs" {
                let text = std::fs::read_to_string(&path).unwrap();
                for folder in ["\"com.playout.client", "\"PlayOutVue\""] {
                    assert!(!text.contains(folder), "{} hard-codes {folder}", path.display());
                }
            }
        }
    }
}
