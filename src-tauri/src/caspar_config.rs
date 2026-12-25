use quick_xml::{de::from_str, se::to_string};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename = "configuration")]
pub struct CasparConfiguration {
    #[serde(rename = "log-level", alias = "log_level", alias = "logLevel", skip_serializing_if = "Option::is_none")]
    pub log_level: Option<String>,
    #[serde(rename = "log-align-columns", alias = "log_align_columns", alias = "logAlignColumns", skip_serializing_if = "Option::is_none")]
    pub log_align_columns: Option<bool>,
    #[serde(rename = "lock-clear-phrase", alias = "lock_clear_phrase", alias = "lockClearPhrase", skip_serializing_if = "Option::is_none")]
    pub lock_clear_phrase: Option<String>,
    #[serde(default)]
    pub paths: CasparPaths,
    #[serde(default)]
    pub channels: CasparChannels,
    #[serde(default)]
    pub controllers: CasparControllers,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amcp: Option<CasparAmcp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub osc: Option<CasparOsc>,
}

impl Default for CasparConfiguration {
    fn default() -> Self {
        Self {
            log_level: Some("info".to_string()),
            log_align_columns: Some(true),
            lock_clear_phrase: Some("secret".to_string()),
            paths: CasparPaths::default(),
            channels: CasparChannels {
                channels: vec![CasparChannel::default()],
            },
            controllers: CasparControllers {
                tcp: vec![CasparTcpController::default()],
            },
            amcp: Some(CasparAmcp::default()),
            osc: Some(CasparOsc::default()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparPaths {
    #[serde(rename = "media-path", alias = "media_path", alias = "mediaPath", skip_serializing_if = "Option::is_none")]
    pub media_path: Option<String>,
    #[serde(rename = "log-path", alias = "log_path", alias = "logPath", skip_serializing_if = "Option::is_none")]
    pub log_path: Option<String>,
    #[serde(rename = "data-path", alias = "data_path", alias = "dataPath", skip_serializing_if = "Option::is_none")]
    pub data_path: Option<String>,
    #[serde(rename = "template-path", alias = "template_path", alias = "templatePath", skip_serializing_if = "Option::is_none")]
    pub template_path: Option<String>,
    #[serde(rename = "font-path", alias = "font_path", alias = "fontPath", skip_serializing_if = "Option::is_none")]
    pub font_path: Option<String>,
}

impl Default for CasparPaths {
    fn default() -> Self {
        Self {
            media_path: Some("C:/CasparCG/Media".to_string()),
            log_path: Some("log/".to_string()),
            data_path: Some("C:/CasparCG/Data".to_string()),
            template_path: Some("template/".to_string()),
            font_path: Some("font/".to_string()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CasparChannels {
    #[serde(rename = "channel", alias = "channels", default, skip_serializing_if = "Vec::is_empty")]
    pub channels: Vec<CasparChannel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparChannel {
    #[serde(rename = "video-mode", alias = "video_mode", alias = "videoMode", skip_serializing_if = "Option::is_none")]
    pub video_mode: Option<String>,
    #[serde(default)]
    pub consumers: CasparConsumers,
}

impl Default for CasparChannel {
    fn default() -> Self {
        Self {
            video_mode: Some("1080i5000".to_string()),
            consumers: CasparConsumers {
                screens: vec![CasparScreenConsumer::default()],
                system_audio: vec![CasparSystemAudioConsumer::default()],
                decklinks: Vec::new(),
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CasparConsumers {
    #[serde(rename = "screen", alias = "screens", default, skip_serializing_if = "Vec::is_empty")]
    pub screens: Vec<CasparScreenConsumer>,
    #[serde(rename = "system-audio", alias = "system_audio", alias = "systemAudio", default, skip_serializing_if = "Vec::is_empty")]
    pub system_audio: Vec<CasparSystemAudioConsumer>,
    #[serde(rename = "decklink", alias = "decklinks", default, skip_serializing_if = "Vec::is_empty")]
    pub decklinks: Vec<CasparDecklinkConsumer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparScreenConsumer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<i32>,
    #[serde(rename = "aspect-ratio", alias = "aspect_ratio", alias = "aspectRatio", skip_serializing_if = "Option::is_none")]
    pub aspect_ratio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stretch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub windowed: Option<bool>,
    #[serde(rename = "key-only", alias = "key_only", alias = "keyOnly", skip_serializing_if = "Option::is_none")]
    pub key_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vsync: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub borderless: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interactive: Option<bool>,
    #[serde(rename = "always-on-top", alias = "always_on_top", alias = "alwaysOnTop", skip_serializing_if = "Option::is_none")]
    pub always_on_top: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<i32>,
    #[serde(rename = "sbs-key", alias = "sbs_key", alias = "sbsKey", skip_serializing_if = "Option::is_none")]
    pub sbs_key: Option<bool>,
    #[serde(rename = "colour-space", alias = "colour_space", alias = "colourSpace", skip_serializing_if = "Option::is_none")]
    pub colour_space: Option<String>,
}

impl Default for CasparScreenConsumer {
    fn default() -> Self {
        Self {
            device: Some(1),
            aspect_ratio: Some("default".to_string()),
            stretch: Some("fill".to_string()),
            windowed: Some(true),
            key_only: Some(false),
            vsync: Some(false),
            borderless: Some(false),
            interactive: Some(true),
            always_on_top: Some(false),
            x: Some(0),
            y: Some(0),
            width: Some(0),
            height: Some(0),
            sbs_key: Some(false),
            colour_space: Some("RGB".to_string()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparSystemAudioConsumer {
    #[serde(rename = "channel-layout", alias = "channel_layout", alias = "channelLayout", skip_serializing_if = "Option::is_none")]
    pub channel_layout: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency: Option<i32>,
}

impl Default for CasparSystemAudioConsumer {
    fn default() -> Self {
        Self {
            channel_layout: Some("stereo".to_string()),
            latency: Some(200),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparDecklinkConsumer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<i32>,
    #[serde(rename = "key-device", alias = "key_device", alias = "keyDevice", skip_serializing_if = "Option::is_none")]
    pub key_device: Option<i32>,
    #[serde(rename = "embedded-audio", alias = "embedded_audio", alias = "embeddedAudio", skip_serializing_if = "Option::is_none")]
    pub embedded_audio: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keyer: Option<String>,
    #[serde(rename = "key-only", alias = "key_only", alias = "keyOnly", skip_serializing_if = "Option::is_none")]
    pub key_only: Option<bool>,
    #[serde(rename = "buffer-depth", alias = "buffer_depth", alias = "bufferDepth", skip_serializing_if = "Option::is_none")]
    pub buffer_depth: Option<i32>,
}

impl Default for CasparDecklinkConsumer {
    fn default() -> Self {
        Self {
            device: Some(1),
            key_device: None,
            embedded_audio: Some(false),
            latency: Some("normal".to_string()),
            keyer: Some("external".to_string()),
            key_only: Some(false),
            buffer_depth: Some(3),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CasparControllers {
    #[serde(rename = "tcp", default, skip_serializing_if = "Vec::is_empty")]
    pub tcp: Vec<CasparTcpController>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparTcpController {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
}

impl Default for CasparTcpController {
    fn default() -> Self {
        Self {
            port: Some(5250),
            protocol: Some("AMCP".to_string()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparAmcp {
    #[serde(rename = "media-server", alias = "media_server", alias = "mediaServer", skip_serializing_if = "Option::is_none")]
    pub media_server: Option<CasparMediaServer>,
}

impl Default for CasparAmcp {
    fn default() -> Self {
        Self {
            media_server: Some(CasparMediaServer::default()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparMediaServer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<i32>,
}

impl Default for CasparMediaServer {
    fn default() -> Self {
        Self {
            host: Some("localhost".to_string()),
            port: Some(8000),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CasparOsc {
    #[serde(rename = "default-port", alias = "default_port", alias = "defaultPort", skip_serializing_if = "Option::is_none")]
    pub default_port: Option<i32>,
    #[serde(rename = "disable-send-to-amcp-clients", alias = "disable_send_to_amcp_clients", alias = "disableSendToAmcpClients", skip_serializing_if = "Option::is_none")]
    pub disable_send_to_amcp_clients: Option<bool>,
}

impl Default for CasparOsc {
    fn default() -> Self {
        Self {
            default_port: Some(6250),
            disable_send_to_amcp_clients: Some(false),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CasparConfigLoadResult {
    pub path: String,
    pub raw_xml: String,
    pub config: CasparConfiguration,
}

fn default_decklink_output() -> i32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckLinkApplyPayload {
    #[serde(default)]
    pub path: String,
    #[serde(default, alias = "channel_index")]
    pub channel_index: usize,
    #[serde(default = "default_decklink_output", alias = "output_device")]
    pub output_device: i32,
    #[serde(default, alias = "key_device")]
    pub key_device: Option<i32>,
    #[serde(default, alias = "embedded_audio")]
    pub embedded_audio: Option<bool>,
    #[serde(default, alias = "buffer_depth")]
    pub buffer_depth: Option<i32>,
    #[serde(default)]
    pub latency: Option<String>,
    #[serde(default)]
    pub keyer: Option<String>,
    #[serde(default, alias = "video_mode")]
    pub video_mode: Option<String>,
    #[serde(default, alias = "enable_screen_consumer")]
    pub enable_screen_consumer: Option<bool>,
    #[serde(default, alias = "deploy_templates")]
    pub deploy_templates: Option<bool>,
    #[serde(default, alias = "template_path")]
    pub template_path: Option<String>,
    #[serde(default, alias = "media_path")]
    pub media_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeckLinkApplyResult {
    pub backup_path: String,
    pub raw_xml: String,
    pub channel_index: usize,
    pub output_device: i32,
    pub templates_deployed: Option<TemplateDeployResult>,
    /// Why the graphics were not installed. The rest of the configuration was.
    pub template_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TemplateDeployResult {
    pub template_dir: String,
    pub deployed: Vec<String>,
    /// Left as they were, on purpose.
    pub skipped: Vec<String>,
    /// Not written, each with the reason. The graphics on air do not need them.
    pub failed: Vec<String>,
}

pub const TEMPLATE_ADVISORY: &str = include_str!("../../public/templates/playout/advisory.html");
pub const TEMPLATE_LOGO: &str = include_str!("../../public/templates/playout/logo.html");
pub const TEMPLATE_ADVISORY_STUDIO: &str = include_str!("../../public/templates/playout/advisory_studio.html");
pub const TEMPLATE_OVERLAY: &str = include_str!("../../public/templates/playout/overlay.html");
pub const TEMPLATE_CRAWL: &str = include_str!("../../public/templates/playout/crawl.html");
pub const TEMPLATE_GSAP: &str = include_str!("../../public/templates/playout/vendor/gsap.min.js");
pub const TEMPLATE_ESR_PRESETS: &str = include_str!("../../public/templates/playout/esr_presets.json");

/// A page that `scripts/build-advisory.mjs` builds.
pub struct AdvisoryPage {
    pub file: &'static str,
    /// What its head says it is. Up to 3.x the Studio was called `advisory.html`,
    /// so the name of a file on the disk does not tell what is in it.
    marker: &'static str,
    embedded: &'static str,
}

/// What CasparCG loads for `playout/advisory`.
pub const ADVISORY_ON_AIR: AdvisoryPage = AdvisoryPage {
    file: "advisory.html",
    marker: r#"<meta name="aether-template" content="advisory-onair" data-logo-layer="30">"#,
    embedded: TEMPLATE_ADVISORY,
};
/// What CasparCG loads for `playout/logo`: the station logo and the show tag.
/// The `data-logo-layer` in the marker of `advisory.html` says that it leaves
/// them out when the payload asks for it.
pub const ADVISORY_LOGO: AdvisoryPage = AdvisoryPage {
    file: "logo.html",
    marker: r#"<meta name="aether-template" content="logo-onair">"#,
    embedded: TEMPLATE_LOGO,
};
pub const ADVISORY_STUDIO: AdvisoryPage = AdvisoryPage {
    file: "advisory_studio.html",
    marker: r#"<meta name="aether-template" content="advisory-studio">"#,
    embedded: TEMPLATE_ADVISORY_STUDIO,
};

/// What CasparCG loads for `playout/overlay`: the graphics that an operator takes from the bar.
pub const OVERLAY: AdvisoryPage = AdvisoryPage {
    file: "overlay.html",
    marker: r#"<meta name="aether-template" content="overlay-onair">"#,
    embedded: TEMPLATE_OVERLAY,
};

impl AdvisoryPage {
    /// The page with the preset baked in: from the workspace when there is one, else the embedded copy.
    pub fn with_preset(&self, preset: Option<&serde_json::Value>) -> String {
        let rel = format!("public/templates/playout/{}", self.file);
        self.find_in(&crate::studio_server::resolve_all_workspace_targets(&rel), preset)
    }

    /// Why the file of this page in the template folder is not this page, if it is not.
    fn problem_in(&self, template_dir: &Path) -> Option<String> {
        let path = template_dir.join("playout").join(self.file);
        let mut head = Vec::new();
        let read = std::fs::File::open(&path).and_then(|file| std::io::Read::read_to_end(&mut std::io::Read::take(file, 4096), &mut head));
        if let Err(why) = read {
            return Some(format!("{}: {why}", path.display()));
        }
        (!String::from_utf8_lossy(&head).contains(self.marker)).then(|| format!("{} is from another version", path.display()))
    }

    fn find_in(&self, candidates: &[PathBuf], preset: Option<&serde_json::Value>) -> String {
        let content = candidates
            .iter()
            .filter_map(|path| std::fs::read_to_string(path).ok())
            .find(|content| content.contains(self.marker))
            .unwrap_or_else(|| self.embedded.to_string());
        match preset {
            Some(preset) => crate::studio_server::bake_preset_into_template_content(&content, preset),
            None => content,
        }
    }
}

/// Vendored broadcast faces, Greek + Latin subsets.
///
/// The render host has no internet. Loading these from Google Fonts meant the
/// studio previewed the real face while transmission silently fell through to
/// the local fallback stack, so what the operator approved was not what aired.
/// They deploy next to the template, like vendor/gsap.min.js.
pub const TEMPLATE_FONTS: &[(&str, &[u8])] = &[
    ("inter-greek-ext.woff2", include_bytes!("../../public/templates/playout/fonts/inter-greek-ext.woff2")),
    ("inter-greek.woff2", include_bytes!("../../public/templates/playout/fonts/inter-greek.woff2")),
    ("inter-latin-ext.woff2", include_bytes!("../../public/templates/playout/fonts/inter-latin-ext.woff2")),
    ("inter-latin.woff2", include_bytes!("../../public/templates/playout/fonts/inter-latin.woff2")),
    ("montserrat-latin-ext.woff2", include_bytes!("../../public/templates/playout/fonts/montserrat-latin-ext.woff2")),
    ("montserrat-latin.woff2", include_bytes!("../../public/templates/playout/fonts/montserrat-latin.woff2")),
    ("roboto-greek-ext.woff2", include_bytes!("../../public/templates/playout/fonts/roboto-greek-ext.woff2")),
    ("roboto-greek.woff2", include_bytes!("../../public/templates/playout/fonts/roboto-greek.woff2")),
    ("roboto-latin-ext.woff2", include_bytes!("../../public/templates/playout/fonts/roboto-latin-ext.woff2")),
    ("roboto-latin.woff2", include_bytes!("../../public/templates/playout/fonts/roboto-latin.woff2")),
    ("roboto-mono-greek.woff2", include_bytes!("../../public/templates/playout/fonts/roboto-mono-greek.woff2")),
    ("roboto-mono-latin-ext.woff2", include_bytes!("../../public/templates/playout/fonts/roboto-mono-latin-ext.woff2")),
    ("roboto-mono-latin.woff2", include_bytes!("../../public/templates/playout/fonts/roboto-mono-latin.woff2")),
];

pub(crate) fn resolve_caspar_template_dir<R: Runtime>(app: Option<&AppHandle<R>>, explicit: Option<&str>) -> PathBuf {
    if let Some(p) = explicit {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            let mut pb = PathBuf::from(trimmed);
            if pb.file_name().and_then(|n| n.to_str()) == Some("advisory.html") {
                if let Some(parent) = pb.parent() {
                    pb = parent.to_path_buf();
                }
            }
            if pb.file_name().and_then(|n| n.to_str()) == Some("playout") {
                if let Some(parent) = pb.parent() {
                    return parent.to_path_buf();
                }
            }
            if pb.exists() {
                return pb;
            }
        }
    }

    if let Some(app_handle) = app {
        if let Some(state) = app_handle.try_state::<crate::runtime_settings::RuntimeSettingsState>() {
            let settings = state.snapshot();
            let exe_opt = crate::caspar_process::resolve_caspar_executable(&settings.casparcg_executable_path)
                .or_else(|| crate::caspar_process::resolve_caspar_executable(""));
            if let Some(exe_path) = exe_opt {
                let cwd = crate::caspar_process::resolve_caspar_cwd(&exe_path);
                let cand1 = cwd.join("template");
                let cand2 = cwd.join("templates");
                if cand2.exists() {
                    return cand2;
                }
                return cand1;
            }
        }
    }

    if let Some(exe_path) = crate::caspar_process::resolve_caspar_executable("") {
        let cwd = crate::caspar_process::resolve_caspar_cwd(&exe_path);
        let cand1 = cwd.join("template");
        let cand2 = cwd.join("templates");
        if cand2.exists() {
            return cand2;
        }
        return cand1;
    }

    dirs_next::data_dir()
        .map(|d| d.join(crate::app_identity::template_folder()).join("templates"))
        .unwrap_or_else(|| PathBuf::from("./templates"))
}

/// Writes a file and reads it back: a deploy must not say "done" about a file
/// that CasparCG cannot read, or that something else changed on the way.
pub(crate) fn write_and_verify(path: &Path, bytes: &[u8]) -> Result<(), String> {
    crate::atomic_fs::write_atomic(path, bytes)
        .map_err(|e| format!("Failed to write template '{}': {}", path.display(), e))?;
    let written = std::fs::read(path)
        .map_err(|e| format!("Failed to read back template '{}': {}", path.display(), e))?;
    if written != bytes {
        return Err(format!("Template '{}' does not contain what was written to it", path.display()));
    }
    Ok(())
}

/// Installs the templates in `target_dir`.
fn write_template_files(
    target_dir: &Path,
    on_air: &str,
    logo: &str,
    studio: &str,
    preset: Option<&serde_json::Value>,
    overwrite: bool,
) -> Result<TemplateDeployResult, String> {
    for (what, dir) in [
        ("template", target_dir.to_path_buf()),
        ("vendor", target_dir.join("vendor")),
        ("fonts", target_dir.join("fonts")),
    ] {
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create {} directory '{}': {}", what, dir.display(), e))?;
    }

    let mut files: Vec<(String, &[u8])> = vec![
        (ADVISORY_LOGO.file.into(), logo.as_bytes()),
        (ADVISORY_ON_AIR.file.into(), on_air.as_bytes()),
        ("crawl.html".into(), TEMPLATE_CRAWL.as_bytes()),
        (OVERLAY.file.into(), OVERLAY.embedded.as_bytes()),
        ("esr_presets.json".into(), TEMPLATE_ESR_PRESETS.as_bytes()),
        ("vendor/gsap.min.js".into(), TEMPLATE_GSAP.as_bytes()),
    ];
    // The vendored faces the template's @font-face rules point at.
    files.extend(TEMPLATE_FONTS.iter().map(|(name, bytes)| (format!("fonts/{name}"), *bytes)));

    let mut deployed = Vec::new();
    let mut skipped = Vec::new();
    let mut failed = Vec::new();
    for (name, bytes) in files {
        let path = target_dir.join(&name);
        if path.exists() && !overwrite {
            skipped.push(format!("playout/{name}"));
        } else {
            write_and_verify(&path, bytes)?;
            deployed.push(format!("playout/{name}"));
        }
    }

    // The graphics are complete here. CasparCG reads neither of the next two (the Studio opens from
    // Aether, and the pages carry the preset themselves), so a failure is said, not returned.
    let mut extras = Vec::new();
    if target_dir.join(ADVISORY_STUDIO.file).exists() && !overwrite {
        skipped.push(format!("playout/{}", ADVISORY_STUDIO.file));
    } else {
        extras.push((ADVISORY_STUDIO.file, studio.to_string()));
    }
    // The standalone advisory_default_preset.json, for sidecar visibility.
    if let Some(preset_json) = preset.and_then(|p| serde_json::to_string_pretty(p).ok()) {
        extras.push(("advisory_default_preset.json", preset_json));
    }
    for (name, content) in extras {
        match write_and_verify(&target_dir.join(name), content.as_bytes()) {
            Ok(()) => deployed.push(format!("playout/{name}")),
            Err(why) => {
                log::error!("{why}");
                failed.push(format!("playout/{name} ({why})"));
            }
        }
    }

    Ok(TemplateDeployResult { template_dir: target_dir.to_string_lossy().into_owned(), deployed, skipped, failed })
}

/// The pages, and next to them the station logo when it is a picture. `place` puts it there.
async fn install_graphics<F>(
    target_dir: &Path,
    preset: Option<&serde_json::Value>,
    logo_image: Option<String>,
    overwrite: bool,
    place: impl FnOnce(PathBuf, String) -> F,
) -> Result<TemplateDeployResult, String>
where
    F: std::future::Future<Output = Result<(), String>>,
{
    let mut result = write_template_files(
        target_dir,
        &ADVISORY_ON_AIR.with_preset(preset),
        &ADVISORY_LOGO.with_preset(preset),
        &ADVISORY_STUDIO.with_preset(preset),
        preset,
        overwrite,
    )?;
    // Without it the pages keep the logo they show, so a failure here is said, not returned.
    if let Some(image) = logo_image {
        match place(target_dir.to_path_buf(), image.clone()).await {
            Ok(()) => result.deployed.push(format!("playout/{image}")),
            Err(why) => {
                log::error!("the station logo was not deployed: {why}");
                result.failed.push(format!("playout/{image} ({why})"));
            }
        }
    }
    Ok(result)
}

/// Whether the running engine can show the logo on a layer of its own.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GraphicsTemplates {
    /// `playout/logo` on layer 30 and a `playout/advisory` that leaves the logo out.
    pub split: bool,
    /// Why not, or where the templates are.
    pub reason: String,
}

/// The template folder in an `INFO PATHS` reply, absolute: the engine resolves
/// a relative one against the folder it was started in.
fn template_dir_of(info_paths: &str) -> Option<PathBuf> {
    #[derive(Deserialize)]
    #[serde(rename_all = "kebab-case")]
    struct Paths {
        template_path: Option<String>,
        initial_path: Option<String>,
    }
    let paths: Paths = quick_xml::de::from_str(info_paths.get(info_paths.find('<')?..)?).ok()?;
    let folder = paths.template_path.map(|p| p.trim().to_string()).filter(|p| !p.is_empty())?;
    let folder = PathBuf::from(folder);
    if folder.is_absolute() {
        return Some(folder);
    }
    let start = PathBuf::from(paths.initial_path?.trim());
    start.is_absolute().then(|| start.join(folder))
}

/// The files decide, not the version of Aether: they stay the old ones until the next deploy.
fn check_split_templates(template_dir: &Path) -> GraphicsTemplates {
    match [&ADVISORY_ON_AIR, &ADVISORY_LOGO].iter().find_map(|page| page.problem_in(template_dir)) {
        Some(reason) => GraphicsTemplates { split: false, reason },
        None => GraphicsTemplates { split: true, reason: template_dir.display().to_string() },
    }
}

/// Why the engine that gave this reply to `INFO PATHS` cannot show `page`. A reply that names no
/// folder is no reason: the engine itself refuses a page that it does not find.
pub(crate) async fn engine_page_problem(info_paths: &str, page: &'static AdvisoryPage) -> Option<String> {
    let dir = template_dir_of(info_paths)?;
    // The folder can be on a share that does not answer.
    let look = tokio::task::spawn_blocking(move || page.problem_in(&dir));
    match tokio::time::timeout(std::time::Duration::from_secs(2), look).await {
        Ok(Ok(problem)) => problem,
        Ok(Err(why)) => Some(why.to_string()),
        Err(_) => Some("the template folder does not answer".into()),
    }
}

/// A take may wait for the engine to say where its templates are, and for that folder, which can be
/// on a share that does not answer.
pub(crate) const TEMPLATE_DIR_LIMIT: std::time::Duration = std::time::Duration::from_secs(2);

/// Where the running engine loads its templates from, or why it cannot say.
async fn engine_template_dir(client: &crate::amcp::AmcpClient) -> Result<PathBuf, String> {
    let reply = client.send("INFO PATHS").await.map_err(|why| format!("INFO PATHS: {why}"))?;
    if !reply.is_ok() {
        return Err(format!("INFO PATHS answered {}", reply.code));
    }
    template_dir_of(&reply.body).ok_or_else(|| "INFO PATHS names no template folder".into())
}

/// The folder of the graphics pages that CasparCG loads: the engine that runs knows it. The one of
/// the settings only when no engine can say.
pub(crate) async fn graphics_pages_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    let asked = async {
        match app.try_state::<crate::amcp::AmcpClient>() {
            Some(client) => engine_template_dir(&client).await,
            None => Err("no connection".into()),
        }
    };
    pages_dir(asked, || resolve_caspar_template_dir(Some(app), None)).await
}

async fn pages_dir(asked: impl std::future::Future<Output = Result<PathBuf, String>>, of_the_settings: impl FnOnce() -> PathBuf) -> PathBuf {
    let dir = match tokio::time::timeout(TEMPLATE_DIR_LIMIT, asked).await {
        Ok(Ok(dir)) => dir,
        _ => of_the_settings(),
    };
    dir.join("playout")
}

/// Asks the running engine where its templates are and looks at them. Whatever
/// cannot be read means `split: false`: one page draws everything, as before 4.0.
#[tauri::command]
pub async fn caspar_graphics_templates(client: State<'_, crate::amcp::AmcpClient>) -> Result<GraphicsTemplates, String> {
    let no = |reason: String| Ok(GraphicsTemplates { split: false, reason });
    let dir = match engine_template_dir(&client).await {
        Ok(dir) => dir,
        Err(why) => return no(why),
    };
    let look = tokio::task::spawn_blocking(move || check_split_templates(&dir));
    match tokio::time::timeout(TEMPLATE_DIR_LIMIT, look).await {
        Ok(Ok(found)) => Ok(found),
        Ok(Err(why)) => no(why.to_string()),
        Err(_) => no("the template folder does not answer".into()),
    }
}

#[tauri::command]
pub async fn deploy_caspar_templates<R: Runtime>(
    app: AppHandle<R>,
    template_path: Option<String>,
    media_path: Option<String>,
    overwrite: Option<bool>,
) -> Result<TemplateDeployResult, String> {
    let base_dir = resolve_caspar_template_dir(Some(&app), template_path.as_deref());
    let target_dir = base_dir.join("playout");
    let overwrite_files = overwrite.unwrap_or(false);

    // Check if a saved custom default preset exists, and bake it directly into the pages
    let preset = crate::studio_server::load_saved_default_preset(&app);
    let logo_image = crate::studio_server::station_logo_image(&app, preset.as_ref());
    let place = |pages, image| crate::graphics::place_logo_image(&app, pages, image);
    let mut result = install_graphics(&target_dir, preset.as_ref(), logo_image, overwrite_files, place).await?;

    // PlayOut fork: the fallback slate (`FALLBACK 1-10 "playout/emergency" LOOP`)
    // lives in the media folder, next to the clips.
    match media_path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        Some(media) => {
            let slate_dir = PathBuf::from(strip_verbatim_prefix(media)).join("playout");
            let slate_path = slate_dir.join(crate::caspar_fork::EMERGENCY_SLATE_FILE);
            let name = format!("media/playout/{}", crate::caspar_fork::EMERGENCY_SLATE_FILE);
            if slate_path.exists() && !overwrite_files {
                result.skipped.push(name);
            } else {
                std::fs::create_dir_all(&slate_dir)
                    .map_err(|e| format!("Failed to create '{}': {}", slate_dir.display(), e))?;
                let png = crate::caspar_fork::emergency_slate_png()?;
                crate::atomic_fs::write_atomic(&slate_path, &png)
                    .map_err(|e| format!("Failed to write the fallback slate '{}': {}", slate_path.display(), e))?;
                result.deployed.push(name);
            }
        }
        None => result.skipped.push("media/playout/emergency.png (no media folder configured)".into()),
    }

    // Read again: a logo that was chosen during the deploy must not go back to the old one on air.
    let _ = app.emit("caspar://template-deployed", crate::studio_server::load_saved_default_preset(&app));

    Ok(result)
}

pub(crate) fn strip_verbatim_prefix(path_str: &str) -> String {
    if let Some(stripped) = path_str.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", stripped)
    } else if let Some(stripped) = path_str.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        path_str.to_string()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct StudioOpened {
    pub url: String,
    /// Why the graphics were not deployed on the way. The Studio opens all the same.
    pub deploy_error: Option<String>,
}

#[tauri::command]
pub async fn open_cg_studio_in_browser<R: Runtime>(
    app: AppHandle<R>,
    template_path: Option<String>,
) -> Result<StudioOpened, String> {
    let port = crate::studio_server::ensure_studio_server(&app).await?;
    // The Studio previews with the engine's copy of the templates, so that copy is made current.
    let deploy_error = deploy_caspar_templates(app.clone(), template_path, None, Some(true)).await.err();
    if let Some(why) = &deploy_error {
        log::error!("the templates were not deployed while opening CG Studio: {why}");
    }
    // The per-launch bearer token travels in the URL once; the Studio page reads it and attaches
    // it to every bridge POST (audit T0-1).
    let target_url = format!(
        "http://127.0.0.1:{}/studio?studio=1&token={}",
        port,
        crate::studio_server::studio_bridge_token()
    );

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let op: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
        let file_wide: Vec<u16> = target_url.encode_utf16().chain(std::iter::once(0)).collect();

        let res = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                file_wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if (res as isize) <= 32 {
            return Err(format!("ShellExecuteW failed to open URL '{}' (code: {})", target_url, res as isize));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let cmd = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        std::process::Command::new(cmd)
            .arg(&target_url)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {}", e))?;
    }

    Ok(StudioOpened { url: target_url, deploy_error })
}

#[tauri::command]
pub async fn open_advisory_in_editor<R: Runtime>(
    app: AppHandle<R>,
    template_path: Option<String>,
) -> Result<String, String> {
    let base_dir = resolve_caspar_template_dir(Some(&app), template_path.as_deref());
    let advisory_file = base_dir.join("playout").join("advisory.html");
    let resolved_file = if advisory_file.exists() {
        advisory_file
    } else {
        dirs_next::data_dir()
            .map(|d| d.join(crate::app_identity::template_folder()).join("templates").join("playout").join("advisory.html"))
            .unwrap_or_else(|| PathBuf::from("./templates/playout/advisory.html"))
    };

    let absolute_path = std::fs::canonicalize(&resolved_file).unwrap_or(resolved_file);
    let raw_path_str = absolute_path.to_string_lossy().to_string();
    let clean_path = strip_verbatim_prefix(&raw_path_str);

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new(crate::proc_util::windows_system_tool("notepad.exe"))
            .arg(&clean_path)
            .spawn()
            .map_err(|e| format!("Failed to open editor: {}", e))?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let cmd = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        std::process::Command::new(cmd)
            .arg(&clean_path)
            .spawn()
            .map_err(|e| format!("Failed to open editor: {}", e))?;
    }

    Ok(clean_path)
}

#[tauri::command]
pub async fn open_template_directory<R: Runtime>(
    app: AppHandle<R>,
    template_path: Option<String>,
) -> Result<String, String> {
    let base_dir = resolve_caspar_template_dir(Some(&app), template_path.as_deref());
    let target_dir = base_dir.join("playout");
    let dir_to_open = if target_dir.exists() {
        target_dir
    } else if base_dir.exists() {
        base_dir
    } else {
        dirs_next::data_dir()
            .map(|d| d.join(crate::app_identity::template_folder()).join("templates").join("playout"))
            .unwrap_or_else(|| PathBuf::from("./templates/playout"))
    };

    let _ = std::fs::create_dir_all(&dir_to_open);
    let absolute_path = std::fs::canonicalize(&dir_to_open).unwrap_or(dir_to_open);
    let raw_path_str = absolute_path.to_string_lossy().to_string();
    let clean_path = strip_verbatim_prefix(&raw_path_str);

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new(crate::proc_util::windows_system_tool("explorer.exe"))
            .arg(&clean_path)
            .spawn()
            .map_err(|e| format!("Failed to open directory: {}", e))?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let cmd = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        std::process::Command::new(cmd)
            .arg(&clean_path)
            .spawn()
            .map_err(|e| format!("Failed to open directory: {}", e))?;
    }

    Ok(clean_path)
}

#[tauri::command]
pub async fn read_svg_file(path: String) -> Result<String, String> {
    // Audit T2-7: the result is injected into the on-air CG template via
    // `innerHTML`. Restrict to `.svg` files of sane size that actually look
    // like SVG; the template additionally sanitises the markup before use.
    const MAX_SVG_BYTES: u64 = 2 * 1024 * 1024;
    let p = Path::new(&path);
    let meta = std::fs::metadata(p).map_err(|_| format!("File does not exist: {}", path))?;
    if !meta.is_file() {
        return Err(format!("File does not exist: {}", path));
    }
    let is_svg_ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("svg"))
        .unwrap_or(false);
    if !is_svg_ext {
        return Err(format!("Not an .svg file: {}", path));
    }
    if meta.len() > MAX_SVG_BYTES {
        return Err(format!(
            "SVG file '{}' is too large ({} bytes, limit {} bytes)",
            path, meta.len(), MAX_SVG_BYTES
        ));
    }
    let content = tauri::async_runtime::spawn_blocking(move || std::fs::read_to_string(&path))
        .await
        .map_err(|e| format!("SVG read task failed: {}", e))?
        .map_err(|e| format!("Failed to read SVG file: {}", e))?;
    if !looks_like_svg(&content) {
        return Err("File does not contain an <svg> root element".to_string());
    }
    // The page parses this as XML, where a byte order mark is not allowed inside a string.
    Ok(content.trim_start_matches('\u{feff}').to_string())
}

/// Cheap structural check: after an optional XML declaration / comments /
/// DOCTYPE, the first element must be `<svg`.
pub(crate) fn looks_like_svg(content: &str) -> bool {
    let mut rest = content.trim_start_matches('\u{feff}').trim_start();
    loop {
        if rest.starts_with("<?") {
            match rest.find("?>") {
                Some(end) => rest = rest[end + 2..].trim_start(),
                None => return false,
            }
        } else if rest.starts_with("<!--") {
            match rest.find("-->") {
                Some(end) => rest = rest[end + 3..].trim_start(),
                None => return false,
            }
        } else if rest.starts_with("<!DOCTYPE") || rest.starts_with("<!doctype") {
            match rest.find('>') {
                Some(end) => rest = rest[end + 1..].trim_start(),
                None => return false,
            }
        } else {
            break;
        }
    }
    let lower = rest.get(..4).map(|s| s.to_ascii_lowercase());
    lower.as_deref() == Some("<svg")
}

#[tauri::command]
pub async fn find_default_caspar_config<R: Runtime>(app: AppHandle<R>) -> Option<String> {
    default_config_candidates(Some(&app))
        .into_iter()
        .find(|candidate| candidate.exists() && candidate.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn load_caspar_config<R: Runtime>(
    app: AppHandle<R>,
    path: Option<String>,
) -> Result<CasparConfigLoadResult, String> {
    let resolved_path = resolve_requested_path(Some(&app), path)?;

    if !resolved_path.exists() {
        let parent_dir = resolved_path
            .parent()
            .unwrap_or_else(|| Path::new("C:/CasparCG"))
            .to_string_lossy()
            .replace('\\', "/");
        let mut config = CasparConfiguration::default();
        config.paths.media_path = Some(format!("{}/media", parent_dir));
        config.paths.data_path = Some(format!("{}/data", parent_dir));
        let raw_xml = serialize_config(&config)?;
        return Ok(CasparConfigLoadResult {
            path: resolved_path.to_string_lossy().into_owned(),
            raw_xml,
            config,
        });
    }

    let raw_xml = std::fs::read_to_string(&resolved_path)
        .map_err(|error| format!("Failed to read CasparCG config '{}': {}", resolved_path.display(), error))?;
    let config: CasparConfiguration = from_str(&raw_xml)
        .map_err(|error| format!("Failed to parse CasparCG config '{}': {}", resolved_path.display(), error))?;

    Ok(CasparConfigLoadResult {
        path: resolved_path.to_string_lossy().into_owned(),
        raw_xml,
        config,
    })
}

#[tauri::command]
pub async fn save_caspar_config_raw<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    raw_xml: String,
) -> Result<(), String> {
    let target_path = resolve_requested_path(Some(&app), Some(path))?;
    let _: CasparConfiguration = from_str(&raw_xml)
        .map_err(|error| format!("CasparCG config XML is invalid: {}", error))?;
    // Audit T1-1 (partial): never overwrite a live casparcg.config without a
    // timestamped backup, whichever save path the operator used.
    if target_path.is_file() {
        backup_config(&target_path)?;
    }
    write_config_file(&target_path, raw_xml)
}

#[tauri::command]
pub async fn save_caspar_config_structured<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    config: CasparConfiguration,
) -> Result<String, String> {
    let target_path = resolve_requested_path(Some(&app), Some(path))?;
    // Audit T1-1: patch the operator's file in place so elements the typed
    // model does not know survive; a timestamped backup is taken regardless.
    let xml = render_config_for_path(&target_path, &config)?;
    if target_path.is_file() {
        backup_config(&target_path)?;
    }
    write_config_file(&target_path, xml.clone())?;
    Ok(xml)
}

#[tauri::command]
pub async fn apply_caspar_decklink_config<R: Runtime>(
    app: AppHandle<R>,
    payload: DeckLinkApplyPayload,
) -> Result<DeckLinkApplyResult, String> {
    let target_path = resolve_requested_path(Some(&app), Some(payload.path))?;
    let mut config = if target_path.exists() {
        let raw_xml = std::fs::read_to_string(&target_path)
            .map_err(|error| format!("Failed to read CasparCG config '{}': {}", target_path.display(), error))?;
        from_str::<CasparConfiguration>(&raw_xml)
            .map_err(|error| format!("Failed to parse CasparCG config '{}': {}", target_path.display(), error))?
    } else {
        CasparConfiguration::default()
    };

    // Audit T2-15: `channel_index` comes from the WebView. Without a bound a
    // huge value would allocate that many default channels (OOM) and write a
    // config CasparCG cannot start. CasparCG itself supports a handful of
    // channels; 16 is far beyond any real deployment.
    const MAX_CHANNEL_INDEX: usize = 15;
    if payload.channel_index > MAX_CHANNEL_INDEX {
        return Err(format!(
            "Channel index {} is out of range (maximum {})",
            payload.channel_index, MAX_CHANNEL_INDEX
        ));
    }
    while config.channels.channels.len() <= payload.channel_index {
        config.channels.channels.push(CasparChannel::default());
    }

    let channel = &mut config.channels.channels[payload.channel_index];

    if let Some(ref video_mode) = payload.video_mode {
        if !video_mode.trim().is_empty() {
            channel.video_mode = Some(video_mode.trim().to_string());
        }
    }

    let decklink = CasparDecklinkConsumer {
        device: Some(payload.output_device),
        key_device: payload.key_device,
        embedded_audio: payload.embedded_audio,
        buffer_depth: payload.buffer_depth,
        latency: payload.latency,
        keyer: payload.keyer,
        key_only: Some(false),
    };

    channel.consumers.decklinks = vec![decklink];

    // Ensure screen consumer is present if requested
    if payload.enable_screen_consumer.unwrap_or(true)
        && channel.consumers.screens.is_empty() {
            channel.consumers.screens = vec![CasparScreenConsumer::default()];
        }

    // Ensure system audio consumer is present
    if channel.consumers.system_audio.is_empty() {
        channel.consumers.system_audio = vec![CasparSystemAudioConsumer::default()];
    }

    // Ensure OSC default port 6250 is configured
    if config.osc.is_none() {
        config.osc = Some(CasparOsc::default());
    }

    // Optional media path configuration
    if let Some(ref mp) = payload.media_path {
        let trimmed = mp.trim();
        if !trimmed.is_empty() {
            let mut normalized = trimmed.replace('\\', "/");
            if !normalized.ends_with('/') {
                normalized.push('/');
            }
            config.paths.media_path = Some(normalized);
        }
    }

    // Optional template deployment
    let mut templates_deployed = None;
    let mut template_error = None;
    if payload.deploy_templates.unwrap_or(true) {
        let template_base = payload.template_path
            .clone()
            .or_else(|| config.paths.template_path.clone())
            .unwrap_or_else(|| "C:/CasparCG/template/".to_string());

        let media_base = config.paths.media_path.clone();
        match deploy_caspar_templates(app.clone(), Some(template_base), media_base, Some(true)).await {
            Ok(res) => templates_deployed = Some(res),
            Err(why) => {
                log::error!("the templates were not deployed with the DeckLink configuration: {why}");
                template_error = Some(why);
            }
        }
    }

    let backup_path = backup_config(&target_path)?;
    let xml = render_config_for_path(&target_path, &config)?;
    write_config_file_atomic(&target_path, xml.clone())?;

    Ok(DeckLinkApplyResult {
        backup_path: backup_path.to_string_lossy().into_owned(),
        raw_xml: xml,
        channel_index: payload.channel_index,
        output_device: payload.output_device,
        templates_deployed,
        template_error,
    })
}

#[tauri::command]
pub async fn caspar_test_connection() -> Result<String, String> {
    use tokio::net::TcpStream;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::time::timeout;
    use std::time::Duration;

    let mut stream = timeout(
        Duration::from_millis(1500),
        TcpStream::connect("127.0.0.1:5250"),
    )
    .await
    .map_err(|_| "Connection to CasparCG timed out".to_string())?
    .map_err(|error| format!("Failed to connect to CasparCG: {}", error))?;

    timeout(
        Duration::from_millis(1500),
        stream.write_all(b"INFO\r\n"),
    )
    .await
    .map_err(|_| "Timed out sending test command".to_string())?
    .map_err(|error| format!("Failed to send test command: {}", error))?;

    let mut response = Vec::new();
    let mut chunk = [0_u8; 4096];

    loop {
        match timeout(Duration::from_millis(500), stream.read(&mut chunk)).await {
            Ok(Ok(0)) => break,
            Ok(Ok(read)) => {
                response.extend_from_slice(&chunk[..read]);
                if read < chunk.len() {
                    break;
                }
            }
            Ok(Err(error)) => return Err(format!("Read error: {}", error)),
            Err(_) => break,
        }
    }

    Ok(String::from_utf8_lossy(&response).trim().to_string())
}

fn backup_config(path: &Path) -> Result<PathBuf, String> {
    if !path.exists() {
        return Ok(path.to_path_buf());
    }

    let timestamp = SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("casparcg");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("config");
    let parent = path.parent().unwrap_or_else(|| Path::new("."));

    let backup_name = format!("{}.{}.{}.bak", stem, timestamp, ext);
    let backup_path = parent.join(backup_name);

    std::fs::copy(path, &backup_path)
        .map_err(|error| format!("Failed to backup config to '{}': {}", backup_path.display(), error))?;

    Ok(backup_path)
}

fn write_config_file_atomic(path: &Path, contents: String) -> Result<(), String> {
    crate::atomic_fs::write_atomic(path, contents.as_bytes())
        .map_err(|error| format!("Failed to write config '{}': {}", path.display(), error))
}

fn write_config_file(path: &Path, contents: String) -> Result<(), String> {
    write_config_file_atomic(path, contents)
}

/// Produce the XML to write for `config` at `target_path` (audit T1-1). When
/// the file already exists its XML is patched in place so every element the
/// typed model does not know (`<html>`, `<ffmpeg>`, `<thumbnails>`, unknown
/// consumers, comments, ...) is preserved. A file that cannot be read or
/// parsed falls back to a full serialisation, with a log entry, because the
/// caller has already decided to write and a backup is always taken first.
fn render_config_for_path(target_path: &Path, config: &CasparConfiguration) -> Result<String, String> {
    let model_xml = serialize_config(config)?;
    if !target_path.is_file() {
        return Ok(model_xml);
    }
    let original = match std::fs::read_to_string(target_path) {
        Ok(raw) => raw,
        Err(error) => {
            log::warn!(
                "[CasparConfig] Cannot read '{}' for in-place patching ({}); writing full model",
                target_path.display(),
                error
            );
            return Ok(model_xml);
        }
    };
    match crate::caspar_config_patch::patch_config_xml(&original, &model_xml) {
        Ok(patched) => Ok(patched),
        Err(error) => {
            log::warn!(
                "[CasparConfig] In-place patch of '{}' failed ({}); writing full model",
                target_path.display(),
                error
            );
            Ok(model_xml)
        }
    }
}

fn serialize_config(config: &CasparConfiguration) -> Result<String, String> {
    let body = to_string(config).map_err(|error| format!("Failed to serialize CasparCG config: {}", error))?;
    Ok(format!("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n{}\n", body))
}

/// The engine's `casparcg.config`, derived from the executable path like the
/// configurator does (MEDIA-FALLBACK-HANDOFF AE-1).
pub(crate) fn engine_config_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    resolve_requested_path(Some(app), None)
}

fn resolve_requested_path<R: Runtime>(app: Option<&AppHandle<R>>, path: Option<String>) -> Result<PathBuf, String> {
    let trimmed = path.unwrap_or_default().trim().to_string();
    if !trimmed.is_empty() {
        return Ok(PathBuf::from(trimmed));
    }

    if let Some(found) = find_default_caspar_config_blocking(app) {
        return Ok(found);
    }

    if let Some(app) = app {
        if let Some(runtime_state) = app.try_state::<crate::runtime_settings::RuntimeSettingsState>() {
            let snapshot = runtime_state.snapshot();
            if !snapshot.casparcg_executable_path.is_empty() {
                let exe_p = PathBuf::from(&snapshot.casparcg_executable_path);
                let parent = if exe_p.is_file() || snapshot.casparcg_executable_path.to_lowercase().ends_with(".exe") {
                    exe_p.parent().map(|p| p.to_path_buf())
                } else {
                    Some(exe_p)
                };
                if let Some(p) = parent {
                    let cfg_name = if !snapshot.casparcg_config_filename.is_empty() {
                        snapshot.casparcg_config_filename.as_str()
                    } else {
                        "casparcg.config"
                    };
                    return Ok(p.join(cfg_name));
                }
            }
        }
    }

    Ok(PathBuf::from("C:/CasparCG/casparcg.config"))
}

fn find_default_caspar_config_blocking<R: Runtime>(app: Option<&AppHandle<R>>) -> Option<PathBuf> {
    default_config_candidates(app)
        .into_iter()
        .find(|candidate| candidate.exists() && candidate.is_file())
}

fn default_config_candidates<R: Runtime>(app: Option<&AppHandle<R>>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    if let Some(app) = app {
        if let Some(runtime_state) = app.try_state::<crate::runtime_settings::RuntimeSettingsState>() {
            let snapshot = runtime_state.snapshot();
            if !snapshot.casparcg_executable_path.is_empty() {
                let exe_p = PathBuf::from(&snapshot.casparcg_executable_path);
                let parent = if exe_p.is_file() || snapshot.casparcg_executable_path.to_lowercase().ends_with(".exe") {
                    exe_p.parent().map(|p| p.to_path_buf())
                } else {
                    Some(exe_p)
                };
                if let Some(p) = parent {
                    let cfg_name = if !snapshot.casparcg_config_filename.is_empty() {
                        snapshot.casparcg_config_filename.as_str()
                    } else {
                        "casparcg.config"
                    };
                    candidates.push(p.join(cfg_name));
                    if cfg_name != "casparcg.config" {
                        candidates.push(p.join("casparcg.config"));
                    }
                }
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("casparcg.config"));
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("casparcg.config"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("casparcg.config"));
        }
    }

    candidates.push(PathBuf::from("C:/CasparCG/casparcg.config"));
    candidates.push(PathBuf::from("C:/CasparLauncher/casparcg.config"));
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_decklink_apply_payload_deserializes_from_camel_case() {
        let json_str = r#"{
            "path": "C:/CasparCG/casparcg.config",
            "channelIndex": 0,
            "outputDevice": 2,
            "keyDevice": 3,
            "embeddedAudio": true,
            "bufferDepth": 4,
            "latency": "low",
            "keyer": "internal",
            "videoMode": "1080p2500",
            "enableScreenConsumer": false,
            "deployTemplates": true,
            "templatePath": "C:/CasparCG/template",
            "mediaPath": "D:/CasparMedia"
        }"#;

        let payload: DeckLinkApplyPayload = serde_json::from_str(json_str).expect("Must deserialize camelCase");
        assert_eq!(payload.path, "C:/CasparCG/casparcg.config");
        assert_eq!(payload.channel_index, 0);
        assert_eq!(payload.output_device, 2);
        assert_eq!(payload.key_device, Some(3));
        assert_eq!(payload.embedded_audio, Some(true));
        assert_eq!(payload.buffer_depth, Some(4));
        assert_eq!(payload.latency.as_deref(), Some("low"));
        assert_eq!(payload.keyer.as_deref(), Some("internal"));
        assert_eq!(payload.video_mode.as_deref(), Some("1080p2500"));
        assert_eq!(payload.enable_screen_consumer, Some(false));
        assert_eq!(payload.deploy_templates, Some(true));
        assert_eq!(payload.template_path.as_deref(), Some("C:/CasparCG/template"));
        assert_eq!(payload.media_path.as_deref(), Some("D:/CasparMedia"));
    }

    #[test]
    fn test_decklink_apply_payload_deserializes_from_snake_case() {
        let json_str = r#"{
            "path": "C:/CasparCG/casparcg.config",
            "channel_index": 1,
            "output_device": 1,
            "key_device": null,
            "embedded_audio": false,
            "buffer_depth": 3,
            "latency": "normal",
            "keyer": "external",
            "video_mode": "1080i5000",
            "enable_screen_consumer": true,
            "deploy_templates": false,
            "template_path": null,
            "media_path": "E:/Media/"
        }"#;

        let payload: DeckLinkApplyPayload = serde_json::from_str(json_str).expect("Must deserialize snake_case");
        assert_eq!(payload.channel_index, 1);
        assert_eq!(payload.output_device, 1);
        assert_eq!(payload.key_device, None);
        assert_eq!(payload.embedded_audio, Some(false));
        assert_eq!(payload.buffer_depth, Some(3));
        assert_eq!(payload.enable_screen_consumer, Some(true));
        assert_eq!(payload.deploy_templates, Some(false));
        assert_eq!(payload.media_path.as_deref(), Some("E:/Media/"));
    }

    #[test]
    fn test_decklink_apply_payload_defaults() {
        let json_str = r#"{}"#;
        let payload: DeckLinkApplyPayload = serde_json::from_str(json_str).expect("Must deserialize empty object with defaults");
        assert_eq!(payload.path, "");
        assert_eq!(payload.channel_index, 0);
        assert_eq!(payload.output_device, 1);
        assert_eq!(payload.key_device, None);
        assert_eq!(payload.embedded_audio, None);
        assert_eq!(payload.buffer_depth, None);
        assert_eq!(payload.latency, None);
        assert_eq!(payload.keyer, None);
        assert_eq!(payload.video_mode, None);
        assert_eq!(payload.enable_screen_consumer, None);
        assert_eq!(payload.deploy_templates, None);
        assert_eq!(payload.template_path, None);
        assert_eq!(payload.media_path, None);
    }

    #[test]
    fn test_caspar_config_deserializes_with_aliases() {
        let json_str = r#"{
            "paths": {
                "media_path": "D:/MyPlayoutMedia",
                "dataPath": "D:/MyPlayoutData"
            },
            "channels": {
                "channel": [
                    {
                        "videoMode": "1080i5000",
                        "consumers": {
                            "decklink": [
                                {
                                    "device": 2,
                                    "keyDevice": 3,
                                    "embeddedAudio": true,
                                    "bufferDepth": 4
                                }
                            ]
                        }
                    }
                ]
            }
        }"#;

        let config: CasparConfiguration = serde_json::from_str(json_str).expect("Must deserialize with aliases");
        assert_eq!(config.paths.media_path.as_deref(), Some("D:/MyPlayoutMedia"));
        assert_eq!(config.paths.data_path.as_deref(), Some("D:/MyPlayoutData"));
        assert_eq!(config.channels.channels.len(), 1);
        assert_eq!(config.channels.channels[0].video_mode.as_deref(), Some("1080i5000"));
        assert_eq!(config.channels.channels[0].consumers.decklinks.len(), 1);
        assert_eq!(config.channels.channels[0].consumers.decklinks[0].device, Some(2));
        assert_eq!(config.channels.channels[0].consumers.decklinks[0].key_device, Some(3));
        assert_eq!(config.channels.channels[0].consumers.decklinks[0].embedded_audio, Some(true));
        assert_eq!(config.channels.channels[0].consumers.decklinks[0].buffer_depth, Some(4));
    }

    #[test]
    fn test_strip_verbatim_prefix() {
        assert_eq!(super::strip_verbatim_prefix(r"\\?\D:\PlayOut\templates"), r"D:\PlayOut\templates");
        assert_eq!(super::strip_verbatim_prefix(r"\\?\UNC\server\share\file.html"), r"\\server\share\file.html");
        assert_eq!(super::strip_verbatim_prefix(r"D:\normal\path"), r"D:\normal\path");
    }

    /// A folder of its own for one test, removed at the end.
    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("playout_templates_{}_{}", tag, std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("temp dir");
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn deploy_to(dir: &Path, preset: &serde_json::Value, overwrite: bool) -> Result<TemplateDeployResult, String> {
        let page = |page: &AdvisoryPage| page.find_in(&[], Some(preset));
        write_template_files(dir, &page(&ADVISORY_ON_AIR), &page(&ADVISORY_LOGO), &page(&ADVISORY_STUDIO), Some(preset), overwrite)
    }

    #[test]
    fn a_deploy_writes_every_page_with_the_preset() {
        let dir = TempDir::new("both");
        let target = dir.0.join("playout");
        let preset = serde_json::json!({ "id": "default", "wordmark": "ΔΟΚΙΜΗ" });
        let TemplateDeployResult { deployed, skipped, failed, .. } = deploy_to(&target, &preset, false).unwrap();
        assert!(skipped.is_empty() && failed.is_empty(), "{skipped:?} {failed:?}");
        assert_eq!(deployed.len(), 8 + TEMPLATE_FONTS.len());
        assert_eq!(std::fs::read_to_string(target.join("overlay.html")).unwrap(), TEMPLATE_OVERLAY);

        for page in [&ADVISORY_ON_AIR, &ADVISORY_LOGO, &ADVISORY_STUDIO] {
            assert!(deployed.contains(&format!("playout/{}", page.file)));
            let content = std::fs::read_to_string(target.join(page.file)).unwrap();
            assert!(content.contains(page.marker), "{} is another page", page.file);
            assert!(content.contains(r#"let BAKED_DEFAULT_PRESET = {"id":"default","wordmark":"ΔΟΚΙΜΗ"};"#), "{}", page.file);
        }
        for name in deployed {
            assert!(dir.0.join(&name).is_file(), "{name}");
        }

        // Without overwrite, what is there stays.
        std::fs::write(target.join("advisory.html"), "mine").unwrap();
        let TemplateDeployResult { skipped, failed, .. } = deploy_to(&target, &preset, false).unwrap();
        assert!(failed.is_empty(), "{failed:?}");
        assert!(skipped.contains(&"playout/advisory.html".to_string()));
        assert_eq!(std::fs::read_to_string(target.join("advisory.html")).unwrap(), "mine");
        deploy_to(&target, &preset, true).unwrap();
        assert_ne!(std::fs::read_to_string(target.join("advisory.html")).unwrap(), "mine");
    }

    #[test]
    fn a_page_from_the_disk_must_be_the_right_one() {
        let dir = TempDir::new("candidates");
        let write = |name: &str, content: String| {
            std::fs::write(dir.0.join(name), content).unwrap();
            dir.0.join(name)
        };
        // An advisory.html of 3.x, which was the Studio, and one that is the Studio of today.
        // Neither page of the engine is taken for the other.
        assert_eq!(ADVISORY_LOGO.find_in(&[write("a.html", TEMPLATE_ADVISORY.into())], None), TEMPLATE_LOGO);
        assert_eq!(ADVISORY_ON_AIR.find_in(&[write("l.html", TEMPLATE_LOGO.into())], None), TEMPLATE_ADVISORY);
        let old = write("old.html", "<html>window.update".into());
        let studio = write("studio.html", TEMPLATE_ADVISORY_STUDIO.into());
        let missing = dir.0.join("missing.html");
        let wrong = [missing.clone(), old.clone(), studio.clone()];
        assert_eq!(ADVISORY_ON_AIR.find_in(&wrong, None), TEMPLATE_ADVISORY);
        assert_eq!(ADVISORY_STUDIO.find_in(&[write("onair.html", TEMPLATE_ADVISORY.into())], None), TEMPLATE_ADVISORY_STUDIO);

        let edited = format!("{TEMPLATE_ADVISORY}<!-- edited -->");
        let right = write("right.html", edited.clone());
        assert_eq!(ADVISORY_ON_AIR.find_in(&[missing, old, studio, right], None), edited);
    }

    #[test]
    fn the_template_folder_of_the_engine_is_read_from_info_paths() {
        let reply = |inner: &str| format!("201 INFO PATHS OK\r\n<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<paths>{inner}</paths>\r\n");
        let of = |inner: &str| template_dir_of(&reply(inner));
        let all = "<media-path>D:/m/</media-path><log-path>D:/l/</log-path><data-path>D:/d/</data-path>";
        assert_eq!(of(&format!("{all}<template-path>D:/Caspar &amp; Co/template/</template-path><initial-path>C:/x/</initial-path>")), Some("D:/Caspar & Co/template/".into()));
        assert_eq!(of("<template-path>template/</template-path><initial-path>C:/CasparCG/</initial-path>"), Some("C:/CasparCG/template/".into()));
        assert_eq!(of("<template-path>\n  C:/t\n</template-path>"), Some("C:/t".into()));
        for bad in ["", "<template-path/>", "<template-path>template/</template-path>", "<template-path>t</template-path><initial-path>here</initial-path>"] {
            assert_eq!(of(bad), None, "{bad}");
        }
        for bad in ["", "201 INFO PATHS OK\r\n", "400 ERROR\r\nINFO PATHS", "201 INFO PATHS OK\r\n<paths><template-path>C:/t"] {
            assert_eq!(template_dir_of(bad), None, "{bad}");
        }
    }

    #[tokio::test]
    async fn the_pages_are_where_the_engine_says_and_else_where_the_settings_say() {
        let of_the_settings = || PathBuf::from("C:/settings/template");
        assert_eq!(pages_dir(async { Ok("D:/engine/template".into()) }, of_the_settings).await, Path::new("D:/engine/template/playout"));
        assert_eq!(pages_dir(async { Err("no connection".into()) }, of_the_settings).await, Path::new("C:/settings/template/playout"));
        let started = std::time::Instant::now();
        assert_eq!(pages_dir(std::future::pending(), of_the_settings).await, Path::new("C:/settings/template/playout"));
        assert!(started.elapsed() < TEMPLATE_DIR_LIMIT * 2);
    }

    #[tokio::test]
    async fn a_deploy_puts_the_station_logo_next_to_the_pages() {
        let dir = TempDir::new("logo");
        let playout = dir.0.join("playout");
        let put = |pages: PathBuf, image: String| async move {
            // The pages are there first: this is the folder that CasparCG reads.
            assert!(pages.join("logo.html").exists());
            write_and_verify(&pages.join(&image), b"picture")
        };
        let result = install_graphics(&playout, None, Some("assets/a.png".into()), true, put).await.unwrap();
        assert_eq!(std::fs::read(playout.join("assets/a.png")).unwrap(), b"picture");
        assert!(result.deployed.contains(&"playout/assets/a.png".to_string()) && result.failed.is_empty());

        let result = install_graphics(&playout, None, Some("assets/b.png".into()), true, |_, _| async { Err("no".to_string()) }).await.unwrap();
        assert_eq!(result.failed, ["playout/assets/b.png (no)"]);
        let result = install_graphics(&playout, None, None, true, |_, _| async { panic!("there is no picture") }).await.unwrap();
        assert!(result.failed.is_empty());

        // The command deploys through it, with the picture that was chosen.
        let source = include_str!("caspar_config.rs").split("mod tests {").next().unwrap();
        assert_eq!(source.matches("install_graphics(&target_dir, preset.as_ref(), logo_image, overwrite_files, place)").count(), 1);
    }

    #[test]
    fn the_logo_gets_its_own_layer_only_with_both_new_pages() {
        let dir = TempDir::new("split");
        let playout = dir.0.join("playout");
        let look = || check_split_templates(&dir.0);
        assert!(!look().split && look().reason.contains("advisory.html"), "{:?}", look());

        deploy_to(&playout, &serde_json::json!({ "id": "default" }), true).unwrap();
        assert!(look().split, "{:?}", look());

        std::fs::remove_file(playout.join("logo.html")).unwrap();
        assert!(!look().split && look().reason.contains("logo.html"), "{:?}", look());
        std::fs::write(playout.join("logo.html"), TEMPLATE_ADVISORY).unwrap();
        assert!(!look().split, "another page under that name");
        std::fs::write(playout.join("logo.html"), TEMPLATE_LOGO).unwrap();
        assert!(look().split);

        // The advisory.html of the version before, which draws the logo whatever it is told, and an empty one.
        let old = TEMPLATE_ADVISORY.replace(r#" data-logo-layer="30""#, "");
        for content in [old.as_str(), "", TEMPLATE_ADVISORY_STUDIO] {
            std::fs::write(playout.join("advisory.html"), content).unwrap();
            assert!(!look().split);
        }
    }

    #[test]
    fn a_file_that_cannot_be_written_is_named() {
        let dir = TempDir::new("blocked");
        let preset = serde_json::json!({ "id": "default" });
        // A folder with the name of the file: nothing can be renamed over it.
        let blocked = |name: &str| {
            let target = dir.0.join(name);
            std::fs::create_dir_all(target.join(name).join("inside")).unwrap();
            target
        };
        for name in ["advisory.html", "logo.html", "crawl.html", "overlay.html"] {
            let target = blocked(name);
            let why = deploy_to(&target, &preset, true).unwrap_err();
            assert!(why.contains(&target.join(name).display().to_string()), "{why}");
        }

        // What CasparCG does not read is not worth a failed deploy, but it is said.
        for name in ["advisory_studio.html", "advisory_default_preset.json"] {
            let TemplateDeployResult { deployed, skipped, failed, .. } = deploy_to(&blocked(name), &preset, true).unwrap();
            assert!(deployed.contains(&"playout/advisory.html".to_string()));
            assert!(skipped.is_empty(), "{skipped:?}");
            assert_eq!(failed.len(), 1);
            assert!(failed[0].starts_with(&format!("playout/{name} (Failed to write")), "{failed:?}");
        }
    }
}