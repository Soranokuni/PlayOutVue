//! CasparCG layer registry — single source of truth for layer numbers.
//!
//! Channel 1 (PROGRAM_CHANNEL) only. Non-conflicting, documented layer map.
//! See `.kilo/plans/1782466670944-mcr-casparcg-layer-state-revamp.md` §1.1.
//!
//! The numbers live in `src/lib/casparLayers.json`, which the window imports.
//! A test below fails when this enum and that file differ.
//!
//! | Layer | Purpose              | Producer type   | Lifecycle                  |
//! |------:|----------------------|-----------------|----------------------------|
//! | 10    | Program video        | FFmpeg/decoder  | Per item (PLAY/CLEAR)      |
//! | 20    | Live input (DeckLink)| DeckLink        | Per live item              |
//! | 30    | Station logo and show tag | CG template `playout/logo`, or an image | Always-on; survives advance and STOP |
//! | 31    | Age rating badge     | Image           | Per item                   |
//! | 32    | Rating badge and texts (and the logo, with templates before 4.0) | CG template | Per item timeline (timed)  |
//! | 33    | On-demand crawl      | CG template     | User-toggled, live UPDATE  |
//! | 34    | TP (product placement) badge | Image   | Per item                   |
//! | 35    | Station ID (reserved for future animated ID sting; currently same image as 30) | reserved | — |
//! | 36    | Graphics bar: lower third, next up | CG template `playout/overlay` | Taken and lowered by the operator; a take on 37 lowers it; STOP lowers it |
//! | 37    | Graphics bar: breaking news, in the same place of the picture | the same | the same; a take on 36 lowers it |
//! | 38    | Graphics bar: corner (show, clock, tag) | the same | the same |

#![allow(dead_code)]

/// The only layers a graphics template (`CG …`) may use. Layer 10 carries the
/// programme and 20 the live input: a `CG ADD` there replaces the picture on air.
pub const CG_LAYERS: std::ops::RangeInclusive<u16> = 30..=38;

/// Refuses a `CG` command aimed outside [`CG_LAYERS`], also when it is wrapped
/// in `REQ <id> …` or attached with `ONAIR <ch>-<layer> <tag> …`. A target that
/// cannot be read is refused too. Every other command passes.
///
/// The engine splits on the space only and keeps quoted text together, so an
/// id with anything but tag characters could hide the real verb: refused.
pub fn check_cg_layer(cmd: &str) -> Result<(), String> {
    let mut tokens = cmd.split(' ').filter(|token| !token.is_empty());
    let mut verb = tokens.next().unwrap_or("");
    if verb.eq_ignore_ascii_case("REQ") {
        check_id(tokens.next())?;
        verb = tokens.next().unwrap_or("");
    }
    if verb.eq_ignore_ascii_case("ONAIR") {
        // The same quoting trick works on the target.
        let target = tokens.next().unwrap_or("");
        if !is_plain_target(target) {
            return Err(format!("Invalid CasparCG target '{target}'"));
        }
        check_id(tokens.next())?;
        verb = tokens.next().unwrap_or("");
    }
    if !verb.eq_ignore_ascii_case("CG") {
        return Ok(());
    }
    let target = tokens.next().unwrap_or("");
    let layer = target
        .split_once('-')
        .filter(|(channel, _)| channel.parse::<u16>().is_ok())
        .and_then(|(_, layer)| layer.parse::<u16>().ok());
    match layer {
        Some(layer) if CG_LAYERS.contains(&layer) => Ok(()),
        _ => Err(format!(
            "Graphics can only use layers {} to {}; '{}' was refused",
            CG_LAYERS.start(),
            CG_LAYERS.end(),
            target
        )),
    }
}

/// `<channel>-<layer>`, digits only.
fn is_plain_target(target: &str) -> bool {
    target
        .split_once('-')
        .is_some_and(|(channel, layer)| channel.parse::<u16>().is_ok() && layer.parse::<u16>().is_ok())
}

fn check_id(id: Option<&str>) -> Result<(), String> {
    match id {
        Some(id) if !crate::amcp::is_valid_tag(id) => Err(format!("Invalid CasparCG request id or tag '{id}'")),
        _ => Ok(()),
    }
}

/// Default CasparCG program channel used across the MCR.
pub const PROGRAM_CHANNEL: u8 = 1;

/// The AMCP `channel-layer` token producer kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CasparLayer {
    /// Layer 10 — Program video (FFmpeg/decoder).
    Video,
    /// Layer 20 — Live input (DeckLink).
    Live,
    /// Layer 30 — Station logo (branding watermark); always-on.
    StationLogo,
    /// Layer 31 — Age rating badge.
    Rating,
    /// Layer 32 — Explanation banner (CG template, timed).
    Explanation,
    /// Layer 33 — On-demand crawl (CG template, live UPDATE).
    Crawl,
    /// Layer 34 — TP (product placement) badge.
    Tp,
    /// Layer 35 — Station ID (reserved for future animated ID sting).
    StationId,
    /// Layer 36 — Graphics bar: titles low in the picture.
    Titles,
    /// Layer 37 — Graphics bar: breaking news.
    Breaking,
    /// Layer 38 — Graphics bar: what stands in the corner.
    Corner,
}

impl CasparLayer {
    /// Numeric layer on the program channel.
    pub const fn layer(self) -> u16 {
        match self {
            CasparLayer::Video => 10,
            CasparLayer::Live => 20,
            CasparLayer::StationLogo => 30,
            CasparLayer::Rating => 31,
            CasparLayer::Explanation => 32,
            CasparLayer::Crawl => 33,
            CasparLayer::Tp => 34,
            CasparLayer::StationId => 35,
            CasparLayer::Titles => 36,
            CasparLayer::Breaking => 37,
            CasparLayer::Corner => 38,
        }
    }

    /// The AMCP `channel-layer` token, e.g. `"1-10"`.
    pub fn channel_layer(self, channel: u8) -> String {
        format!("{}-{}", channel, self.layer())
    }

    /// Resolve a layer by its numeric value (on the program channel).
    pub fn from_layer(layer: u16) -> Option<CasparLayer> {
        Some(match layer {
            10 => CasparLayer::Video,
            20 => CasparLayer::Live,
            30 => CasparLayer::StationLogo,
            31 => CasparLayer::Rating,
            32 => CasparLayer::Explanation,
            33 => CasparLayer::Crawl,
            34 => CasparLayer::Tp,
            35 => CasparLayer::StationId,
            36 => CasparLayer::Titles,
            37 => CasparLayer::Breaking,
            38 => CasparLayer::Corner,
            _ => return None,
        })
    }

    /// The layer of a kind of the graphics bank. `None` for what the bar does not take: the logo,
    /// the station ID and the crawl. The window reads the same list from `src/lib/graphicLayers.json`.
    pub fn of_graphic(kind: &str) -> Option<CasparLayer> {
        Some(match kind {
            "lower_third" | "next_up" => CasparLayer::Titles,
            "breaking" => CasparLayer::Breaking,
            "overlay" | "clock" | "countdown" | "tag" | "scene" => CasparLayer::Corner,
            _ => return None,
        })
    }

    /// Whether this layer is an image producer (`PLAY <ch>-<layer> "<path>"`).
    pub const fn is_image(self) -> bool {
        matches!(
            self,
            CasparLayer::StationLogo
                | CasparLayer::Rating
                | CasparLayer::Tp
                | CasparLayer::Video
                | CasparLayer::Live
        )
    }

    /// Whether this layer is a CG template producer (`CG <ch>-<layer> ADD/PLAY/UPDATE/STOP`).
    pub const fn is_cg_template(self) -> bool {
        matches!(
            self,
            CasparLayer::Explanation | CasparLayer::Crawl | CasparLayer::Titles | CasparLayer::Breaking | CasparLayer::Corner
        )
    }

    /// `MIXER FILL`/`OPACITY` is allowed on image layers but NEVER on CG template
    /// layers (templates self-position; MIXER squashes them).
    pub const fn supports_mixer(self) -> bool {
        self.is_image() && !matches!(self, CasparLayer::Video | CasparLayer::Live)
    }
}

/// All registered layers in ascending order — used by validation/clear sweeps.
pub const ALL_LAYERS: [CasparLayer; 11] = [
    CasparLayer::Video,
    CasparLayer::Live,
    CasparLayer::StationLogo,
    CasparLayer::Rating,
    CasparLayer::Explanation,
    CasparLayer::Crawl,
    CasparLayer::Tp,
    CasparLayer::StationId,
    CasparLayer::Titles,
    CasparLayer::Breaking,
    CasparLayer::Corner,
];

/// Per-item compliance layers cleared between items.
pub const COMPLIANCE_LAYERS: [CasparLayer; 3] = [
    CasparLayer::Rating,
    CasparLayer::Explanation,
    CasparLayer::Tp,
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layer_numbers_match_registry_table() {
        assert_eq!(CasparLayer::Video.layer(), 10);
        assert_eq!(CasparLayer::Live.layer(), 20);
        assert_eq!(CasparLayer::StationLogo.layer(), 30);
        assert_eq!(CasparLayer::Rating.layer(), 31);
        assert_eq!(CasparLayer::Explanation.layer(), 32);
        assert_eq!(CasparLayer::Crawl.layer(), 33);
        assert_eq!(CasparLayer::Tp.layer(), 34);
        assert_eq!(CasparLayer::StationId.layer(), 35);
        assert_eq!(CasparLayer::Titles.layer(), 36);
        assert_eq!(CasparLayer::Breaking.layer(), 37);
        assert_eq!(CasparLayer::Corner.layer(), 38);
    }

    #[test]
    fn the_window_uses_the_same_layer_numbers() {
        let shared: std::collections::BTreeMap<String, u16> =
            serde_json::from_str(include_str!("../../src/lib/casparLayers.json")).unwrap();
        let mine: std::collections::BTreeMap<String, u16> = ALL_LAYERS
            .iter()
            .map(|layer| {
                let name = match layer {
                    CasparLayer::Video => "video",
                    CasparLayer::Live => "live",
                    CasparLayer::StationLogo => "stationLogo",
                    CasparLayer::Rating => "rating",
                    CasparLayer::Explanation => "explanation",
                    CasparLayer::Crawl => "crawl",
                    CasparLayer::Tp => "tp",
                    CasparLayer::StationId => "stationId",
                    CasparLayer::Titles => "titles",
                    CasparLayer::Breaking => "breaking",
                    CasparLayer::Corner => "corner",
                };
                (name.to_string(), layer.layer())
            })
            .collect();
        assert_eq!(shared, mine);
    }

    #[test]
    fn the_window_puts_every_kind_of_graphic_on_the_same_layer() {
        let shared: std::collections::BTreeMap<String, u16> =
            serde_json::from_str(include_str!("../../src/lib/graphicLayers.json")).unwrap();
        for kind in crate::graphics::KINDS {
            assert_eq!(CasparLayer::of_graphic(kind).map(CasparLayer::layer), shared.get(kind).copied(), "{kind}");
        }
        assert_eq!(shared.len(), 8);
    }

    #[test]
    fn graphics_stay_on_the_graphics_layers() {
        for ok in [
            "CG 1-30 ADD 1 \"playout/advisory\" 1 \"{}\"",
            "cg 1-38 STOP 1",
            "REQ abc CG 1-32 UPDATE 1 \"{}\"",
            "ONAIR 1-10 row-1 CG 1-32 UPDATE 1 \"{}\"",
            // Everything that is not CG is none of this check's business.
            "PLAY 1-10 \"clip\"",
            "ONAIR 1-10 row-1 CLEAR 1-31",
            "LOADBG 1-10 \"CG 1-10\" AUTO",
            "CLEAR 1-10",
        ] {
            assert!(check_cg_layer(ok).is_ok(), "{ok}");
        }
        for bad in [
            "CG 1-10 ADD 1 \"playout/advisory\" 1 \"{}\"",
            "cg 1-20 PLAY 1",
            "CG 1-29 STOP 1",
            "CG 1-39 STOP 1",
            "CG 1 ADD 1 \"playout/advisory\" 1",
            "CG",
            "CG \"1-10\" ADD 1 \"x\" 1",
            "CG x-32 STOP 1",
            "REQ abc CG 1-10 CLEAR",
            "ONAIR 1-10 row-1 CG 1-10 ADD 1 \"x\" 1",
            "REQ abc ONAIR 1-10 row-1 CG 1-10 CLEAR",
        ] {
            assert!(check_cg_layer(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn channel_layer_token_format() {
        assert_eq!(CasparLayer::Video.channel_layer(PROGRAM_CHANNEL), "1-10");
        assert_eq!(CasparLayer::Crawl.channel_layer(PROGRAM_CHANNEL), "1-33");
    }

    #[test]
    fn from_layer_round_trips() {
        for layer in ALL_LAYERS {
            assert_eq!(CasparLayer::from_layer(layer.layer()), Some(layer));
        }
        assert_eq!(CasparLayer::from_layer(99), None);
    }

    #[test]
    fn cg_template_layers_never_support_mixer() {
        for layer in ALL_LAYERS {
            if layer.is_cg_template() {
                assert!(
                    !layer.supports_mixer(),
                    "CG template layer {:?} ({} ) must not receive MIXER FILL",
                    layer,
                    layer.layer()
                );
            }
        }
    }
}