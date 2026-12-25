    // =========================================================================
    // THE FOUR LOOKS OF THE GRAPHICS BAR, AT 1920x1080
    // The page overlay.html and the pictures of the bar both draw with this file:
    // the rules for the texts are here and nowhere else. Text is only ever text.
    // =========================================================================
    const OVERLAY_LOOKS = {
      lower_third: { look: 'title', color: '#702177' },
      next_up: { look: 'title', color: '#075985', subtitleFirst: true },
      breaking: { look: 'band', color: '#b91c1c' },
    };
    /** What every other kind of the corner layer looks like. */
    const OVERLAY_CORNER = { look: 'corner', color: '#0f766e' };
    const OVERLAY_CORNER_KINDS = ['overlay', 'clock', 'countdown', 'tag', 'scene'];

    /** A text that does not fit gets smaller down to this part of its size; after that it ends in "...". */
    const OVERLAY_SMALLEST = 0.6;

    const OVERLAY_SHADOW = '0 7.7px 30.7px rgba(0, 0, 0, 0.35)';
    const OVERLAY_FONT = "'Inter', -apple-system, 'Segoe UI', sans-serif";

    /**
     * The strips of the picture that belong to the rating badge and its texts, from the look on
     * air. The badge is a legal requirement: whatever a look does, no graphic is drawn there. The
     * limits are those of core/schema.js. The logo is always further left than the widest corner
     * graphic; `logo` is where it ends downwards, for a title that is above a badge at the bottom.
     */
    function overlayStrips(look) {
      const from = look && typeof look === 'object' ? look : {};
      const within = (value, min, max, usual) => {
        const n = value === null || value === '' ? NaN : Number(value);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : usual;
      };
      // The texts are 62 px high with the line under them.
      const badge = within(from.topOffsetPx, 20, 160, 60)
        + Math.max(62, within(from.badgeSizePx, 36, 100, 54))
        + Math.abs(within(from.textOffsetYPx, -30, 30, 0));
      const logo = within(from.logoTopPx, 10, 400, 60) + within(from.logoSize, 40, 180, 95);
      // Both sides have a shadow, and the one of a graphic falls downwards.
      return String(from.anchorPosition).startsWith('bottom') ? { top: 0, bottom: badge + 56, logo } : { top: badge + 36, bottom: 0, logo };
    }

    /** What the data says, cleaned. `null` when there is nothing to show. */
    export function readOverlay(data) {
      let from = data;
      if (typeof data === 'string') {
        try { from = JSON.parse(data); } catch (e) { return null; }
      }
      if (!from || typeof from !== 'object') return null;
      const kind = String(from.kind);
      const style = Object.hasOwn(OVERLAY_LOOKS, kind) ? OVERLAY_LOOKS[kind] : OVERLAY_CORNER_KINDS.includes(kind) ? OVERLAY_CORNER : null;
      const text = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim() : '');
      const title = text(from.title);
      const subtitle = text(from.subtitle);
      if (!style || !(title || subtitle)) return null;
      const color = /^#[0-9a-f]{6}$/i.test(from.color) ? from.color.toLowerCase() : style.color;
      return { look: style.look, subtitleFirst: !!style.subtitleFirst, title, subtitle, color, strips: overlayStrips(from.look) };
    }

    /**
     * Draws what `readOverlay` returned at the end of `host`, a box of 1920x1080 that is in the
     * document: the texts are measured. The font has to be there already.
     */
    export function drawOverlay(host, overlay) {
      const { look, title, subtitle, color, strips } = overlay;
      const make = (parent, style, tag = 'div') => {
        const el = host.ownerDocument.createElement(tag);
        Object.assign(el.style, { boxSizing: 'border-box', margin: '0' }, style);
        parent.append(el);
        return el;
      };
      const texts = [];
      /** One line. The box keeps its height when the text gets smaller. */
      const write = (parent, text, size, style) => {
        if (!text) return;
        const el = make(parent, {
          fontSize: `${size}px`, lineHeight: `${size * 1.15}px`, fontStyle: 'normal',
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', ...style,
        });
        el.textContent = text;
        texts.push([el, size]);
      };
      // The colour, and 40 % black over it at the far end.
      const fill = { background: `linear-gradient(120deg, rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.4)), ${color}`, boxShadow: OVERLAY_SHADOW };
      const box = make(host, { position: 'absolute', color: '#ffffff', fontFamily: OVERLAY_FONT });
      /** Smaller, but only when the look has the badge at the bottom and the logo half way down. */
      const keepBelowLogo = (height) => {
        const scale = (1080 - parseFloat(box.style.bottom) - strips.logo - 60) / height;
        if (scale < 1) Object.assign(box.style, { transformOrigin: 'left bottom', transform: `scale(${scale})` });
        return Math.min(1, scale);
      };

      if (look === 'band') {
        Object.assign(box.style, fill, { left: '0', bottom: `${Math.max(97, strips.bottom)}px`, height: '141px', display: 'flex' });
        box.style.width = `${1920 / keepBelowLogo(141)}px`;
        const cell = { display: 'flex', alignItems: 'center', padding: '0 42px', minWidth: '0' };
        if (subtitle) write(make(box, { ...cell, flex: 'none', maxWidth: '620px', background: '#ffffff', color }), subtitle, 61.4, { fontWeight: '800', letterSpacing: '0.04em' });
        if (title) write(make(box, { ...cell, flex: '1' }), title, 69, { fontWeight: '700' });
      } else if (look === 'title') {
        Object.assign(box.style, fill, {
          left: '115px', bottom: `${Math.max(119, strips.bottom)}px`, maxWidth: '1536px',
          padding: '29px 58px 29px 38px', borderLeft: '15px solid #ffffff', borderRadius: '0 19px 19px 0', backgroundClip: 'padding-box',
        });
        keepBelowLogo(226);
        const lines = [() => write(box, title, 88, { fontWeight: '700' }), () => write(box, subtitle, 57.6, { fontWeight: '400', opacity: '0.88' })];
        if (overlay.subtitleFirst) lines.reverse();
        lines.forEach((line) => line());
      } else {
        Object.assign(box.style, fill, {
          right: '86px', top: `${Math.max(76, strips.top)}px`, maxWidth: '580px',
          padding: '19px 35px', borderRadius: '19px', textAlign: 'right',
        });
        write(box, title, 59.5, { fontWeight: '700', letterSpacing: '0.04em' });
        write(box, subtitle, 44.2, { fontWeight: '400', opacity: '0.85' });
      }

      const room = texts.map(([el]) => [el.clientWidth, el.scrollWidth]);
      texts.forEach(([el, size], i) => {
        const [has, needs] = room[i];
        if (needs > has) el.style.fontSize = `${Math.max(size * OVERLAY_SMALLEST, Math.floor(size * (has - 1) / needs * 10) / 10)}px`;
      });
      return box;
    }
