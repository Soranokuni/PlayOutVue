    // =========================================================================
    // SOTA UNIFIED MASTER PRESET & SHOW TAG ENGINE (PURE WHITE STENCILS)
    // =========================================================================
    const SHOW_TAG_PRESETS = {
      live: {
        id: 'live',
        label: 'LIVE',
        iconSvg: '<span class="station-live-dot"></span>',
        isLive: true
      },
      movie: {
        id: 'movie',
        label: 'MOVIE TIME',
        iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><linearGradient id="wmov-body" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#334155" /><stop offset="100%" stop-color="#0f172a" /></linearGradient><filter id="wmov-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wmov-sh)"><rect x="2.5" y="8.5" width="17" height="10.5" rx="1.6" fill="url(#wmov-body)" stroke="#ffffff" stroke-width="0.9" /><line x1="5.5" y1="12.5" x2="16.5" y2="12.5" stroke="#ffffff" stroke-width="0.8" opacity="0.8" /><line x1="5.5" y1="15.5" x2="13.5" y2="15.5" stroke="#ffffff" stroke-width="0.8" opacity="0.8" /><path d="M2.8 7 L18.5 4.2 L18 7.5 L2.5 8.5 Z" fill="#ffffff" stroke="#0f172a" stroke-width="0.5" /><circle cx="3.5" cy="7.8" r="1" fill="#0f172a" /></g></svg>`
      },
      documentary: {
        id: 'documentary',
        label: 'DOCUMENTARY',
        iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><filter id="wdoc-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wdoc-sh)"><circle cx="11" cy="11" r="8" fill="none" stroke="#ffffff" stroke-width="1.2" /><ellipse cx="11" cy="11" rx="8" ry="3.2" fill="none" stroke="#ffffff" stroke-width="0.8" /><ellipse cx="11" cy="11" rx="3.2" ry="8" fill="none" stroke="#ffffff" stroke-width="0.8" /><line x1="3" y1="11" x2="19" y2="11" stroke="#ffffff" stroke-width="0.9" /><circle cx="8" cy="7.5" r="1.2" fill="#ffffff" /></g></svg>`
      },
      telemarketing: {
        id: 'telemarketing',
        label: 'TELEMARKETING',
        iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><linearGradient id="wtp-grad" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#f8fafc" /><stop offset="60%" stop-color="#e2e8f0" /><stop offset="100%" stop-color="#cbd5e1" /></linearGradient><filter id="wtp-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wtp-sh)"><path d="M18.5 11.5 L12.5 17.5 L3.5 8.5 V3.5 H8.5 L18.5 11.5 Z" fill="none" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round" /><circle cx="6.5" cy="6.5" r="1.3" fill="#ffffff" /><line x1="10.5" y1="10.5" x2="14.5" y2="14.5" stroke="#ffffff" stroke-width="1" stroke-linecap="round" /><circle cx="11.5" cy="13.5" r="0.8" fill="#ffffff" /><circle cx="13.5" cy="11.5" r="0.8" fill="#ffffff" /></g></svg>`
      },
      show: {
        id: 'show',
        label: 'SERIES',
        iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><filter id="wshow-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wshow-sh)"><rect x="5.5" y="3.5" width="12.5" height="9.5" rx="1.4" fill="none" stroke="#cbd5e1" stroke-width="0.8" opacity="0.8" /><rect x="2.5" y="7" width="13.5" height="10.5" rx="1.6" fill="none" stroke="#ffffff" stroke-width="1.2" /><polygon points="7,10 11.5,12.2 7,14.5" fill="#ffffff" /></g></svg>`
      },
      news: {
        id: 'news',
        label: 'NEWS',
        iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><filter id="wnews-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wnews-sh)"><path d="M11 5.5 L6.5 18.5 H15.5 L11 5.5 Z" fill="none" stroke="#ffffff" stroke-width="1.1" /><line x1="8.5" y1="12" x2="13.5" y2="12" stroke="#ffffff" stroke-width="0.9" /><circle cx="11" cy="4.8" r="1.8" fill="#ffffff" /><path d="M7.5 3 A5 5 0 0 1 14.5 3" fill="none" stroke="#ffffff" stroke-width="1" stroke-linecap="round" /><path d="M5.5 1 A7.5 7.5 0 0 1 16.5 1" fill="none" stroke="#ffffff" stroke-width="0.9" stroke-linecap="round" opacity="0.75" /></g></svg>`
      }
    };

    // PlayOut's newer content types. Their text is editable like the rest.
    SHOW_TAG_PRESETS.kids = { id: 'kids', label: 'KID LAND', iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><filter id="wkids-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wkids-sh)"><path d="M11 3.2 L13.3 7.9 L18.4 8.6 L14.7 12.2 L15.6 17.3 L11 14.9 L6.4 17.3 L7.3 12.2 L3.6 8.6 L8.7 7.9 Z" fill="none" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round" /><circle cx="11" cy="11" r="1.3" fill="#ffffff" /></g></svg>` };
    SHOW_TAG_PRESETS.spot = { id: 'spot', label: 'SPOT', iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><filter id="wspot-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wspot-sh)"><path d="M3.5 9 V13 H6.5 L14 17 V5 L6.5 9 Z" fill="none" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round" /><path d="M16.5 8 A4 4 0 0 1 16.5 14" fill="none" stroke="#ffffff" stroke-width="1.1" stroke-linecap="round" /><line x1="6.5" y1="13" x2="7.5" y2="17.5" stroke="#ffffff" stroke-width="1.1" stroke-linecap="round" /></g></svg>` };
    SHOW_TAG_PRESETS.promo = { id: 'promo', label: 'COMING UP', iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><filter id="wpromo-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wpromo-sh)"><circle cx="11" cy="11" r="7.8" fill="none" stroke="#ffffff" stroke-width="1.2" /><polygon points="9,7.3 15,11 9,14.7" fill="#ffffff" /></g></svg>` };
    SHOW_TAG_PRESETS.jingle = { id: 'jingle', label: 'JINGLE', iconSvg: `<svg class="show-tag-svg" width="18" height="18" viewBox="0 0 22 22" shape-rendering="geometricPrecision"><defs><filter id="wjingle-sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0.6" dy="1" stdDeviation="0.5" flood-color="#000000" flood-opacity="0.9" /></filter></defs><g filter="url(#wjingle-sh)"><path d="M8.5 15.5 V5.5 L17 3.8 V13.8" fill="none" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round" /><circle cx="6.6" cy="15.6" r="2" fill="#ffffff" /><circle cx="15.1" cy="13.9" r="2" fill="#ffffff" /></g></svg>` };

    /**
     * Whether each type's tag goes on air by default. Ads, promos and idents
     * run clean unless the operator switches them on in the Show tags panel;
     * telemarketing keeps its tag, as it always has.
     */
    const SHOW_TAG_DEFAULT_ENABLED = {
      live: true, movie: true, documentary: true, telemarketing: true, show: true, news: true,
      kids: true, spot: false, promo: false, jingle: false
    };

    // =========================================================================
    // SHOW TAG CONTENT ACTIVATION & REAL-TIME INPUT HANDLERS
    // =========================================================================
    function applyShowTagPreset(tagKey, explicitText) { activateShowTag(tagKey, explicitText); }

    function activateShowTag(tagKey, explicitText) {
      currentShowTag = tagKey;

      document.querySelectorAll('.show-tag-row').forEach(row => {
        row.classList.toggle('active', row.id === ('row-tag-' + tagKey));
      });

      const selIcon = document.getElementById('sel-active-tag-icon');
      const txtActive = document.getElementById('txt-active-tagline');
      const txtLogoSub = document.getElementById('txt-logo-subtitle');

      if (tagKey === 'none') {
        if (selIcon) selIcon.value = 'none';
        if (txtActive) txtActive.value = '';
        if (txtLogoSub) txtLogoSub.value = '';
        renderStationSubtitle('none', '');
        recordAction('TAG', 'Set clean Station ID (no subtitle)');
        return;
      }

      const preset = SHOW_TAG_PRESETS[tagKey];
      let text = (explicitText !== undefined && explicitText !== null && explicitText !== '')
        ? toGreekUpper(explicitText)
        : '';
      if (!text) {
        const input = document.getElementById('txt-tag-' + tagKey);
        text = (input && typeof input.value === 'string' && input.value.trim())
          ? toGreekUpper(input.value)
          : (preset ? toGreekUpper(preset.label) : toGreekUpper(tagKey));
      }

      if (selIcon) selIcon.value = tagKey;
      if (txtActive) txtActive.value = text;
      if (txtLogoSub) txtLogoSub.value = text;

      renderStationSubtitle(tagKey, text);
      recordAction('TAG', `Activated on-air show tag: ${text}`);
    }
