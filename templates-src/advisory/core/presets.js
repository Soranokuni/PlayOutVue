    let BAKED_DEFAULT_PRESET = null; // @generated from advisory_default_preset.json

    const MASTER_STANDARD_PRESETS = {
      'default': {
        id: 'default',
        name: 'Sitia HD Standard (Default)',
        wordmark: 'SITIA',
        subtitle: 'HD',
        showTag: 'none',
        tagTexts: { live: 'LIVE', movie: 'MOVIE TIME', documentary: 'DOCUMENTARY', telemarketing: 'TELEMARKETING', show: 'SERIES', news: 'NEWS', kids: 'KID LAND', spot: 'SPOT', promo: 'COMING UP', jingle: 'JINGLE' },
        logoSize: 88,
        logoRadius: 54,
        logoExtrusion: 'convex',
        logoBase: '#702177',
        logoGrad: '#46104c',
        logoSpecular: '#f0f5fc',
        logoShadow: '#18031d',
        logoFont: 'system',
        logoShape: 'squircle',
        ratingCutout: 'frosted',
        ratingShape: 'squircle',
        badgeShape: 'squircle',
        ratingSize: 48,
        ratingFontSize: 24,
        ratingFont: 'system',
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
        rating: '16',
        warnings: ['violence', 'drugs'],
        tp: false,
        theme: 'frosted',
        hold_time: 30.0,
        warning_hold_time: 30.0,
        orientation: 'default',
        displayMode: 'combo'
      }
    };

    /**
     * Loads a preset: the baked one when the page opens, and any the studio picks.
     *
     * Everything visual goes through applyStylingVariables, which is also the
     * on-air entry point, so the studio and the transmission cannot disagree
     * about what a preset restores. What is left here is the studio-only part:
     * the rating buttons, and animating the show tag in rather than just
     * setting its state.
     */
    function applyPresetPackage(p) {
      if (!p) return;
      beginDeferredRender();
      try {
        applyStylingVariables(p);

        if (p.rating) setStudioRating(p.rating);

        // The show tag animates on entry; applyStylingVariables deliberately
        // suppresses the subtitle render so this is the one that runs.
        const tagKey = stateGet('tag.key');
        const tagLine = stateGet('tag.active') || stateGet('wordmark.subtitle');
        if (tagKey && tagKey !== 'none') {
          activateShowTag(tagKey, tagLine);
        } else if (tagLine) {
          const txtActive = document.getElementById('txt-active-tagline');
          if (txtActive) txtActive.value = tagLine;
          renderStationSubtitle('none', tagLine);
        } else {
          activateShowTag('none');
        }
      } finally {
        pendingTimelineBuild = true;
        pendingTimelineReplay = true;
        endDeferredRender();
      }
    }
