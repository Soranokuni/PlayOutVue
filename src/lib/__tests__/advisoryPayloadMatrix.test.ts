import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { allRows, frozen, frozenPayload, livePayload, rowName } from '../../../tests/graphics/cases'

/** The data of the advisory graphics for every row the menu can make, against the day the look was approved. */
describe('advisory data for every rating, warning, ΤΠ and tag', () => {
    it('is what was approved', () => {
        const rows = allRows()
        expect(rows).toHaveLength(3872)
        for (const row of rows) expect(livePayload(row, frozen.styling), rowName(row)).toEqual(frozenPayload(row))
    })

    // The graphics tests share these files with the reference, so a changed font would pass them unseen.
    it('is drawn with the approved fonts', () => {
        const folder = path.resolve(__dirname, '../../../public/templates/playout/fonts')
        const hash = createHash('sha256')
        for (const name of readdirSync(folder).sort()) hash.update(name).update(readFileSync(path.join(folder, name)))
        expect(hash.digest('hex')).toBe(frozen.fonts)
    })
})
