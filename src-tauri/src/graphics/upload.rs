//! Logo files from outside: what they are is read from their bytes, never from their name.
//!
//! A file that is refused leaves nothing behind. One that is accepted is stored exactly as it
//! came. An imported picture changes nothing on air until `choose` makes it the station logo.

use super::assets::{sha256, Asset, AssetMeta};
use super::bank::{Bank, BankError};
use super::svg_draws::{Attributes, Drawing, TooMuch};
use base64::Engine;
use image::codecs::{png::PngDecoder, webp::WebPDecoder};
use image::{DynamicImage, ImageDecoder, ImageError, Limits};
use quick_xml::events::{BytesStart, Event};
use quick_xml::name::{Namespace, NamespaceResolver, ResolveResult};
use quick_xml::{NsReader, XmlVersion};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::io::{Cursor, Read};
use std::path::Path;

pub(super) const MAX_RASTER_BYTES: usize = 10 * 1024 * 1024;
pub(super) const MAX_SVG_BYTES: usize = 512 * 1024;
const MIN_SIDE: u32 = 16;
const MAX_SIDE: u32 = 4096;
/// The largest picture we take, at 16 bits a channel, and what a decoder needs besides.
const MAX_DECODER_BYTES: u64 = MAX_SIDE as u64 * MAX_SIDE as u64 * 8 + 16 * 1024 * 1024;
const MAX_SVG_DEPTH: usize = 64;
const MAX_SVG_ELEMENTS: usize = 5000;
const MAX_SOURCE_CHARS: usize = 200;

pub const SVG_MIME: &str = "image/svg+xml";
pub(super) const PNG_MIME: &str = "image/png";
const WEBP_MIME: &str = "image/webp";

/// `code` is stable: the screen translates it. `detail` is plain English, for the log and as a
/// fallback.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Refusal {
    pub code: &'static str,
    pub detail: String,
}

pub(super) type Result<T> = std::result::Result<T, Refusal>;

pub(super) fn refusal(code: &'static str, detail: impl Into<String>) -> Refusal {
    Refusal { code, detail: detail.into() }
}

pub(super) fn refuse<T>(code: &'static str, detail: impl Into<String>) -> Result<T> {
    Err(refusal(code, detail))
}

impl From<BankError> for Refusal {
    fn from(error: BankError) -> Self {
        match error {
            BankError::Coded(code, detail) => refusal(code, detail),
            other => refusal("bank_unavailable", other.to_string()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    #[serde(flatten)]
    pub asset: Asset,
    /// `no_alpha`: the picture has no transparent pixel, so it shows as a full rectangle.
    /// `no_view_box`: the page cannot scale this SVG, and shows the corner that fits.
    pub warnings: Vec<&'static str>,
}

/// The two settings that name the station logo. At most one is not empty.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StationLogo {
    pub custom_logo_svg_path: String,
    /// `assets/<sha256>.<png|webp>`, relative to the graphics pages.
    pub custom_logo_image: String,
}

pub fn import_file(bank: &Bank, path: &Path) -> Result<Imported> {
    let bytes = read_file(path)?;
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    import(bank, &bytes, &name)
}

pub fn import_base64(bank: &Bank, name: &str, base64: &str) -> Result<Imported> {
    if base64.len() > (MAX_RASTER_BYTES + 3) / 3 * 4 {
        return too_large(MAX_RASTER_BYTES);
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64)
        .map_err(|e| refusal("file_unreadable", format!("The file did not arrive whole: {e}")))?;
    import(bank, &bytes, name)
}

fn import(bank: &Bank, bytes: &[u8], name: &str) -> Result<Imported> {
    // Before the check: what is stored is what was checked.
    let bytes = &*without_plain_doctype(bytes);
    let (meta, warnings) = check_picture(bytes, name, false)?;
    Ok(Imported { asset: bank.put_asset(bytes, &meta)?, warnings })
}

/// Every picture that comes from outside passes here before the bank sees it.
pub(super) fn check_picture(bytes: &[u8], name: &str, official: bool) -> Result<(AssetMeta, Vec<&'static str>)> {
    let checked = check(bytes)?;
    let meta = AssetMeta {
        mime: checked.mime.into(),
        width: checked.width,
        height: checked.height,
        has_alpha: checked.has_alpha,
        source: name.chars().filter(|c| !c.is_control()).take(MAX_SOURCE_CHARS).collect(),
        official,
    };
    Ok((meta, checked.warning.into_iter().collect()))
}

/// What the page and the deploy call this picture, if the page can load it as a file.
fn image_name(asset: &Asset) -> Option<String> {
    let extension = match asset.mime.as_str() {
        PNG_MIME => "png",
        WEBP_MIME => "webp",
        _ => return None,
    };
    Some(format!("assets/{}.{extension}", asset.sha256))
}

/// The sha256 in `assets/<sha256>.<png|webp>`. Nothing else is a name of a picture.
fn sha_in(image: &str) -> Option<&str> {
    let name = image.strip_prefix("assets/")?;
    let sha = name.strip_suffix(".png").or_else(|| name.strip_suffix(".webp"))?;
    (sha.len() == 64 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))).then_some(sha)
}

/// Makes sure that the picture is whole in the folder of the graphics pages. `Ok` means that it
/// was read there.
pub fn place(bank: &Bank, pages: &Path, image: &str) -> Result<()> {
    let Some(sha) = sha_in(image) else {
        return refuse("asset_unknown", format!("Not the name of a picture: {image}"));
    };
    let file = pages.join(image);
    let is_there = || std::fs::read(&file).is_ok_and(|there| sha256(&there) == sha);
    if is_there() {
        return Ok(());
    }
    let bytes = match bank.picture_file(sha) {
        Some(bytes) => bytes,
        // The bank says why not.
        None => {
            known(bank, sha)?;
            bank.read_asset(sha)?
        }
    };
    let extension = match kind_of(&bytes) {
        Some(Kind::Png) => ".png",
        Some(Kind::Webp) => ".webp",
        _ => "",
    };
    if extension.is_empty() || !image.ends_with(extension) {
        return refuse("asset_unknown", format!("The picture {sha} is of another type than {image}"));
    }
    match crate::caspar_config::write_and_verify(&file, &bytes) {
        // Another call may have put it there at the same moment.
        Err(why) if !is_there() => refuse("deploy_failed", why),
        _ => Ok(()),
    }
}

/// What the settings must say for this picture to be the station logo; `None` is the logo of the
/// look. A picture is in place for CasparCG before its name is given.
pub fn choose(bank: &Bank, pages: &Path, sha: Option<&str>) -> Result<StationLogo> {
    let Some(sha) = sha else {
        return Ok(StationLogo::default());
    };
    let asset = known(bank, sha)?;
    if let Some(image) = image_name(&asset) {
        place(bank, pages, &image)?;
        return Ok(StationLogo { custom_logo_image: image, ..Default::default() });
    }
    // Read once: a damaged file must not become the logo.
    bank.read_asset(sha)?;
    let file = bank.asset_file(sha, &asset.mime)?;
    Ok(StationLogo { custom_logo_svg_path: file.to_string_lossy().into_owned(), ..Default::default() })
}

fn known(bank: &Bank, sha: &str) -> Result<Asset> {
    bank.asset(sha)?.ok_or_else(|| refusal("asset_unknown", "The picture is not in the graphics bank."))
}

// --- reading ------------------------------------------------------------------

fn too_large<T>(limit: usize) -> Result<T> {
    refuse("file_too_large", format!("The file is larger than {} KB.", limit / 1024))
}

/// `\\.\` names pipes and devices. Looking at one can already do something.
pub(super) fn is_device(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::DeviceNS(_)))
}

pub(super) fn read_file(path: &Path) -> Result<Vec<u8>> {
    let unreadable = |e: std::io::Error| refusal("file_unreadable", format!("The file cannot be read: {e}"));
    if is_device(path) || !path.is_absolute() || !std::fs::symlink_metadata(path).map_err(unreadable)?.is_file() {
        return refuse("file_not_plain", "This is not a plain file.");
    }
    read_limited(std::fs::File::open(path).map_err(unreadable)?).map_err(unreadable)
}

/// At most one byte more than the limit of what the file is. `check` refuses that one.
fn read_limited(mut file: impl Read) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.by_ref().take(MAX_SVG_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if matches!(kind_of(&bytes), Some(Kind::Png | Kind::Webp)) {
        file.take((MAX_RASTER_BYTES - MAX_SVG_BYTES) as u64).read_to_end(&mut bytes)?;
    }
    Ok(bytes)
}

// --- checking -----------------------------------------------------------------

#[derive(Debug, PartialEq)]
struct Checked {
    mime: &'static str,
    width: u32,
    height: u32,
    has_alpha: bool,
    warning: Option<&'static str>,
}

#[derive(Clone, Copy)]
enum Kind {
    Png,
    Webp,
    Svg,
}

const BOM: &[u8] = b"\xef\xbb\xbf";

fn kind_of(bytes: &[u8]) -> Option<Kind> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(Kind::Png);
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Some(Kind::Webp);
    }
    // Text in UTF-16 is refused for its encoding, which says more than "unknown".
    let utf16 = bytes.starts_with(b"\xff\xfe") || bytes.starts_with(b"\xfe\xff");
    let text = bytes.strip_prefix(BOM).unwrap_or(bytes).trim_ascii_start();
    (utf16 || text.starts_with(b"<")).then_some(Kind::Svg)
}

fn check(bytes: &[u8]) -> Result<Checked> {
    let Some(kind) = kind_of(bytes) else {
        return refuse("type_unknown", "This is not a PNG, WebP or SVG file, whatever its name says.");
    };
    let limit = if matches!(kind, Kind::Svg) { MAX_SVG_BYTES } else { MAX_RASTER_BYTES };
    if bytes.len() > limit {
        return too_large(limit);
    }
    match kind {
        Kind::Png => {
            let decoder = PngDecoder::with_limits(Cursor::new(bytes), limits()).map_err(broken_image)?;
            let animated = decoder.is_apng().map_err(broken_image)?;
            check_raster(PNG_MIME, decoder, animated)
        }
        Kind::Webp => {
            check_webp_frames(bytes)?;
            let decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(broken_image)?;
            let animated = decoder.has_animation();
            check_raster(WEBP_MIME, decoder, animated)
        }
        Kind::Svg => {
            let text = std::str::from_utf8(bytes.strip_prefix(BOM).unwrap_or(bytes))
                .map_err(|_| refusal("svg_encoding", "The SVG file is not in UTF-8."))?;
            let SvgSize { width, height, scales } = check_svg(text)?;
            Ok(Checked { mime: SVG_MIME, width, height, has_alpha: true, warning: (!scales).then_some("no_view_box") })
        }
    }
}

/// A WebP says its size twice, and the decoder makes room for the frame before it compares them.
fn check_webp_frames(bytes: &[u8]) -> Result<()> {
    let mut rest = bytes.get(12..).unwrap_or_default();
    while let [a, b, c, d, s0, s1, s2, s3, data @ ..] = rest {
        let side = |at: usize| data.get(at..at + 2).map_or(0, |b| u32::from(u16::from_le_bytes([b[0], b[1]]) & 0x3fff));
        if [*a, *b, *c, *d] == *b"VP8 " && (side(6) > MAX_SIDE || side(8) > MAX_SIDE) {
            return refuse("image_size", format!("The picture has a frame of {}x{}.", side(6), side(8)));
        }
        let size = u32::from_le_bytes([*s0, *s1, *s2, *s3]) as usize;
        rest = data.get(size.saturating_add(size % 2)..).unwrap_or_default();
    }
    Ok(())
}

pub(super) fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_DECODER_BYTES);
    limits
}

fn broken_image(error: ImageError) -> Refusal {
    match error {
        ImageError::Limits(why) => refusal("image_size", format!("The picture is too large: {why}")),
        why => refusal("image_broken", format!("The picture is damaged: {why}")),
    }
}

fn check_raster(mime: &'static str, mut decoder: impl ImageDecoder, animated: bool) -> Result<Checked> {
    if animated {
        return refuse("image_animated", "Moving pictures are not taken as a logo.");
    }
    let (width, height) = decoder.dimensions();
    if [width, height].iter().any(|side| !(MIN_SIDE..=MAX_SIDE).contains(side)) {
        return refuse("image_size", format!("The picture is {width}x{height}. Each side must be {MIN_SIDE} to {MAX_SIDE} pixels."));
    }
    decoder.set_limits(limits()).map_err(broken_image)?;
    let may_be_clear = decoder.color_type().has_alpha();
    let picture = DynamicImage::from_decoder(decoder).map_err(broken_image)?;
    let has_alpha = may_be_clear && picture.into_rgba8().pixels().any(|pixel| pixel.0[3] < 255);
    Ok(Checked { mime, width, height, has_alpha, warning: (!has_alpha).then_some("no_alpha") })
}

// --- SVG ------------------------------------------------------------------------

const SVG_NS: &str = "http://www.w3.org/2000/svg";
const XLINK_NS: &str = "http://www.w3.org/1999/xlink";

/// What drawing programs write for themselves. A browser does nothing with it.
const EDITOR_NS: &[&str] = &[
    "http://www.inkscape.org/namespaces/",
    "http://sodipodi.sourceforge.net/",
    "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "http://creativecommons.org/ns#",
    "http://web.resource.org/cc/",
    "http://purl.org/dc/",
    "http://ns.adobe.com/",
    "adobe:ns:meta/",
    "http://www.bohemiancoding.com/sketch/ns",
    "http://www.serif.com/",
];

const SVG_ELEMENTS: &[&str] = &[
    "svg", "g", "defs", "symbol", "use", "switch", "title", "desc", "metadata", "style",
    "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "image",
    "text", "tspan", "textPath",
    "clipPath", "mask", "pattern", "marker", "linearGradient", "radialGradient", "stop", "filter",
    "feBlend", "feColorMatrix", "feComponentTransfer", "feComposite", "feConvolveMatrix", "feDiffuseLighting",
    "feDisplacementMap", "feDistantLight", "feDropShadow", "feFlood", "feFuncA", "feFuncB", "feFuncG", "feFuncR",
    "feGaussianBlur", "feImage", "feMerge", "feMergeNode", "feMorphology", "feOffset", "fePointLight",
    "feSpecularLighting", "feSpotLight", "feTile", "feTurbulence",
];

fn broken_svg(why: impl std::fmt::Display) -> Refusal {
    refusal("svg_broken", format!("The SVG file is damaged: {why}"))
}

/// Illustrator writes `<!DOCTYPE svg PUBLIC "…" "…">`, which says nothing a page needs. That much is
/// taken out. One that declares something of its own stays, and `check_svg` refuses it.
pub(super) fn without_plain_doctype(bytes: &[u8]) -> Cow<'_, [u8]> {
    // Too large as it came, and perhaps cut off.
    if bytes.len() > MAX_SVG_BYTES {
        return bytes.into();
    }
    let rest = |at: usize| bytes.get(at..).unwrap_or_default();
    let find = |at: usize, what: &[u8]| rest(at).windows(what.len()).position(|w| w == what).map(|i| at + i + what.len());
    let mut at = if bytes.starts_with(BOM) { BOM.len() } else { 0 };
    // Only what may come before it: the XML declaration, comments and white space.
    loop {
        at += rest(at).len() - rest(at).trim_ascii_start().len();
        let end = if rest(at).starts_with(b"<!--") {
            find(at + 4, b"-->")
        } else if rest(at).starts_with(b"<?xml ") {
            find(at, b"?>")
        } else {
            break;
        };
        let Some(end) = end else { return bytes.into() };
        at = end;
    }
    if !rest(at).starts_with(b"<!DOCTYPE") {
        return bytes.into();
    }
    let mut quote = None;
    let end = rest(at).iter().position(|b| {
        match quote {
            Some(open) if open == *b => quote = None,
            None if matches!(b, b'"' | b'\'') => quote = Some(*b),
            _ => {}
        }
        quote.is_none() && *b == b'>'
    });
    let Some(end) = end.map(|i| at + i + 1) else { return bytes.into() };
    let doctype = bytes[at..end].to_ascii_uppercase();
    if doctype.contains(&b'[') || doctype.windows(6).any(|w| w == b"ENTITY") {
        return bytes.into();
    }
    // With the end of its line, when it has a line of its own: the file is then the one that never had it.
    let next = &rest(end)[..rest(end).iter().take_while(|b| b.is_ascii_whitespace()).count()];
    let is_alone = at == 0 || &bytes[..at] == BOM || bytes[at - 1] == b'\n';
    let end = end + if is_alone { next.iter().position(|b| *b == b'\n').map_or(0, |i| i + 1) } else { 0 };
    [&bytes[..at], &bytes[end..]].concat().into()
}

/// Refuses an SVG that could do more than draw itself, and gives its size. Nothing else is cleaned:
/// the operator gets a file that is what it was, or none.
fn check_svg(text: &str) -> Result<SvgSize> {
    if text.chars().any(|c| (c < ' ' && !matches!(c, '\t' | '\n' | '\r')) || matches!(c, '\u{fffe}' | '\u{ffff}')) {
        return Err(broken_svg("it has control characters"));
    }
    let mut reader = NsReader::from_str(text);
    reader.config_mut().enable_all_checks(true);
    let mut size = None;
    let mut open = 0;
    let mut elements = 0;
    let mut drawing = Drawing::default();
    // The elements that are open, by their number in the drawing.
    let mut parents: Vec<usize> = Vec::new();
    // The text of the <style> that is open. A comment inside it does not end a word.
    let mut style: Option<String> = None;
    let mut first = true;
    loop {
        let event = reader.read_event().map_err(broken_svg)?;
        let is_first = std::mem::replace(&mut first, false);
        let outside = open == 0;
        match event {
            Event::Start(_) | Event::Empty(_) if outside && size.is_some() => return Err(broken_svg("it has two roots")),
            Event::Start(ref element) | Event::Empty(ref element) => {
                elements += 1;
                if elements > MAX_SVG_ELEMENTS || open + 1 > MAX_SVG_DEPTH {
                    return refuse("svg_too_complex", format!("The SVG has more than {MAX_SVG_ELEMENTS} elements, or more than {MAX_SVG_DEPTH} inside each other."));
                }
                if style.is_some() {
                    return refuse("svg_css", "The SVG has elements inside <style>.");
                }
                let (name, attributes) = check_element(element, reader.resolver(), outside)?;
                let number = drawing.add(name.unwrap_or_default(), parents.last().copied(), &attributes);
                if outside {
                    size = Some(svg_size(element)?);
                }
                if matches!(event, Event::Start(_)) {
                    open += 1;
                    parents.push(number);
                    if name == Some("style") {
                        style = Some(String::new());
                    }
                }
            }
            Event::End(_) => {
                open -= 1;
                parents.pop();
                if let Some(css) = style.take() {
                    check_value(&css).map_err(|why| refusal("svg_css", format!("The SVG has {why} in <style>.")))?;
                    drawing.add_css(&without_css_escapes(&css));
                }
            }
            Event::Text(part) => {
                let part = part.xml10_content();
                if outside && !part.trim().is_empty() {
                    return Err(broken_svg("it has text outside its root"));
                }
                if let Some(css) = &mut style {
                    css.push_str(&part);
                } else if let Some(parent) = parents.last() {
                    drawing.add_text(*parent, part.trim());
                }
            }
            Event::CData(_) | Event::GeneralRef(_) if outside => return Err(broken_svg("it has text outside its root")),
            Event::CData(part) => {
                let part = part.into_inner();
                if let Some(css) = &mut style {
                    css.push_str(&part);
                } else if let Some(parent) = parents.last() {
                    drawing.add_text(*parent, &part);
                }
            }
            Event::GeneralRef(name) => {
                let unescaped = quick_xml::escape::unescape(&format!("&{};", &*name)).map_err(broken_svg)?.into_owned();
                if let Some(css) = &mut style {
                    css.push_str(&unescaped);
                } else if let Some(parent) = parents.last() {
                    drawing.add_text(*parent, &unescaped);
                }
            }
            Event::Comment(_) => {}
            Event::Decl(declaration) => {
                if !is_first {
                    return Err(broken_svg("its XML declaration is not at the start"));
                }
                if let Some(encoding) = declaration.encoding() {
                    if !encoding.map_err(broken_svg)?.eq_ignore_ascii_case("utf-8") {
                        return refuse("svg_encoding", "The SVG file says that it is not in UTF-8.");
                    }
                }
            }
            Event::PI(_) => return refuse("svg_instruction", "The SVG has a processing instruction."),
            Event::DocType(_) => return refuse("svg_doctype", "The SVG has a DOCTYPE with declarations of its own. Export it as plain SVG."),
            Event::Eof => break,
        }
    }
    if open > 0 {
        return Err(broken_svg("it ends too early"));
    }
    match drawing.count() {
        Ok(drawn) if drawn <= MAX_SVG_ELEMENTS as u64 => {}
        Ok(_) => {
            return refuse("svg_too_complex", format!("The SVG draws more than {MAX_SVG_ELEMENTS} elements, once all that it repeats is counted."));
        }
        Err(TooMuch::Cycle) => return refuse("svg_too_complex", "The SVG has a part that draws itself."),
        Err(TooMuch::Levels) => return refuse("svg_too_complex", "The SVG has references inside references for too many levels."),
    }
    if size.as_ref().and_then(Option::as_ref).is_some_and(|size| drawing.has_dust(size.width, size.height)) {
        return refuse("svg_too_complex", "The SVG has lines of dashes that are too short to see.");
    }
    match size {
        // The same first look as `read_svg_file`, which reads the logo for the page.
        Some(size) if crate::caspar_config::looks_like_svg(text) => size.ok_or_else(|| {
            refusal("svg_no_size", "The SVG has neither a viewBox nor a width and height.")
        }),
        _ => refuse("svg_root", "The file does not start with an <svg> element."),
    }
}

fn is_editor(namespace: &ResolveResult) -> bool {
    matches!(namespace, ResolveResult::Bound(Namespace(ns)) if EDITOR_NS.iter().any(|editor| ns.starts_with(editor)))
}

/// The name of an allowed SVG element, or `None` for data of an editor, and its attributes.
fn check_element(element: &BytesStart, names: &NamespaceResolver, is_root: bool) -> Result<(Option<&'static str>, Attributes)> {
    let mut attributes = Attributes::new();
    let (namespace, local) = names.resolve_element(element.name());
    let local = local.into_inner();
    let name = match &namespace {
        ResolveResult::Bound(Namespace(SVG_NS)) => SVG_ELEMENTS.iter().find(|allowed| **allowed == local).copied(),
        _ => None,
    };
    if is_root && name != Some("svg") {
        return refuse("svg_root", format!("The root is <{local}>, not an <svg> with the namespace of SVG."));
    }
    if let ResolveResult::Unknown(prefix) = &namespace {
        return Err(broken_svg(format!("the prefix {prefix} is not declared")));
    }
    if name.is_none() && !is_editor(&namespace) {
        return refuse("svg_element", format!("The SVG has <{local}>, which is not allowed."));
    }
    for attribute in element.attributes() {
        let attribute = attribute.map_err(broken_svg)?;
        if attribute.key.as_namespace_binding().is_some() {
            // The reader compares namespaces as they are written; a browser unescapes them first.
            if attribute.value.contains('&') {
                return refuse("svg_element", "The SVG hides the name of a namespace.");
            }
            continue;
        }
        let (namespace, key) = names.resolve_attribute(attribute.key);
        let key = key.into_inner();
        if let ResolveResult::Unknown(prefix) = &namespace {
            return Err(broken_svg(format!("the prefix {prefix} is not declared")));
        }
        let value = attribute.normalized_value(XmlVersion::Implicit1_0).map_err(broken_svg)?;
        if key.to_ascii_lowercase().starts_with("on") {
            return refuse("svg_attribute", format!("The SVG has {key} on <{local}>, which can run a script."));
        }
        if is_editor(&namespace) || (name.is_none() && namespace == ResolveResult::Unbound) {
            continue;
        }
        let points = key.eq_ignore_ascii_case("href") || key.eq_ignore_ascii_case("src");
        if (points && !is_own_id(value.trim())) || attribute.key.into_inner() == "xml:base" {
            return refuse("svg_link", format!("The SVG points outside itself, with {key} on <{local}>."));
        }
        check_value(&value).map_err(|why| refusal("svg_link", format!("The SVG has {why}, in {key} on <{local}>.")))?;
        // In a style or a colour an escape is undone; in an id it is only a character.
        let value = if key == "id" || key == "class" { value.into_owned() } else { without_css_escapes(&value) };
        // `xml:id` is no id and `other:href` no reference: a browser does not follow them, and the
        // count must not either, or one of them hides the real one.
        match namespace {
            ResolveResult::Unbound => attributes.push((key.to_string(), value)),
            ResolveResult::Bound(Namespace(XLINK_NS)) if key == "href" => attributes.push(("xlink:href".into(), value)),
            _ => {}
        }
    }
    Ok((name, attributes))
}

fn is_own_id(reference: &str) -> bool {
    reference.strip_prefix('#').is_some_and(|id| {
        !id.is_empty() && !id.contains(|c: char| c.is_whitespace() || c.is_control() || matches!(c, '(' | ')' | '"' | '\'' | '\\'))
    })
}

/// Refuses CSS and addresses that load or run something. Attributes such as `fill` are CSS too.
/// The value is looked at as it is and with its CSS escapes undone.
fn check_value(value: &str) -> std::result::Result<(), String> {
    const FORBIDDEN: &[&str] = &[
        "javascript:", "vbscript:", "data:", "http:", "https:", "file:", "@import", "@font-face", "expression(", "image-set(", "src(",
        // These let a small file ask a browser for endless work.
        ":has(", "@function",
        // CSS that is hidden in any other attribute, where nothing looks for it.
        "attr(",
    ];
    for text in [plain(value), plain(&without_css_escapes(value))] {
        if let Some(found) = FORBIDDEN.iter().find(|forbidden| text.contains(**forbidden)) {
            return Err((*found).to_string());
        }
        if text.split("url(").skip(1).any(|rest| !is_local_url(rest)) {
            return Err("a url() that is not #id".into());
        }
    }
    // Where a rule ends must be the same for the browser and for `Drawing`.
    if hides_a_sign(value) && plain(&without_css_escapes(value)).contains("url(") {
        return Err("a sign behind a CSS escape".into());
    }
    Ok(())
}

fn plain(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace() && !c.is_control()).flat_map(char::to_lowercase).collect()
}

/// `rest` is what follows `url(`.
fn is_local_url(rest: &str) -> bool {
    let quote = rest.chars().next().filter(|c| matches!(c, '"' | '\''));
    let inside = quote.map_or(rest, |_| &rest[1..]);
    let end = inside.find([')', '"', '\'']).unwrap_or(0);
    let after = &inside[end..];
    is_own_id(&inside[..end]) && quote.map_or(Some(after), |quote| after.strip_prefix(quote)).is_some_and(|rest| rest.starts_with(')'))
}

fn without_css_escapes(css: &str) -> String {
    let mut out = String::with_capacity(css.len());
    let mut rest = css.chars().peekable();
    while let Some(c) = rest.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        let mut code = String::new();
        while let Some(digit) = rest.next_if(|c| code.len() < 6 && c.is_ascii_hexdigit()) {
            code.push(digit);
        }
        if code.is_empty() {
            out.extend(rest.next());
        } else {
            out.extend(u32::from_str_radix(&code, 16).ok().and_then(char::from_u32));
            rest.next_if(|c| c.is_whitespace());
        }
    }
    out
}

fn hides_a_sign(css: &str) -> bool {
    let is_sign = |c: char| c.is_ascii() && !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_' | ' ');
    css.match_indices('\\').any(|(at, _)| {
        let after = &css[at + 1..];
        let code: String = after.chars().take(6).take_while(char::is_ascii_hexdigit).collect();
        let hidden = if code.is_empty() { after.chars().next() } else { u32::from_str_radix(&code, 16).ok().and_then(char::from_u32) };
        hidden.is_some_and(is_sign)
    })
}

struct SvgSize {
    width: u32,
    height: u32,
    /// It has a viewBox, so it fits in any box.
    scales: bool,
}

/// From the viewBox, else from width and height. `None` when neither says.
fn svg_size(root: &BytesStart) -> Result<Option<SvgSize>> {
    let read = |name: &str| -> Result<Option<String>> {
        let Some(attribute) = root.try_get_attribute(name).map_err(broken_svg)? else { return Ok(None) };
        Ok(Some(attribute.normalized_value(XmlVersion::Implicit1_0).map_err(broken_svg)?.into_owned()))
    };
    let from_box = read("viewBox")?.and_then(|value| {
        let numbers: Vec<f64> = value
            .split(|c: char| c.is_whitespace() || c == ',')
            .filter(|part| !part.is_empty())
            .map(|part| part.parse().ok())
            .collect::<Option<_>>()?;
        <[f64; 4]>::try_from(numbers).ok().map(|[_, _, width, height]| (width, height))
    });
    let from_box = from_box.filter(|(w, h)| is_length(*w) && is_length(*h));
    let scales = from_box.is_some();
    let size = match from_box {
        Some(size) => Some(size),
        None => read("width")?.as_deref().and_then(pixels).zip(read("height")?.as_deref().and_then(pixels)),
    };
    let whole = |side: f64| side.round().max(1.0) as u32;
    Ok(size.map(|(width, height)| SvgSize { width: whole(width), height: whole(height), scales }))
}

fn is_length(value: f64) -> bool {
    value.is_finite() && value > 0.0
}

fn pixels(length: &str) -> Option<f64> {
    let length = length.trim();
    let (number, scale) = [("px", 1.0), ("pt", 96.0 / 72.0), ("pc", 16.0), ("mm", 96.0 / 25.4), ("cm", 96.0 / 2.54), ("in", 96.0)]
        .iter()
        .find_map(|(unit, scale)| length.strip_suffix(unit).map(|number| (number, *scale)))
        .unwrap_or((length, 1.0));
    number.trim().parse::<f64>().ok().map(|number| number * scale).filter(|value| is_length(*value))
}
