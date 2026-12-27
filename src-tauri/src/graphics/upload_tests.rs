//! The pictures here are made up. The small WebP files are written out because `image` writes
//! only the lossless kind.

use super::asset_data;
use super::assets::sha256;
use super::bank::Bank;
use super::tests::Home;
use super::upload::{choose, import_base64, import_file, limits, place, Imported, Refusal, StationLogo};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::codecs::png::{PngDecoder, PngEncoder};
use image::{DynamicImage, ImageDecoder, ImageEncoder, Rgba, RgbaImage};
use std::fs;
use std::path::PathBuf;

const WEBP_LOSSY: &str = "UklGRjQAAABXRUJQVlA4ICgAAABwAQCdASoQABAAAsBMJaACdAFAAAD+7L2IwmknR/89M/9gf/JHwsAA";
const WEBP_LOSSY_ALPHA: &str = "UklGRl4AAABXRUJQVlA4WAoAAAAQAAAADwAADwAAQUxQSBIAAAABDzD/ERFCLJjMX7o7g4j+hy5WUDggJgAAADABAJ0BKhAAEAACwEwloAADcAD+8fb//BFt/R/e//89L/9EAAAA";
const WEBP_LOSSLESS: &str = "UklGRh4AAABXRUJQVlA4TBEAAAAvD8ADAAdQjyKXp/+BiOh/AAA=";
const WEBP_LOSSLESS_ALPHA: &str = "UklGRiYAAABXRUJQVlA4TBoAAAAvD8ADEA8wHoM8PPMf8BALJvOX7s4gov+hCw==";
const WEBP_ANIMATED: &str = "UklGRsIAAABXRUJQVlA4WAoAAAACAAAADwAADwAAQU5JTQYAAAAAAAAAAABBTk1GRAAAAAAAAAAAAA8AAA8AAGQAAAJWUDggLAAAADABAJ0BKhAAEAABQCYloAADcAD+8Por/w7ubr1rf//eM//+4z//7jP/dwAAQU5NRkoAAAAAAAAAAAAPAAAPAABkAAAAVlA4IDIAAAA0AQCdASoQABAAAAAmJaAAA3AA/uC5f//sZv/+nd//07v7dH//3nz//ufP/+58/5xgAA==";

struct Desk {
    home: Home,
    bank: Bank,
}

impl Desk {
    fn new() -> Self {
        let home = Home::new();
        let bank = home.bank();
        Self { home, bank }
    }
    /// The folder of the graphics pages in CasparCG.
    fn pages(&self) -> PathBuf {
        self.home.0.join("template").join("playout")
    }
    fn import(&self, bytes: &[u8]) -> Result<Imported, Refusal> {
        import_base64(&self.bank, "logo.png", &STANDARD.encode(bytes))
    }
    fn code(&self, bytes: &[u8]) -> &'static str {
        self.import(bytes).map(|_| "accepted").unwrap_or_else(|why| why.code)
    }
}

fn picture(width: u32, height: u32, corner_alpha: u8) -> DynamicImage {
    let mut picture = RgbaImage::from_pixel(width, height, Rgba([200, 30, 60, 255]));
    picture.put_pixel(0, 0, Rgba([0, 0, 0, corner_alpha]));
    picture.into()
}

fn encode(picture: &DynamicImage) -> Vec<u8> {
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(picture.as_bytes(), picture.width(), picture.height(), picture.color().into())
        .unwrap();
    png
}

pub(super) fn png(width: u32, height: u32, corner_alpha: u8) -> Vec<u8> {
    encode(&picture(width, height, corner_alpha))
}

/// One chunk of a PNG, with its checksum.
fn chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let body = [name.as_slice(), data].concat();
    let crc = body.iter().fold(!0_u32, |crc, byte| {
        (0..8).fold(crc ^ u32::from(*byte), |crc, _| if crc & 1 == 1 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 })
    });
    [&(data.len() as u32).to_be_bytes(), body.as_slice(), &(!crc).to_be_bytes()].concat()
}

fn header(width: u32, height: u32) -> Vec<u8> {
    [b"\x89PNG\r\n\x1a\n".as_slice(), &chunk(b"IHDR", &[&width.to_be_bytes()[..], &height.to_be_bytes(), &[8, 6, 0, 0, 0]].concat())].concat()
}

pub(super) fn svg(inside: &str) -> String {
    format!(r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 40 20">{inside}</svg>"#)
}

// --- raster -----------------------------------------------------------------

#[test]
fn a_picture_is_what_its_bytes_say() {
    let desk = Desk::new();
    let webp = |text: &str| STANDARD.decode(text).unwrap();
    for (bytes, mime, size, alpha) in [
        (png(16, 20, 0), "image/png", (16, 20), true),
        (png(16, 20, 254), "image/png", (16, 20), true),
        // A channel for transparency, and nothing transparent.
        (png(16, 21, 255), "image/png", (16, 21), false),
        (encode(&DynamicImage::ImageRgba16(picture(16, 16, 9).into_rgba16())), "image/png", (16, 16), true),
        (encode(&DynamicImage::ImageRgb8(picture(17, 16, 255).into_rgb8())), "image/png", (17, 16), false),
        (webp(WEBP_LOSSY), "image/webp", (16, 16), false),
        (webp(WEBP_LOSSY_ALPHA), "image/webp", (16, 16), true),
        (webp(WEBP_LOSSLESS), "image/webp", (16, 16), false),
        (webp(WEBP_LOSSLESS_ALPHA), "image/webp", (16, 16), true),
        (svg("<g/>").into_bytes(), "image/svg+xml", (40, 20), true),
    ] {
        // Every one of them is called logo.png.
        let got = desk.import(&bytes).unwrap();
        assert_eq!((got.asset.mime.as_str(), (got.asset.width, got.asset.height), got.asset.has_alpha), (mime, size, alpha));
        assert_eq!(got.warnings, if alpha { vec![] } else { vec!["no_alpha"] });
        assert_eq!(desk.bank.read_asset(&got.asset.sha256).unwrap(), bytes);
        assert_eq!(got.asset.source, "logo.png");
    }
}

#[test]
fn a_file_that_is_not_what_it_claims_or_is_damaged_is_refused() {
    let desk = Desk::new();
    let whole = png(64, 64, 0);
    let animated_png = [&header(16, 16)[..], &chunk(b"acTL", &[0, 0, 0, 1, 0, 0, 0, 0]), &png(16, 16, 0)[33..]].concat();
    let webp = STANDARD.decode(WEBP_LOSSLESS_ALPHA).unwrap();
    let lossy = STANDARD.decode(WEBP_LOSSY).unwrap();
    for (what, bytes, code) in [
        ("a zip", b"PK\x03\x04\x14\0\0\0".to_vec(), "type_unknown"),
        ("a JPEG", b"\xff\xd8\xff\xe0\0\x10JFIF".to_vec(), "type_unknown"),
        ("nothing", vec![], "type_unknown"),
        ("a compressed SVG", b"\x1f\x8b\x08\0".to_vec(), "type_unknown"),
        ("only a signature", whole[..8].to_vec(), "image_broken"),
        ("half a PNG", whole[..whole.len() / 2].to_vec(), "image_broken"),
        ("half a WebP", webp[..webp.len() / 2].to_vec(), "image_broken"),
        ("half a lossy WebP", lossy[..lossy.len() / 2].to_vec(), "image_broken"),
        ("a header without a picture", header(64, 64), "image_broken"),
        ("a header of 60000x60000", header(60_000, 60_000), "image_size"),
        ("a header of 4097x16", header(4097, 16), "image_size"),
        ("1x1", png(1, 1, 0), "image_size"),
        ("15 high", png(16, 15, 0), "image_size"),
        ("a moving PNG", animated_png, "image_animated"),
        ("a moving WebP", STANDARD.decode(WEBP_ANIMATED).unwrap(), "image_animated"),
    ] {
        assert_eq!(desk.code(&bytes), code, "{what}");
    }
    assert!(!desk.home.folder().join("assets").exists(), "a refused file left something behind");
}

/// Zeros, packed as tightly as zlib can: `blocks` times 258 of them.
fn packed_zeros(blocks: usize) -> Vec<u8> {
    let mut packed = vec![0x78, 0x01];
    let (mut bits, mut count) = (0_u32, 0);
    let mut codes = vec![(0b011, 3), (0b0000_1100, 8)]; // The last block, with the fixed codes: one zero.
    for _ in 0..blocks {
        codes.extend([(0b1010_0011, 8), (0, 5)]); // 258 more of the same, from one byte back.
    }
    codes.extend([(0, 7), (0, 7)]);
    for (value, length) in codes {
        bits |= value << count;
        count += length;
        while count >= 8 {
            packed.push(bits as u8);
            bits >>= 8;
            count -= 8;
        }
    }
    let adler = ((blocks * 258 + 1) % 65521) as u32;
    packed.extend((adler << 16 | 1).to_be_bytes());
    packed
}

#[test]
fn what_a_decoder_unpacks_has_a_limit() {
    let desk = Desk::new();
    let small = png(16, 16, 0);
    let with_profile = |blocks| {
        [&small[..33], &chunk(b"iCCP", &[b"p\0\0".as_slice(), &packed_zeros(blocks)].concat()), &small[33..]].concat()
    };
    let profile = |bytes: &[u8]| {
        let mut decoder = PngDecoder::with_limits(std::io::Cursor::new(bytes), limits()).unwrap();
        decoder.icc_profile().unwrap().map(|profile| profile.len())
    };
    assert_eq!(profile(&with_profile(10)), Some(2581));
    // About 1 MB that unpacks to 200 MB. The decoder stops at the limit and goes on without it.
    let bomb = with_profile(800_000);
    assert!(bomb.len() < 2 * 1024 * 1024);
    assert_eq!(profile(&bomb), None);
    assert_eq!(desk.code(&bomb), "accepted");

    // A small WebP with a frame of 16383x16383 inside.
    let mut webp = STANDARD.decode(WEBP_LOSSY_ALPHA).unwrap();
    let frame = webp.windows(3).position(|bytes| bytes == [0x9d, 0x01, 0x2a]).unwrap() + 3;
    webp[frame..frame + 4].copy_from_slice(&[0xff, 0x3f, 0xff, 0x3f]);
    assert_eq!(desk.code(&webp), "image_size");

    // The largest picture that is allowed fits in the limits.
    assert_eq!(desk.code(&png(4096, 4096, 0)), "accepted");
}

#[test]
fn the_size_of_the_file_is_checked_before_what_is_in_it() {
    let desk = Desk::new();
    let long = |start: &[u8], len: usize| {
        let mut bytes = start.to_vec();
        bytes.resize(len, b' ');
        bytes
    };
    assert_eq!(desk.code(&long(b"<svg", 512 * 1024 + 1)), "file_too_large");
    assert_eq!(desk.code(&long(b"<svg", 512 * 1024)), "svg_broken");
    assert_eq!(desk.code(&long(b"\x89PNG\r\n\x1a\n", 10 * 1024 * 1024 + 1)), "file_too_large");
    assert_eq!(import_base64(&desk.bank, "x", &"A".repeat(20 * 1024 * 1024)).unwrap_err().code, "file_too_large");
    assert_eq!(import_base64(&desk.bank, "x", "not base64").unwrap_err().code, "file_unreadable");

    // The same limits for a file on the disk, which is not read to its end.
    let file = desk.home.0.join("big.png");
    for (start, len) in [(b"<svg".as_slice(), 512 * 1024 + 1), (b"\x89PNG\r\n\x1a\n", 10 * 1024 * 1024 + 1)] {
        fs::write(&file, long(start, len)).unwrap();
        assert_eq!(import_file(&desk.bank, &file).unwrap_err().code, "file_too_large");
    }
}

#[test]
fn only_a_plain_file_is_read() {
    let desk = Desk::new();
    let code = |path: PathBuf| import_file(&desk.bank, &path).unwrap_err().code;
    assert_eq!(code(desk.home.0.clone()), "file_not_plain");
    assert_eq!(code(r"\\.\pipe\aether-no-such-pipe".into()), "file_not_plain");
    assert_eq!(code("logo.png".into()), "file_not_plain");
    assert_eq!(code(desk.home.0.join("missing.png")), "file_unreadable");

    let file = desk.home.0.join("Λογότυπο.svg");
    let bytes = png(700, 300, 0);
    fs::write(&file, &bytes).unwrap();
    let asset = import_file(&desk.bank, &file).unwrap().asset;
    assert_eq!((asset.source.as_str(), asset.mime.as_str(), asset.sha256), ("Λογότυπο.svg", "image/png", sha256(&bytes)));
}

#[test]
fn the_same_file_twice_is_one_picture() {
    let desk = Desk::new();
    for bytes in [png(20, 20, 0), svg("<g/>").into_bytes()] {
        let first = desk.import(&bytes).unwrap().asset;
        assert_eq!(import_base64(&desk.bank, "copy", &STANDARD.encode(&bytes)).unwrap().asset, first);
    }
    let count = desk.bank.with(|conn| Ok(conn.query_row("SELECT count(*) FROM asset", [], |r| r.get::<_, i64>(0))?));
    assert_eq!(count.unwrap(), 2);
}

// --- SVG ----------------------------------------------------------------------

#[test]
fn an_svg_that_only_draws_is_taken() {
    let desk = Desk::new();
    for text in [
        svg(r##"<defs><linearGradient id="a"><stop offset="0" stop-color="#fff"/></linearGradient></defs><rect width="9" height="9" fill="url(#a)"/><use xlink:href="#a"/><use href="#a"/>"##),
        svg(r##"<style>.a{fill:url( "#a" )} .b{fill:#123;content:"\201C"}</style><path class="a" style="fill:url('#a')" d="M0 0"/>"##),
        svg("<style><![CDATA[.a > .b{fill:red}]]></style><text font-family=\"'Some Face'\">Α &amp; Β &#169;</text>"),
        // What Inkscape writes.
        r##"<?xml version="1.0" encoding="UTF-8" standalone="no"?>
            <!-- Created with Inkscape (http://www.inkscape.org/) -->
            <svg width="10mm" height="10mm" viewBox="0 0 10 10" id="svg1" xmlns="http://www.w3.org/2000/svg"
              xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"
              xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cc="http://creativecommons.org/ns#" xmlns:dc="http://purl.org/dc/elements/1.1/"
              sodipodi:docname="logo.svg" inkscape:export-filename="file:///C:/x.png">
              <sodipodi:namedview id="n" pagecolor="#fff"><inkscape:grid type="xygrid"/></sodipodi:namedview>
              <metadata><rdf:RDF><cc:Work rdf:about=""><dc:type rdf:resource="http://purl.org/dc/dcmitype/StillImage"/></cc:Work></rdf:RDF></metadata>
              <g inkscape:groupmode="layer"><circle cx="5" cy="5" r="4"/></g></svg>"##.to_string(),
        format!("\u{feff}{}", svg("<g/>")),
    ] {
        desk.import(text.as_bytes()).unwrap_or_else(|why| panic!("{why:?} for {text}"));
    }
}

#[test]
fn an_svg_that_could_do_more_is_refused_in_plain_sight_and_in_disguise() {
    let desk = Desk::new();
    let deep = |levels: usize| svg(&format!("{}{}", "<g>".repeat(levels), "</g>".repeat(levels)));
    let xhtml = r#"xmlns:h="http://www.w3.org/1999/xhtml""#;
    let table: Vec<(&str, String)> = vec![
        // Elements.
        ("svg_element", svg("<script>alert(1)</script>")),
        ("svg_element", svg(r#"<s:script xmlns:s="http://www.w3.org/2000/svg">alert(1)</s:script>"#)),
        ("svg_element", svg(&format!("<h:script {xhtml}>alert(1)</h:script>"))),
        ("svg_element", svg(&format!("<metadata><h:script {xhtml}>alert(1)</h:script></metadata>"))),
        ("svg_element", svg(r#"<metadata><h:script xmlns:h="http://www.w3.org/1999/&#120;html"/></metadata>"#)),
        ("svg_element", svg(r#"<g xmlns:inkscape="http://www.w3.org/2000/&#115;vg"><inkscape:script/></g>"#)),
        ("svg_element", svg(r#"<script xmlns=""/>"#)),
        ("svg_element", svg("<SCRIPT/>")),
        ("svg_element", svg("<foreignObject/>")),
        ("svg_element", svg(r#"<s:foreignObject xmlns:s="http://www.w3.org/2000/svg"/>"#)),
        ("svg_element", svg("<iframe/>")),
        ("svg_element", svg(&format!("<h:iframe {xhtml}/>"))),
        ("svg_element", svg(r##"<a href="#x"><g/></a>"##)),
        ("svg_element", svg(r##"<use href="#x"><animate attributeName="href" to="javascript:alert(1)"/></use>"##)),
        ("svg_element", svg(r##"<use href="#x"><s:set xmlns:s="http://www.w3.org/2000/svg" attributeName="href"/></use>"##)),
        ("svg_element", svg("<handler/>")),
        // Handlers.
        ("svg_attribute", svg(r#"<g onload="x()"/>"#)),
        ("svg_attribute", svg(r#"<g onLoad="x()"/>"#)),
        ("svg_attribute", svg(r#"<g xlink:onclick="x()"/>"#)),
        ("svg_attribute", r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" onload="x()"/>"#.into()),
        // Addresses.
        ("svg_link", svg(r#"<use href="other.svg#a"/>"#)),
        ("svg_link", svg(r#"<use xlink:href="//x.example/a.svg#a"/>"#)),
        ("svg_link", svg(r#"<use y:href="a.svg#a" xmlns:y="http://www.w3.org/1999/xlink"/>"#)),
        ("svg_link", svg(r#"<image href="C:\x.png"/>"#)),
        ("svg_link", svg(r#"<image href="data:image/png;base64,AAAA"/>"#)),
        ("svg_link", svg(r#"<feImage href="https://x.example/a.png"/>"#)),
        ("svg_link", svg(r##"<g xml:base="x/"><use href="#a"/></g>"##)),
        ("svg_link", svg(r#"<g class="javascript:alert(1)"/>"#)),
        ("svg_link", svg(r#"<g class="&#106;avascript:alert(1)"/>"#)),
        ("svg_link", svg(r#"<g class="JAVA&#10;SCRIPT&#x3a;alert(1)"/>"#)),
        ("svg_link", svg(r#"<g class="file:///c:/x"/>"#)),
        ("svg_link", svg(r#"<g class="h&#116;tp://x.example"/>"#)),
        ("svg_link", svg(r#"<g class="d&#97;ta:text/html,x"/>"#)),
        ("svg_link", svg(r#"<g fill="url(x.svg#a)"/>"#)),
        ("svg_link", svg(r#"<g fill="url(&quot;//x.example/a#b&quot;)"/>"#)),
        ("svg_link", svg(r#"<g fill="\75 rl(//x.example/a)"/>"#)),
        ("svg_link", svg(r##"<g style="fill:url(#a);mask:u\72l(//x.example/a)"/>"##)),
        ("svg_link", svg(r##"<g style="mask:url(#a"/>"##)),
        ("svg_link", svg(r#"<g style="width:expression(alert(1))"/>"#)),
        ("svg_link", svg(r#"<g style="width:e\78pression(alert(1))"/>"#)),
        // CSS.
        ("svg_css", svg("<style>@import '//x.example/a.css';</style>")),
        ("svg_css", svg(r"<style>@\69mport '//x.example/a.css';</style>")),
        ("svg_css", svg("<style>@im<!-- -->port '//x.example/a.css';</style>")),
        ("svg_css", svg("<style>@im<![CDATA[port]]> '//x.example/a.css';</style>")),
        ("svg_css", svg("<style>@&#105;mport '//x.example/a.css';</style>")),
        ("svg_css", svg("<style>@font-face{font-family:x}</style>")),
        ("svg_css", svg(r"<style>@FONT\2d face{font-family:x}</style>")),
        ("svg_css", svg("<style>g{fill:url(//x.example/a)}</style>")),
        ("svg_css", svg("<style>g{background:-webkit-image-set('//x.example/a' 1x)}</style>")),
        ("svg_css", svg("<style>g{}<g/></style>")),
        ("svg_css", svg(r#"<style>.a{d:attr(id type(*))}</style><path class="a" id='path("M0 0")'/>"#)),
        ("svg_link", svg(r#"<path id="0.0001" style="stroke-dasharray:a\74tr(id type(*))"/>"#)),
        ("svg_css", svg(r#"<s:style xmlns:s="http://www.w3.org/2000/svg">@import '//x.example'</s:style>"#)),
        // The document.
        ("svg_doctype", format!("<!DOCTYPE svg []>{}", svg(""))),
        ("svg_doctype", format!(r#"<!DOCTYPE svg SYSTEM "a>b" [<!ELEMENT g ANY>]>{}"#, svg(""))),
        ("svg_doctype", format!(r#"<!DOCTYPE svg SYSTEM "x.example/entity.dtd">{}"#, svg(""))),
        ("svg_doctype", format!("<!DOCTYPE svg><!DOCTYPE svg>{}", svg(""))),
        ("svg_broken", format!("<!DOCTYPE svg {}", svg("").replace('>', " "))),
        ("svg_broken", format!("<!-- <!DOCTYPE svg>{}", svg(""))),
        ("svg_doctype", format!(r#"<!DOCTYPE svg [<!ENTITY a "javascript:x">]>{}"#, svg(r#"<g class="&a;"/>"#))),
        ("svg_broken", svg(r#"<g class="&a;"/>"#)),
        ("svg_broken", svg("&a;")),
        ("svg_instruction", format!(r#"<?xml-stylesheet href="x.css"?>{}"#, svg(""))),
        ("svg_instruction", svg("<?php x ?>")),
        ("svg_too_complex", deep(64)),
        ("svg_too_complex", svg(&"<g/>".repeat(5000))),
        ("svg_encoding", format!(r#"<?xml version="1.0" encoding="utf-7"?>{}"#, svg(""))),
        ("svg_root", r#"<html xmlns="http://www.w3.org/1999/xhtml"><svg/></html>"#.into()),
        ("svg_root", r#"<svg viewBox="0 0 1 1"/>"#.into()),
        ("svg_root", r#"<svg xmlns="http://www.w3.org/1999/xhtml" viewBox="0 0 1 1"/>"#.into()),
        ("svg_root", r#"<s:svg xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>"#.into()),
        ("svg_root", "<!-- nothing -->".into()),
        ("svg_broken", svg("<g>")),
        ("svg_broken", svg("<g></b>")),
        ("svg_broken", svg("").replace("</svg>", "<g")),
        ("svg_broken", svg(r#"<g id="a" id="b"/>"#)),
        ("svg_broken", svg("<nobody:g/>")),
        ("svg_broken", svg("\u{1}")),
        ("svg_broken", format!("{}<g/>", svg(""))),
        ("svg_broken", format!("{}text", svg(""))),
        ("svg_no_size", r#"<svg xmlns="http://www.w3.org/2000/svg"/>"#.into()),
        ("svg_no_size", r#"<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"/>"#.into()),
        ("svg_no_size", r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 NaN" width="9"/>"#.into()),
    ];
    for (code, text) in &table {
        assert_eq!(desk.code(text.as_bytes()), *code, "{text}");
    }
    let utf16: Vec<u8> = [0xfeff_u16].into_iter().chain(svg("").encode_utf16()).flat_map(u16::to_le_bytes).collect();
    assert_eq!(desk.code(&utf16), "svg_encoding");
    assert_eq!(desk.code(&[svg("").as_bytes(), b"<!-- \xe1 -->"].concat()), "svg_encoding");

    // One less is allowed.
    assert_eq!(desk.code(deep(63).as_bytes()), "accepted");
    assert_eq!(desk.code(svg(&"<g/>".repeat(4999)).as_bytes()), "accepted");
}

#[test]
fn a_plain_doctype_is_taken_out_and_the_rest_is_what_it_was() {
    let desk = Desk::new();
    let illustrator = r#"<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">"#;
    let start = "\u{feff}<?xml version=\"1.0\" encoding=\"utf-8\"?>\r\n<!-- Generator: <!DOCTYPE [ -->\r\n";
    let drawing = svg(r#"<rect width="4" height="4"/>"#);
    let stored = |text: &str| desk.bank.read_asset(&desk.import(text.as_bytes()).unwrap().asset.sha256).unwrap();
    for doctype in [illustrator, "<!DOCTYPE svg>", "<!DOCTYPE svg SYSTEM 'a>b'>"] {
        assert_eq!(stored(&format!("{start}{doctype}\r\n{drawing}")), format!("{start}{drawing}").as_bytes(), "{doctype}");
        assert_eq!(stored(&format!("{doctype}\n{drawing}")), drawing.as_bytes(), "{doctype}");
        assert_eq!(stored(&format!("\u{feff}{doctype}\n{drawing}")), format!("\u{feff}{drawing}").as_bytes(), "{doctype}");
        // On the line of something else: that line keeps its end.
        assert_eq!(stored(&format!("<!-- a -->{doctype}\n{drawing}")), format!("<!-- a -->\n{drawing}").as_bytes(), "{doctype}");
        assert_eq!(stored(&format!("{doctype}{drawing}")), drawing.as_bytes(), "{doctype}");
    }
    // The size is that of the file as it came.
    let large = desk.home.0.join("large.svg");
    std::fs::write(&large, format!("{illustrator}{}", svg(&" ".repeat(512 * 1024 - 20)))).unwrap();
    assert_eq!(import_file(&desk.bank, &large).unwrap_err().code, "file_too_large");
    // Everything else is still looked at.
    assert_eq!(desk.code(format!("{illustrator}{}", svg("<script/>")).as_bytes()), desk.code(svg("<script/>").as_bytes()));
    assert_ne!(desk.code(svg("<script/>").as_bytes()), "accepted");
}

#[test]
fn the_size_of_an_svg_is_its_view_box_or_its_width_and_height() {
    let desk = Desk::new();
    for (attributes, size) in [
        (r#"viewBox="0 0 120.4 60" width="5" height="5""#, (120, 60)),
        (r#"viewBox="-1,-1,30,0.2""#, (30, 1)),
        (r#"width="30" height="20px""#, (30, 20)),
        (r#"width="1in" height="25.4mm""#, (96, 96)),
        (r#"viewBox="0 0 0 0" width="72pt" height="8""#, (96, 8)),
    ] {
        let got = desk.import(format!(r#"<svg xmlns="http://www.w3.org/2000/svg" {attributes}/>"#).as_bytes()).unwrap();
        let asset = &got.asset;
        assert_eq!((asset.width, asset.height), size, "{attributes}");
        // The page cannot scale a drawing without a viewBox: it shows the corner that fits.
        assert_eq!(got.warnings, if size == (120, 60) || size == (30, 1) { vec![] } else { vec!["no_view_box"] }, "{attributes}");
    }
}

/// `levels` groups, each with `width` uses of the one before.
fn nested(levels: usize, width: usize, one: impl Fn(usize) -> String, reference: impl Fn(usize) -> String) -> String {
    let inside: String = (0..=levels)
        .map(|level| if level == 0 { one(0) } else { one(level).replace("%", &reference(level - 1).repeat(width)) })
        .collect();
    inside
}

#[test]
fn an_svg_is_counted_with_everything_it_repeats() {
    let desk = Desk::new();
    let rect = r#"<rect width="1" height="1"/>"#;
    let group = |level: usize| if level == 0 { format!(r#"<g id="i0">{rect}</g>"#) } else { format!(r#"<g id="i{level}">%</g>"#) };
    let by_use = |id: &str| format!(r##"<use href="#{id}"/>"##);
    // The one that hung the page: 1.6 KB, and 10^9 rectangles.
    let bomb = svg(&nested(9, 10, group, |level| by_use(&format!("i{level}"))));
    assert!(bomb.len() < 3000);
    assert_eq!(desk.code(bomb.as_bytes()), "svg_too_complex");
    assert!(desk.import(bomb.as_bytes()).unwrap_err().detail.contains("repeats"));

    // The same through everything else that draws, said in every place that can say it.
    let part = |tag: &str, level: usize, inside: &str| format!(r#"<{tag} id="i{level}">{inside}</{tag}>"#);
    let base = |tag: &str, level: usize| part(tag, level, if level == 0 { rect } else { "%" });
    let long = " 1 1".repeat(20_000);
    let many_shapes = format!(r#"<marker id="m">{}</marker>"#, rect.repeat(2000));
    let table: Vec<(&str, String)> = vec![
        ("xlink", nested(6, 10, group, |l| format!(r##"<use xlink:href="#i{l}"/>"##))),
        ("a false id in front", format!("{}{}", (0..10).map(|l| format!(r#"<g xml:id="i{l}"/>"#)).collect::<String>(), nested(6, 10, group, |l| by_use(&format!("i{l}"))))),
        ("a false reference behind", format!(r#"<g id="none"/>{}"#, nested(6, 10, group, |l| format!(r##"<use href="#i{l}" xlink:href="#none"/>"##)))),
        ("a false reference in front", format!(r#"<g id="none"/>{}"#, nested(6, 10, group, |l| format!(r##"<use xlink:href="#none" href="#i{l}"/>"##)))),
        ("a false reference of another", format!(r#"<g id="none"/>{}"#, nested(6, 10, group, |l| format!(r##"<use xlink:href="#i{l}" xmlns:z="urn:z" z:href="#none"/>"##)))),
        ("a long path", format!(r#"<path id="i0" d="M0 0{long}"/>{}"#, by_use("i0").repeat(2000))),
        ("a long path as a clip", format!(r#"<clipPath id="i0"><path d="M0 0{long}"/></clipPath>{}"#, r#"<path clip-path="url(#i0)"/>"#.repeat(2000))),
        ("a long path in CSS", format!(r#"<path id="i0" style="d:path('M0 0{long}')"/>{}"#, by_use("i0").repeat(2000))),
        ("a long text", format!(r#"<text id="i0">{}</text>{}"#, "a".repeat(100_000), by_use("i0").repeat(2000))),
        ("percent", nested(6, 10, group, |l| by_use(&format!("%69{l}")))),
        ("fill", nested(6, 10, |l| base("pattern", l), |l| format!(r#"<rect fill="url(#i{l})"/>"#))),
        ("stroke", nested(6, 10, |l| base("pattern", l), |l| format!(r#"<path style="stroke : URL( '#i{l}' ) red"/>"#))),
        ("clip", nested(6, 10, |l| base("clipPath", l), |l| format!(r#"<path clip-path="url(#i{l})"/>"#))),
        ("mask", nested(6, 10, |l| base("mask", l), |l| format!(r#"<g mask="url(#i{l})"/>"#))),
        ("filter", nested(6, 10, |l| if l == 0 { base("filter", 0) } else { part("filter", l, "%") }, |l| format!(r##"<feImage href="#i{l}"/>"##))),
        ("escape", nested(6, 10, |l| base("pattern", l), |l| format!(r#"<rect style="f\69ll:u\72l(#i{l})"/>"#))),
        ("inherited by a group", nested(6, 1, |l| base("pattern", l), |l| format!(r#"<g fill="url(#i{l})">{}</g>"#, rect.repeat(10)))),
        ("inherited by a use", format!(r#"<g id="r">{}</g>{}"#, rect.repeat(10), nested(6, 1, |l| base("pattern", l), |l| format!(r##"<use href="#r" fill="url(#i{l})"/>"##)))),
        ("marker", nested(6, 1, |l| base("marker", l), |l| format!(r#"<path marker-mid="url(#i{l})" d="M0 0 1 1 2 2 3 3 4 4"/>"#))),
        // A line has two points, and a path can have its points in CSS. No attribute says so.
        ("marker on lines", nested(12, 5, |l| base("marker", l), |l| format!(r#"<line x2="9" y2="9" style="marker:url(#i{l})"/>"#))),
        ("marker on used lines", format!(r##"<g id="r">{}</g><marker id="i0">{}</marker><use href="#r" style="marker:url(#i0)"/>"##, r#"<line x2="9"/>"#.repeat(50), rect.repeat(100))),
        ("marker on CSS geometry", format!(r#"{many_shapes}<path style="marker:url(#m);d:path('M0 0{long}')"/>"#)),
        ("marker on geometry of a rule", format!(r#"<style>.p{{d:PATH("M0 0{long}")}}</style>{many_shapes}<path class="p" marker-mid="url(#m)"/>"#)),
        ("marker on geometry of a variable", format!(r#"{many_shapes}<g style="--d:p\61th('M0 0{long}')"><path style="marker:url(#m);d:var(--d)"/></g>"#)),
        ("marker on geometry behind a quote", format!(r#"{many_shapes}<path marker-mid="url(#m)" style="x:'\27 ';d:path('M0 0{long}')"/>"#)),
        ("marker of a variable", format!(r#"{many_shapes}<path style="--m:url(#m);marker:var(--m)" d="M0 0{long}"/>"#)),
        ("marker of a variable on a use", format!(r##"<path id="r" d="M0 0{long}"/><marker id="m">{}</marker><use href="#r" style="--m:url(#m);marker:var(--m)"/>"##, rect.repeat(1000))),
        ("class", format!("<style>{}</style>{}",
            (0..6).map(|l| format!("svg .c{l}, .other{{ fill:red; /* }} */ clip-path:url(#i{l}) }}")).collect::<String>(),
            nested(6, 10, |l| base("clipPath", l), |l| format!(r#"<path class="x c{l}"/>"#)))),
        ("variable", nested(6, 10, |l| base("pattern", l), |l| format!(r#"<rect style="--p:url(#i{l});fill:var(--p)"/>"#))),
        ("media", format!("<style>{}</style>{}",
            (0..6).map(|l| format!("@media all{{#u{l}{{fill:url(#i{l})}}}}")).collect::<String>(),
            nested(6, 1, |l| base("pattern", l), |l| format!(r#"<g id="u{l}">{}</g>"#, rect.repeat(10))))),
    ];
    for (what, inside) in &table {
        let got = desk.import(svg(inside).as_bytes());
        let why = got.map(|_| ()).expect_err(what);
        assert!(why.code == "svg_too_complex" && why.detail.contains("repeats"), "{what}: {why:?}");
    }

    // The limit is exact for what is written out: 1 + 1 + 2 * 2499 is 5000.
    let two_uses = |copies: usize| svg(&format!(r#"<g id="i0"/>{}"#, by_use("i0").repeat(copies)));
    assert_eq!(desk.code(two_uses(2499).as_bytes()), "accepted");
    assert_eq!(desk.code(two_uses(2500).as_bytes()), "svg_too_complex");
}

#[test]
fn an_svg_with_endless_dashes_is_refused() {
    let desk = Desk::new();
    let code = |inside: &str| desk.code(svg(inside).as_bytes());
    // The drawing is 40 wide.
    for inside in [
        r#"<path stroke-dasharray=".001 .001" d="M0 0h9"/>"#,
        r#"<g style="stroke-dasharray:.0005,.001px"><path d="M0 0h9"/></g>"#,
        r#"<style>path{stroke-dasharray:1e-3}</style><path d="M0 0h9"/>"#,
        r#"<path style="--x:.001;stroke-dasharray:var(--x)" d="M0 0h9"/>"#,
    ] {
        assert_eq!(code(inside), "svg_too_complex", "{inside}");
    }
    for dash in ["none", "0", "0 2.5", ".1,.1", "0.001 3"] {
        assert_eq!(code(&format!(r#"<path stroke-dasharray="{dash}" d="M0 0h9"/>"#)), "accepted", "{dash}");
    }
}

#[test]
fn a_big_drawing_that_repeats_nothing_is_accepted() {
    // As much as fits in the file: one traced outline, and one of many parts.
    let desk = Desk::new();
    assert_eq!(desk.code(svg(&format!("<metadata>{}</metadata><rect/>", "a".repeat(280_000))).as_bytes()), "accepted");
    assert_eq!(desk.code(svg(&r#"<path id="path(1)" class="shape(2)" d="M0 0h9"/>"#.repeat(9)).as_bytes()), "accepted");
    assert_eq!(desk.code(svg(&format!(r#"<path d="M0 0{}"/>"#, " 1 1".repeat(127_000))).as_bytes()), "accepted");
    assert_eq!(desk.code(svg(&format!(r#"<path d="M0 0{}"/>"#, " 12 34".repeat(20)).repeat(3000)).as_bytes()), "accepted");
}

#[test]
fn an_svg_that_draws_itself_is_refused() {
    let desk = Desk::new();
    for inside in [
        r##"<g id="a"><use href="#a"/></g>"##,
        r##"<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>"##,
        r##"<use id="a" href="#a"/>"##,
        r##"<pattern id="a"><rect fill="url(#a)"/></pattern>"##,
        r##"<style>.x{mask:url(#a)}</style><mask id="a"><g class="x"/></mask>"##,
        r##"<clipPath id="a"><path clip-path="url(#a)"/></clipPath>"##,
        r##"<g id="g" mask="url(#a)"><mask id="a"><use href="#g"/></mask></g>"##,
        r##"<g fill="url(#a)"><pattern id="a"><rect/></pattern></g>"##,
    ] {
        let why = desk.import(svg(inside).as_bytes()).unwrap_err();
        assert!(why.code == "svg_too_complex" && why.detail.contains("draws itself"), "{inside}: {why:?}");
    }
    // What every child takes from the element around it is drawn for each of them.
    for asks in [r#"mask="inherit""#, r#"style="mask:INHERIT""#, r#"style="clip-path:inherit""#, r#"class="i""#] {
        let rule = if asks.contains("class") { "<style>.i{all:inherit}</style>" } else { "" };
        let inside = format!(r##"{rule}<mask id="m"><rect/></mask><g mask="url(#m)"><g {asks}/></g>"##);
        assert_eq!(desk.code(svg(&inside).as_bytes()), "svg_too_complex", "{asks}");
    }
    assert_eq!(desk.code(svg(r##"<g fill="red"><path fill="inherit" d="M0 0"/></g>"##).as_bytes()), "accepted");
    // A chain is not a circle, but it has an end too, and does not run out of stack.
    let chain = |length: usize| svg(&(0..length).map(|i| format!(r##"<use id="u{i}" href="#u{}"/>"##, i + 1)).collect::<String>());
    assert_eq!(desk.code(chain(50).as_bytes()), "accepted");
    assert!(desk.import(chain(4000).as_bytes()).unwrap_err().detail.contains("too many levels"));
}

#[test]
fn what_drawing_programs_write_is_not_too_much() {
    let desk = Desk::new();
    for inside in [
        // A clip that is the shape itself, named by a class: Illustrator.
        r##"<style type="text/css">.st0{clip-path:url(#SVGID_2_);} .st1{fill:url(#SVGID_3_);}</style><defs><rect id="SVGID_1_" width="9" height="9"/></defs>
            <clipPath id="SVGID_2_"><use xlink:href="#SVGID_1_" style="overflow:visible;"/></clipPath><g class="st0"><path class="st1" d="M0 0h9v9z"/></g>
            <linearGradient id="SVGID_3_"><stop offset="0" style="stop-color:#FFF"/></linearGradient>"##.to_string(),
        // A clip, a mask or a filter inside the group that uses it.
        r##"<g clip-path="url(#c)"><defs><clipPath id="c"><rect width="9" height="9"/></clipPath></defs><path d="M0 0h9v9z"/></g>"##.to_string(),
        r##"<g mask="url(#m)"><mask id="m"><rect width="9" height="9"/></mask><path d="M0 0h9v9z"/></g>"##.to_string(),
        r##"<style>.a{filter:url(#f);clip-path:url(#c)}</style><g class="a"><filter id="f"><feOffset/></filter><clipPath id="c"><path d="M0 0"/></clipPath></g>"##.to_string(),
        // One gradient with many stops, on many shapes.
        format!(r##"<linearGradient id="g">{}</linearGradient>{}"##, "<stop/>".repeat(20), r#"<path fill="url(#g)" d="M0 0"/>"#.repeat(3000)),
        // A shadow on every letter.
        format!(r##"<filter id="f"><feGaussianBlur/><feOffset/><feMerge><feMergeNode/><feMergeNode/></feMerge></filter>{}"##, r#"<path filter="url(#f)" d="M0 0"/>"#.repeat(100)),
        // Arrows at the ends of a long line.
        format!(r##"<marker id="m"><path d="M0 0"/></marker><path marker-end="url(#m)" d="M0 0{}"/>"##, " 1 1".repeat(9000)),
    ] {
        desk.import(svg(&inside).as_bytes()).unwrap_or_else(|why| panic!("{why:?}"));
    }
}

#[test]
fn the_count_itself_takes_no_time() {
    let desk = Desk::new();
    // Every element asks for every rule, and every rule names something else.
    let rules: String = (0..9000).map(|i| format!(".a,.b{{mask:url(#m{})}}", i % 2000)).collect();
    let many = svg(&format!("<style>{rules}</style>{}{}",
        (0..2000).map(|i| format!(r#"<mask id="m{i}"/>"#)).collect::<String>(), r#"<g class="a b"/>"#.repeat(2900)));
    assert!(many.len() < 512 * 1024, "{}", many.len());
    let started = std::time::Instant::now();
    assert_eq!(desk.code(many.as_bytes()), "svg_too_complex");
    assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
}

// --- the station logo -----------------------------------------------------------

#[test]
fn a_picture_is_in_place_for_casparcg_before_it_is_named() {
    let desk = Desk::new();
    let bytes = png(30, 30, 0);
    let sha = desk.import(&bytes).unwrap().asset.sha256;
    let logo = choose(&desk.bank, &desk.pages(), Some(&sha)).unwrap();
    assert_eq!(logo, StationLogo { custom_logo_svg_path: String::new(), custom_logo_image: format!("assets/{sha}.png") });
    assert_eq!(fs::read(desk.pages().join(&logo.custom_logo_image)).unwrap(), bytes);
    assert_eq!(choose(&desk.bank, &desk.pages(), None).unwrap(), StationLogo::default());

    let webp = desk.import(&STANDARD.decode(WEBP_LOSSY_ALPHA).unwrap()).unwrap().asset.sha256;
    assert!(choose(&desk.bank, &desk.pages(), Some(&webp)).unwrap().custom_logo_image.ends_with(".webp"));
}

#[test]
fn a_deploy_that_fails_names_no_picture() {
    let desk = Desk::new();
    let sha = desk.import(&png(30, 30, 0)).unwrap().asset.sha256;
    // A file where the folder must be.
    fs::create_dir_all(desk.pages()).unwrap();
    fs::write(desk.pages().join("assets"), "in the way").unwrap();
    assert_eq!(choose(&desk.bank, &desk.pages(), Some(&sha)).unwrap_err().code, "deploy_failed");
    assert_eq!(place(&desk.bank, &desk.pages(), &format!("assets/{sha}.png")).unwrap_err().code, "deploy_failed");
}

#[test]
fn a_picture_that_is_missing_or_damaged_in_the_template_folder_comes_back() {
    let desk = Desk::new();
    let bytes = png(30, 30, 0);
    let sha = desk.import(&bytes).unwrap().asset.sha256;
    let image = format!("assets/{sha}.png");
    let file = desk.pages().join(&image);
    // Aether starts again: only the name is known.
    for damage in [None, Some(&bytes[..9]), Some(b"other".as_slice())] {
        if let Some(damage) = damage {
            fs::write(&file, damage).unwrap();
        }
        place(&desk.home.bank(), &desk.pages(), &image).unwrap();
        assert_eq!(fs::read(&file).unwrap(), bytes);
    }

    // The bank lost it. What CasparCG has is still good.
    fs::remove_dir_all(desk.home.folder().join("assets")).unwrap();
    place(&desk.bank, &desk.pages(), &image).unwrap();
    fs::remove_file(&file).unwrap();
    assert_eq!(place(&desk.bank, &desk.pages(), &image).unwrap_err().code, "bank_unavailable");
    assert!(!file.exists());
}

#[test]
fn a_picture_comes_back_after_a_damaged_bank_was_replaced() {
    let desk = Desk::new();
    let bytes = png(30, 30, 0);
    let sha = desk.import(&bytes).unwrap().asset.sha256;
    let kept = desk.home.folder().join("assets").join(&sha[..2]).join(&sha);
    let desk = Desk { bank: { drop(desk.bank); desk.home.bank() }, home: desk.home };
    desk.bank.with(|conn| Ok(conn.execute("DELETE FROM asset", [])?)).unwrap();

    let image = format!("assets/{sha}.png");
    assert_eq!(place(&desk.bank, &desk.pages(), &format!("assets/{sha}.webp")).unwrap_err().code, "asset_unknown");
    place(&desk.bank, &desk.pages(), &image).unwrap();
    assert_eq!(fs::read(desk.pages().join(&image)).unwrap(), bytes);
    // Only if it is still that picture.
    fs::remove_file(desk.pages().join(&image)).unwrap();
    fs::write(&kept, &bytes[..40]).unwrap();
    assert_eq!(place(&desk.bank, &desk.pages(), &image).unwrap_err().code, "asset_unknown");
    assert!(!desk.pages().join(&image).exists());
}

#[tokio::test]
async fn a_take_does_not_wait_for_a_folder_that_does_not_answer() {
    let started = std::time::Instant::now();
    let answer = tokio::time::timeout(std::time::Duration::from_secs(4), super::in_time(std::future::pending())).await;
    assert_eq!(answer.expect("it waits for longer than 2 s").unwrap_err().code, "deploy_failed");
    assert!(started.elapsed() >= std::time::Duration::from_millis(1900));
    super::in_time(async { Ok(()) }).await.unwrap();
    // The command asks through it, for the engine and for the folder together.
    let source = include_str!("mod.rs").split("pub async fn graphics_logo_image").nth(1).unwrap();
    let command = source.split("\n}").next().unwrap();
    assert!(command.contains("in_time(async {") && command.contains("graphics_pages_dir") && command.contains("upload::place"), "{command}");
}

#[test]
fn only_a_picture_of_the_bank_has_a_name() {
    let desk = Desk::new();
    let sha = desk.import(&png(30, 30, 0)).unwrap().asset.sha256;
    let up = format!("assets/../{sha}.png");
    for image in ["", "assets/x.png", &up, &format!("assets/{sha}.svg"), &format!("assets/{sha}.webp"), &format!("assets/{}.png", "0".repeat(64)), &format!("assets/{}.png", sha.to_uppercase())] {
        assert_eq!(place(&desk.bank, &desk.pages(), image).unwrap_err().code, "asset_unknown", "{image}");
    }
    for sha in ["", "..", &"0".repeat(64)] {
        assert_eq!(choose(&desk.bank, &desk.pages(), Some(sha)).unwrap_err().code, "asset_unknown", "{sha}");
    }
    assert!(!desk.pages().exists());
}

#[test]
fn a_screen_gets_the_bytes_of_a_picture_and_none_of_an_unknown_or_damaged_one() {
    let desk = Desk::new();
    for (bytes, mime) in [(png(20, 20, 0), "image/png"), (svg("<g/>").into_bytes(), "image/svg+xml")] {
        let asset = desk.import(&bytes).unwrap().asset;
        let data = asset_data(&desk.bank, &asset.sha256).unwrap();
        assert_eq!((data.mime.as_str(), STANDARD.decode(&data.base64).unwrap()), (mime, bytes));

        fs::write(desk.bank.asset_file(&asset.sha256, mime).unwrap(), "damaged").unwrap();
        let why = asset_data(&desk.bank, &asset.sha256).unwrap_err();
        assert!(why.code == "bank_unavailable" && why.detail.contains("damaged"), "{why:?}");
    }
    for sha in ["", "..", &"0".repeat(64)] {
        assert_eq!(asset_data(&desk.bank, sha).unwrap_err().code, "asset_unknown", "{sha}");
    }
}

#[test]
fn an_svg_logo_is_a_file_that_the_present_reader_takes() {
    let desk = Desk::new();
    let text = svg("<g/>");
    let sha = desk.import(format!("\u{feff}{text}").as_bytes()).unwrap().asset.sha256;
    let logo = choose(&desk.bank, &desk.pages(), Some(&sha)).unwrap();
    assert!(logo.custom_logo_svg_path.ends_with(&format!("{sha}.svg")) && logo.custom_logo_image.is_empty());
    let read = tauri::async_runtime::block_on(crate::caspar_config::read_svg_file(logo.custom_logo_svg_path.clone()));
    assert_eq!(read.unwrap(), text);

    fs::write(&logo.custom_logo_svg_path, "<svg/>").unwrap();
    assert_eq!(choose(&desk.bank, &desk.pages(), Some(&sha)).unwrap_err().code, "bank_unavailable");
}
