// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import casparLayers from '../casparLayers.json';
import { drawPreview, graphicLayerOf, isSamePlace, overlayPreview } from '../graphicsAir';

describe('the graphics of the bar', () => {
    it('go to a layer by their kind, and what the bar does not take goes to none', () => {
        const kinds = ['logo', 'station_id', 'crawl', 'lower_third', 'next_up', 'breaking', 'countdown', 'clock', 'tag', 'scene', 'overlay'];
        const { titles, breaking, corner } = casparLayers;
        expect(kinds.map(graphicLayerOf)).toEqual([null, null, null, titles, titles, breaking, corner, corner, corner, corner, corner]);
        expect([titles, breaking, corner]).toEqual([36, 37, 38]);
        expect(graphicLayerOf('toString')).toBeNull();
    });

    it('share a place when they are titles or breaking news, and the corner is a place of its own', () => {
        expect([isSamePlace(36, 37), isSamePlace(37, 36), isSamePlace(38, 38)]).toEqual([true, true, true]);
        expect([isSamePlace(36, 38), isSamePlace(38, 37)]).toEqual([false, false]);
    });

    it('draw a picture with the code of the page: text stays text, and nothing is drawn without any', () => {
        const host = document.createElement('div');
        const draw = (kind: string, data: Record<string, unknown>) => drawPreview(host, overlayPreview(kind, data, { color: '#702177' }));
        expect(draw('lower_third', { title: '<b>Μαρία</b>', subtitle: 'Παρουσίαση' })).toBe(true);
        expect(draw('next_up', { title: '<b>Μαρία</b>', subtitle: 'Στη συνέχεια' })).toBe(true);
        // The second took the place of the first, with the small line above.
        expect([...host.children].map((box) => [...box.children].map((line) => line.textContent))).toEqual([['Στη συνέχεια', '<b>Μαρία</b>']]);
        expect(host.querySelector('b')).toBeNull();
        expect(draw('next_up', { title: 7 })).toBe(false);
        expect(host.childElementCount).toBe(0);
        expect(draw('logo', { title: 'x' })).toBe(false);
    });

    it('stand lower in the corner when the look has a larger badge', () => {
        const topWith = (look?: object) => {
            const host = document.createElement('div');
            drawPreview(host, overlayPreview('overlay', { title: 'x' }, {}, look));
            return parseFloat((host.firstElementChild as HTMLElement).style.top);
        };
        expect(topWith({ topOffsetPx: 160, badgeSizePx: 100 })).toBeGreaterThan(topWith());
        expect(topWith({ topOffsetPx: 60, badgeSizePx: 54, anchorPosition: 'top-right' })).toBe(topWith());
    });
});
