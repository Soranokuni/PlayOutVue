/** The page without its scripts and styles: what they hold is not markup. */
export function markupOnly(html: string): string {
    let out = html;
    for (const tag of ['script', 'style']) {
        for (let start = out.indexOf(`<${tag}`); start >= 0; start = out.indexOf(`<${tag}`, start)) {
            const end = out.indexOf(`</${tag}>`, start);
            out = out.slice(0, start) + (end < 0 ? '' : out.slice(end + tag.length + 3));
        }
    }
    return out;
}

/** What is in the inline scripts. A `<script>` inside one of them is text. */
export function inlineScripts(html: string): string[] {
    const found: string[] = [];
    for (let start = html.indexOf('<script>'); start >= 0; ) {
        const end = html.indexOf('</script>', start);
        found.push(html.slice(start + '<script>'.length, end));
        start = html.indexOf('<script>', end);
    }
    return found;
}
