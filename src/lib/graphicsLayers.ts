import { LOGO_LAYER, splitGraphicsData, type LogoCgData } from './advisoryPayload';
import casparLayers from './casparLayers.json';

/**
 * Which page draws what on the graphics layers. All decisions are here, without
 * the engine; `services/caspar.ts` keeps the state and sends the commands.
 *
 * - `split`: layer 30 has our page `playout/logo` (station logo and show tag),
 *   layer 32 has `playout/advisory` with the badge and its texts, told by
 *   `logo_layer` in every payload to leave the logo out.
 * - `combined`: layer 32 draws everything, as up to 3.x. With older files in the
 *   template folder of the engine, with an older page still loaded there, and
 *   with a template of the station's own.
 */
export type GraphicsMode = 'split' | 'combined';

export const LOGO_TEMPLATE = 'playout/logo';
export const ADVISORY_TEMPLATE = 'playout/advisory';

/** The item that stands for "nothing but the logo": STOP, the fillers, an idle channel. */
export const IDLE_ITEM_ID = 'idle_station_logo';

/** Answer of `caspar_graphics_templates`: the pages the engine would load now. */
export interface GraphicsTemplates {
    split: boolean;
    reason: string;
}

/** How a page would be loaded now. `null`: nobody could say (an older binary, no engine). */
export function graphicsModeFor(advisoryTemplate: string, files: GraphicsTemplates | null | undefined): { mode: GraphicsMode; reason: string } {
    if (advisoryTemplate !== ADVISORY_TEMPLATE) return { mode: 'combined', reason: `the template of the settings is ${advisoryTemplate}` };
    if (!files) return { mode: 'combined', reason: 'the templates of the engine are not known' };
    return { mode: files.split ? 'split' : 'combined', reason: files.reason };
}

/**
 * What a page does not draw while the source of the Live button is on air: the badge with its texts, and
 * the show tag next to the logo. Any page has these parts, also one of 3.x or from the Studio. The rule
 * outlives each update. The tag keeps the room it had, whatever the rows that cut in under it bring: with
 * the tag on its left the logo would move.
 */
export const underLiveRule = (isSeen: boolean) => `(function(d){var s=d.getElementById('under-live')||d.head.appendChild(d.createElement('style')),t=d.getElementById('station-subtitle-tag');s.id='under-live';s.textContent=${isSeen ? "''" : "'#advisory-stage,#station-subtitle-tag{opacity:0!important}#station-subtitle-tag{flex:none;width:'+(t?getComputedStyle(t).width:'auto')+'!important}'"}})(document)`;

/**
 * What plays on one layer, from the answer to `INFO 1-<layer>`. CasparCG 2.5 answers with the
 * whole channel, whatever layer was asked: without this the lowest layer that plays would be
 * taken for each of them. An answer about one layer only is returned as it is, and one that was
 * cut off before the layer came says nothing about it.
 */
export function layerAnswer(response: string, layer: number): string {
    const text = String(response || '');
    if (!/<channel>/i.test(text)) return text;
    const own = new RegExp(`<layer_${layer}>([\\s\\S]*?)</layer_${layer}>`, 'i').exec(text)?.[1] ?? '';
    // A layer that is empty has no part of its own, or only the events of its last clip.
    const found = /<foreground>[\s\S]*?<\/foreground>/i.exec(own)?.[0];
    if (found) return found;
    return /<\/channel>/i.test(text) ? '<foreground><producer>empty</producer></foreground>' : '';
}

/** `INFO 1-30`: an HTML page that is ours. Any other producer there is somebody else's logo. */
export function isLogoPage(info: string): boolean {
    const text = String(info || '');
    const section = /<foreground>([\s\S]*?)<\/foreground>/i.exec(text)?.[1] ?? text;
    if (!/<producer>[^<]*html/i.test(section) && !/<type>[^<]*html/i.test(section)) return false;
    return /<(path|filename|file|url)>[^<]*playout(?:[\\/]|%5c|%2f)logo\.html/i.test(section);
}

export type Occupancy = 'present' | 'empty' | 'unknown';

export interface PagesFound {
    mode: GraphicsMode;
    logoLoaded: boolean;
    badgeLoaded: boolean;
}

/**
 * What is loaded after a (re)connect. The mode here says how the pages that run
 * must be spoken to; with none of them the templates decide, at the first `CG ADD`.
 */
export function pagesAfterConnect(
    known: PagesFound,
    found: { badge: Occupancy; logo: Occupancy; logoIsOurs: boolean },
    freshEngine: boolean,
): PagesFound {
    const loaded = (occupancy: Occupancy, before: boolean) => (occupancy === 'unknown' ? before && !freshEngine : occupancy === 'present');
    const badgeLoaded = loaded(found.badge, known.badgeLoaded);
    const logoLoaded = loaded(found.logo, known.logoLoaded) && (found.logo === 'unknown' || found.logoIsOurs);
    if (logoLoaded) return { mode: 'split', logoLoaded, badgeLoaded };
    // The page on 32 is the only one: whatever its age, it draws the logo too.
    return { mode: badgeLoaded ? 'combined' : known.mode, logoLoaded, badgeLoaded };
}

export type OnairAction =
    | { kind: 'command'; cmd: string }
    | { kind: 'cgAdd'; layer: number; template: string; play: boolean; data: unknown }
    | { kind: 'cgUpdate'; layer: number; data: unknown };

/** What one page gets. */
export interface PageDraw {
    page: 'logo' | 'badge';
    layer: number;
    template: string;
    data: unknown;
}

/**
 * What an item sends to which page, the lowest layer first. `row` is the tag of
 * the row that is on air: the badge page then leaves the texts of the same row
 * running. The button that shows the advisory again sends none.
 */
export function pageDraws<T extends LogoCgData>(
    mode: GraphicsMode,
    data: T,
    advisoryTemplate: string,
    row?: string,
): PageDraw[] {
    if (mode === 'combined') return [{ page: 'badge', layer: casparLayers.explanation, template: advisoryTemplate, data }];
    const { logo, badge } = splitGraphicsData(data);
    return [
        { page: 'logo', layer: LOGO_LAYER, template: LOGO_TEMPLATE, data: logo },
        { page: 'badge', layer: casparLayers.explanation, template: advisoryTemplate, data: row ? { ...badge, row } : badge },
    ];
}

/**
 * The graphics of a row as `ONAIR` lines. All of them run on its first frame, so
 * the show tag and the badge start together. A page that is not there is loaded.
 */
export function rowGraphicsActions(
    channel: number,
    draws: PageDraw[],
    loaded: { logo: boolean; badge: boolean },
): { actions: OnairAction[]; addsLogo: boolean; addsBadge: boolean; clearsLogo: boolean } {
    const clear = (layer: number): OnairAction => ({ kind: 'command', cmd: `CLEAR ${channel}-${layer}` });
    const actions = [clear(casparLayers.rating), clear(casparLayers.tp)];
    // One page draws everything, and our logo page is still there: never two logos.
    const clearsLogo = loaded.logo && !draws.some((draw) => draw.page === 'logo');
    if (clearsLogo) actions.push(clear(LOGO_LAYER));
    for (const { page, layer, template, data } of draws) {
        if (loaded[page]) actions.push({ kind: 'cgUpdate', layer, data });
        else actions.push(clear(layer), { kind: 'cgAdd', layer, template, play: true, data });
    }
    const adds = (page: PageDraw['page']) => !loaded[page] && draws.some((draw) => draw.page === page);
    return { actions, addsLogo: adds('logo'), addsBadge: adds('badge'), clearsLogo };
}
