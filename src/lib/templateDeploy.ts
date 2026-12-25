/** What a deploy left alone: files that were there already, and files it could not write. */
export function splitSkippedTemplates(skipped: string[]): { existing: string[]; failed: string[] } {
    const failed = skipped.filter((entry) => entry.includes(' (Failed'));
    return { existing: skipped.filter((entry) => !failed.includes(entry)), failed };
}
