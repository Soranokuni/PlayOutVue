//! How much an SVG draws once everything that it repeats is counted.
//!
//! Ten uses of a group with ten uses of a group is a hundred, and a few lines of that are enough
//! to stop the page of the graphics. A browser follows `<use>`, and patterns, masks, clips,
//! markers and filters. Those can come from an attribute, from a `style` or from a rule in
//! `<style>`, and the content of a group or of a `<use>` can inherit them.
//!
//! Every element and every rule is counted once and its count is remembered, so the work grows
//! with the file and not with what it draws. Where the exact answer needs a whole browser, the
//! count is too high, never too low.

use std::collections::HashMap;

/// What a `url()` draws. A gradient is a colour: it costs nothing more each time.
const PAINTS: &[&str] = &["pattern", "mask", "clipPath", "marker", "filter"];
const SHAPES: &[&str] = &["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "textPath"];
/// The shapes that carry markers, each on two points at least.
const LINES: &[&str] = &["path", "line", "polyline", "polygon"];
/// So many points, or so many letters, take as long as one element.
const POINTS_PER_ELEMENT: u64 = 200;
const LETTERS_PER_ELEMENT: u64 = 50;
/// What a path costs whose points stand in CSS: as many as fit in a file.
const CSS_PATH: u64 = 1300;
/// A line across the drawing has at most so many dashes.
const MAX_DASHES: f64 = 5000.0;
/// Elements and references inside each other. More than any drawing program writes, and it fits
/// the stack.
const MAX_LEVELS: usize = 400;

#[derive(Debug, PartialEq)]
pub(super) enum TooMuch {
    /// Something in it is a part of itself.
    Cycle,
    /// References go on inside each other for too long.
    Levels,
}

type Result<T> = std::result::Result<T, TooMuch>;

/// For what a reference is drawn, by the property that has it.
#[derive(Clone, Copy)]
enum For {
    /// The element itself: `clip-path`, `mask`, `filter`.
    Element,
    /// Every shape inside: `fill`, `stroke`, `marker-start`, `marker-end`.
    Shapes,
    /// Every point of every shape inside: `marker-mid`, `marker`.
    Points,
    /// A CSS variable can end up in any of them, on anything inside.
    Anything,
}

fn purpose(property: &str) -> For {
    match property {
        "fill" | "stroke" | "marker-start" | "marker-end" => For::Shapes,
        "marker" | "marker-mid" => For::Points,
        _ if property.starts_with("--") => For::Anything,
        _ => For::Element,
    }
}

/// Name and value.
pub(super) type Attributes = Vec<(String, String)>;

/// Ids, and what they are for.
type References = Vec<(For, String)>;

#[derive(Default)]
struct Element {
    name: &'static str,
    parent: Option<usize>,
    children: Vec<usize>,
    /// The rules that may be about it.
    keys: Vec<Key>,
    href: Option<String>,
    references: References,
    points: u64,
    letters: u64,
}

/// What a rule asks of an element. One part of its selector is enough: that finds too many
/// elements, never too few.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Key {
    Id(String),
    Class(String),
    Name(String),
    Any,
}

/// The elements that references draw, each time.
#[derive(Clone, Copy, Default)]
struct Paint {
    element: u64,
    shape: u64,
    point: u64,
    anything: u64,
}

impl Paint {
    fn and(self, other: Paint) -> Paint {
        Paint {
            element: self.element.saturating_add(other.element),
            shape: self.shape.saturating_add(other.shape),
            point: self.point.saturating_add(other.point),
            anything: self.anything.saturating_add(other.anything),
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Total {
    elements: u64,
    shapes: u64,
    points: u64,
}

#[derive(Default)]
pub(super) struct Drawing {
    elements: Vec<Element>,
    ids: HashMap<String, usize>,
    rules: HashMap<Key, References>,
    /// CSS gives a path its points somewhere. That can be through a variable or from a parent, so
    /// nobody can say which path, or how many.
    has_css_points: bool,
    /// An element asks for the clip, mask or filter of the one around it. No drawing program
    /// writes that, and every element inside can: it counts as too much.
    takes_from_parent: bool,
    /// The shortest pattern of dashes, in the units of the drawing.
    finest_dash: Option<f64>,
}

impl Drawing {
    /// Elements come in the order of the file. The number is what `parent` is for those inside.
    pub(super) fn add(&mut self, name: &'static str, parent: Option<usize>, attributes: &[(String, String)]) -> usize {
        let at = self.elements.len();
        let mut element = Element { name, parent, keys: vec![Key::Name(name.into()), Key::Any], ..Default::default() };
        for (key, value) in attributes {
            self.has_css_points |= !matches!(key.as_str(), "id" | "class") && has_points(value);
            self.takes_from_parent |= takes_from_parent(key, value);
            self.see_dash(key, value);
            match key.as_str() {
                "id" => {
                    // As in a browser, the first of two is the one that is found.
                    self.ids.entry(value.clone()).or_insert(at);
                    element.keys.push(Key::Id(value.clone()));
                }
                "class" => element.keys.extend(value.split_whitespace().map(|class| Key::Class(class.into()))),
                "href" => element.href = own_id(value),
                // Only when there is no plain one, in whatever order they stand.
                "xlink:href" if !attributes.iter().any(|(key, _)| key == "href") => element.href = own_id(value),
                "d" | "points" => element.points = element.points.saturating_add(points_in(value)),
                "style" => scan_css(value, |_, property, value| {
                    self.takes_from_parent |= takes_from_parent(property, value);
                    self.see_dash(property, value);
                    add_references(&mut element.references, purpose(property), value);
                }),
                property => add_references(&mut element.references, purpose(property), value),
            }
        }
        element.keys.sort();
        element.keys.dedup();
        if let Some(parent) = parent {
            self.elements[parent].children.push(at);
        }
        self.elements.push(element);
        at
    }

    pub(super) fn add_text(&mut self, parent: usize, text: &str) {
        // What an editor keeps in <metadata> or <title> is not drawn, and can be long.
        let element = &mut self.elements[parent];
        if ["text", "tspan", "textPath"].contains(&element.name) {
            element.letters += text.chars().count() as u64;
        }
    }

    /// Whether its dashes are so short that a line of them takes the page forever.
    pub(super) fn has_dust(&self, width: u32, height: u32) -> bool {
        self.finest_dash.is_some_and(|dash| dash * MAX_DASHES < f64::from(width.max(height)))
    }

    fn see_dash(&mut self, property: &str, value: &str) {
        // A variable can carry it too.
        if property != "stroke-dasharray" && !property.starts_with("--") {
            return;
        }
        let numbers = value.split(|c: char| c.is_whitespace() || c == ',').map(|number| number.trim_end_matches(|c: char| c.is_ascii_alphabetic() || c == '%'));
        let length: f64 = numbers.filter_map(|number| number.parse::<f64>().ok()).filter(|number| number.is_finite()).sum();
        if length > 0.0 {
            self.finest_dash = Some(self.finest_dash.map_or(length, |finest| finest.min(length)));
        }
    }

    /// The text of a `<style>`, with its CSS escapes undone.
    pub(super) fn add_css(&mut self, css: &str) {
        self.has_css_points |= has_points(css);
        scan_css(css, |blocks, property, value| {
            self.takes_from_parent |= takes_from_parent(property, value);
            self.see_dash(property, value);
            let is_group = |block: &&String| {
                ["@media", "@supports", "@layer", "@container", "@scope", "@starting-style"].iter().any(|group| block.to_ascii_lowercase().starts_with(group))
            };
            let mut found = References::new();
            // An animation, or the first value of a variable: nobody can say where it is used.
            let is_elsewhere = blocks.iter().any(|block| block.starts_with('@') && !is_group(&block));
            add_references(&mut found, if is_elsewhere { For::Anything } else { purpose(property) }, value);
            if found.is_empty() {
                return;
            }
            let selector = blocks.iter().rev().find(|block| !block.starts_with('@')).filter(|_| !is_elsewhere);
            for key in selector.map_or_else(|| vec![Key::Any], |list| keys_of(list)) {
                self.rules.entry(key).or_default().extend(found.iter().cloned());
            }
        });
    }

    /// The number of elements that the whole drawing comes to.
    pub(super) fn count(&self) -> Result<u64> {
        if self.elements.is_empty() {
            return Ok(0);
        }
        if self.takes_from_parent {
            return Ok(u64::MAX);
        }
        let mut counter = Counter {
            drawing: self,
            totals: vec![Memo::New; self.elements.len()],
            paints: vec![None; self.elements.len()],
            rules: HashMap::new(),
            level: 0,
        };
        Ok(counter.total(0)?.elements)
    }

    fn find(&self, id: &str) -> Option<usize> {
        self.ids.get(id).or_else(|| self.ids.get(&percent_decoded(id))).copied()
    }
}

#[derive(Clone, Copy)]
enum Memo<T> {
    New,
    Open,
    Done(T),
}

struct Counter<'a> {
    drawing: &'a Drawing,
    totals: Vec<Memo<Total>>,
    paints: Vec<Option<Paint>>,
    /// By what `asks` wants of them.
    rules: HashMap<(&'a Key, bool), Memo<Paint>>,
    level: usize,
}

impl<'a> Counter<'a> {
    fn total(&mut self, at: usize) -> Result<Total> {
        match self.totals[at] {
            Memo::Done(total) => return Ok(total),
            Memo::Open => return Err(TooMuch::Cycle),
            Memo::New if self.level == MAX_LEVELS => return Err(TooMuch::Levels),
            Memo::New => self.totals[at] = Memo::Open,
        }
        self.level += 1;
        let drawing = self.drawing;
        let element = &drawing.elements[at];
        let is_shape = SHAPES.contains(&element.name);
        let points = match LINES.contains(&element.name) {
            true if drawing.has_css_points => u64::MAX,
            true => element.points.max(2),
            false => 0,
        };
        let own = match LINES.contains(&element.name) && drawing.has_css_points {
            true => CSS_PATH,
            false => 1 + element.points / POINTS_PER_ELEMENT + element.letters / LETTERS_PER_ELEMENT,
        };
        let mut total = Total { elements: own, shapes: u64::from(is_shape), points };
        for child in &element.children {
            let child = self.total(*child)?;
            total.elements = total.elements.saturating_add(child.elements);
            total.shapes = total.shapes.saturating_add(child.shapes);
            total.points = total.points.saturating_add(child.points);
        }
        let paint = self.paint(at)?;
        let mut add = |elements: u64, times: u64| total.elements = total.elements.saturating_add(elements.saturating_mul(times));
        add(paint.element, 1);
        add(paint.anything, points.max(1));
        if is_shape {
            add(paint.shape, 1);
            add(paint.point, points);
        }
        if let Some(target) = element.href.as_deref().and_then(|id| drawing.find(id)) {
            if ["use", "feImage", "pattern", "textPath"].contains(&element.name) {
                let copy = self.total(target)?;
                add(copy.elements, 1);
                if element.name == "use" {
                    // The copy inherits from here.
                    add(paint.shape, copy.shapes);
                    add(paint.point, copy.points);
                    add(paint.anything, copy.elements.saturating_add(copy.points));
                    total.shapes = total.shapes.saturating_add(copy.shapes);
                    total.points = total.points.saturating_add(copy.points);
                }
            }
        }
        self.level -= 1;
        self.totals[at] = Memo::Done(total);
        Ok(total)
    }

    /// What is drawn for this element: what it asks for itself, and what it inherits.
    fn paint(&mut self, at: usize) -> Result<Paint> {
        Ok(self.asks(at, true)?.and(self.passed_on(at)?))
    }

    /// What the elements inside inherit too. Not the clip, mask or filter: that may stand inside
    /// the element that uses it, and is then no part of itself.
    fn passed_on(&mut self, at: usize) -> Result<Paint> {
        if let Some(paint) = self.paints[at] {
            return Ok(paint);
        }
        let mut paint = self.asks(at, false)?;
        if let Some(parent) = self.drawing.elements[at].parent {
            paint = paint.and(self.passed_on(parent)?);
        }
        self.paints[at] = Some(paint);
        Ok(paint)
    }

    /// Its own attributes and rules: those for the element as a whole, or those that it passes on.
    fn asks(&mut self, at: usize, as_a_whole: bool) -> Result<Paint> {
        let drawing = self.drawing;
        let element = &drawing.elements[at];
        let mut paint = self.sum(&element.references, as_a_whole)?;
        for key in &element.keys {
            paint = paint.and(self.rule(key, as_a_whole)?);
        }
        Ok(paint)
    }

    fn rule(&mut self, key: &'a Key, as_a_whole: bool) -> Result<Paint> {
        let Some(references) = self.drawing.rules.get(key) else { return Ok(Paint::default()) };
        match self.rules.get(&(key, as_a_whole)) {
            Some(Memo::Done(paint)) => return Ok(*paint),
            Some(Memo::Open) => return Err(TooMuch::Cycle),
            _ => self.rules.insert((key, as_a_whole), Memo::Open),
        };
        let paint = self.sum(references, as_a_whole)?;
        self.rules.insert((key, as_a_whole), Memo::Done(paint));
        Ok(paint)
    }

    fn sum(&mut self, references: &References, as_a_whole: bool) -> Result<Paint> {
        let mut paint = Paint::default();
        for (purpose, id) in references {
            if matches!(purpose, For::Element) != as_a_whole {
                continue;
            }
            let Some(target) = self.drawing.find(id) else { continue };
            if !PAINTS.contains(&self.drawing.elements[target].name) {
                continue;
            }
            let elements = self.total(target)?.elements;
            paint = paint.and(match purpose {
                For::Element => Paint { element: elements, ..Default::default() },
                For::Shapes => Paint { shape: elements, ..Default::default() },
                For::Points => Paint { point: elements, ..Default::default() },
                For::Anything => Paint { anything: elements, ..Default::default() },
            });
        }
        Ok(paint)
    }
}

fn own_id(href: &str) -> Option<String> {
    href.trim().strip_prefix('#').map(str::to_string)
}

fn takes_from_parent(property: &str, value: &str) -> bool {
    let is_whole = property == "all" || ["mask", "clip-path", "filter"].iter().any(|name| property.contains(name));
    is_whole && value.to_ascii_lowercase().contains("inherit")
}

/// CSS has the geometry of a path in these, wherever it stands: `d`, or a variable for it.
fn has_points(css: &str) -> bool {
    let css = css.to_ascii_lowercase();
    css.contains("path(") || css.contains("shape(")
}

/// At least as many as the path has: every point takes a number, and closing it adds one.
fn points_in(path: &str) -> u64 {
    let mut count = 0;
    let (mut in_number, mut has_dot) = (false, false);
    for c in path.chars() {
        match c {
            '0'..='9' if in_number => {}
            '.' if in_number && !has_dot => has_dot = true,
            '0'..='9' | '.' => {
                count += 1;
                in_number = true;
                has_dot = c == '.';
            }
            _ => {
                count += u64::from(c.is_ascii_alphabetic());
                in_number = false;
            }
        }
    }
    count
}

/// Adds the id of every `url(#id)` in the value of a property.
fn add_references(references: &mut References, purpose: For, value: &str) {
    let lower = value.to_ascii_lowercase();
    for (at, found) in lower.match_indices("url(") {
        let inside = value[at + found.len()..].trim_start().trim_start_matches(['"', '\'']).trim_start();
        if let Some(id) = inside.strip_prefix('#').and_then(|rest| rest.split(['"', '\'', ')']).next()) {
            references.push((purpose, id.trim_end().to_string()));
        }
    }
}

fn percent_decoded(id: &str) -> String {
    let mut bytes = Vec::with_capacity(id.len());
    let mut rest = id.as_bytes();
    while let [first, after @ ..] = rest {
        let hex = |at: usize| after.get(at).and_then(|digit| char::from(*digit).to_digit(16));
        match (first, hex(0), hex(1)) {
            (b'%', Some(high), Some(low)) => {
                bytes.push((high * 16 + low) as u8);
                rest = &after[2..];
            }
            _ => {
                bytes.push(*first);
                rest = after;
            }
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Calls `found` for every declaration, with what stands before the braces around it, the outermost
/// first.
fn scan_css(css: &str, mut found: impl FnMut(&[String], &str, &str)) {
    let mut blocks: Vec<String> = Vec::new();
    let mut text = String::new();
    let mut quote = None;
    let mut brackets = 0_usize;
    let mut declare = |blocks: &[String], text: &mut String| {
        if let Some((property, value)) = text.split_once(':') {
            found(blocks, &property.trim().to_ascii_lowercase(), value);
        }
        text.clear();
    };
    let mut rest = css.chars().peekable();
    while let Some(c) = rest.next() {
        match c {
            _ if quote.is_some() => {
                if quote == Some(c) || c == '\n' {
                    quote = None;
                }
                text.push(c);
            }
            '/' if rest.peek() == Some(&'*') => {
                rest.next();
                let mut last = ' ';
                for c in rest.by_ref() {
                    if last == '*' && c == '/' {
                        break;
                    }
                    last = c;
                }
            }
            '{' if brackets == 0 => blocks.push(std::mem::take(&mut text).trim().to_string()),
            ';' if brackets == 0 => declare(&blocks, &mut text),
            '}' if brackets == 0 => {
                declare(&blocks, &mut text);
                blocks.pop();
            }
            _ => {
                match c {
                    '"' | '\'' => quote = Some(c),
                    '(' | '[' => brackets += 1,
                    ')' | ']' => brackets = brackets.saturating_sub(1),
                    _ => {}
                }
                text.push(c);
            }
        }
    }
    declare(&blocks, &mut text);
}

/// For each selector of a list, something that every element it finds has.
fn keys_of(selectors: &str) -> Vec<Key> {
    // Without what is in brackets: conditions that only narrow it down.
    let mut plain = String::new();
    let mut brackets = 0_usize;
    let mut quote = None;
    for c in selectors.chars() {
        match c {
            _ if quote.is_some() => quote = quote.filter(|quote| *quote != c),
            '"' | '\'' => quote = Some(c),
            '(' | '[' => brackets += 1,
            ')' | ']' => brackets = brackets.saturating_sub(1),
            _ if brackets == 0 => plain.push(c),
            _ => {}
        }
    }
    let is_name = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_') || !c.is_ascii();
    plain
        .split(',')
        .map(|selector| {
            let last = selector.trim_end().rsplit(|c: char| c.is_whitespace() || matches!(c, '>' | '+' | '~')).next().unwrap_or("");
            let after = |sign: char| last.split_once(sign).map(|(_, rest)| rest.split(|c| !is_name(c)).next().unwrap_or("").to_string());
            // A name of a namespace, the selector around this one, and all that is not known here.
            if last.contains(|c: char| !is_name(c) && !matches!(c, '.' | '#' | ':')) {
                return Key::Any;
            }
            let last_name = last.split(['.', '#', ':']).next().unwrap_or("");
            match (after('#'), after('.')) {
                (Some(id), _) => Key::Id(id),
                (_, Some(class)) => Key::Class(class),
                _ if last_name.is_empty() => Key::Any,
                _ => Key::Name(last_name.into()),
            }
        })
        .collect()
}
