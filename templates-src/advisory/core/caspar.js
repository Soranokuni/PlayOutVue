    // =========================================================================
    // CASPARCG AMCP RUNTIME CONTRACT (LAYER 32, AND 30 FOR THE LOGO)
    // =========================================================================
    window.play = function() {
      if (isWaitingForData()) {
        showLogoWithoutData();
        return;
      }
      // CG ADD calls update(), which starts the timeline, and then this. The
      // badge may have begun to come in by now: it does not begin again.
      const isComingIn = startedByUpdate && !!masterTL && !masterTL.paused() && masterTL.time() < 1;
      if (masterTL && !isComingIn) masterTL.play(0);
      startedByUpdate = false;
    };

    let startedByUpdate = false;

    window.stop = function() {
      if (masterTL) masterTL.pause();
      // The page of the logo has no advisory stage: there the logo leaves.
      gsap.to(document.getElementById('advisory-stage') || '#station-logo-stage', {
        opacity: 0,
        scale: 0.85,
        duration: 0.4,
        ease: 'power2.in',
        onComplete: () => {
          if (masterTL) masterTL.kill();
        }
      });
    };

    /**
     * In the engine nothing shows before the data of the first row
     * (onair/mode.js): until then the page has the look of the last deploy and
     * the rating of the Studio, which is nobody's row.
     */
    function isWaitingForData() {
      return document.documentElement.classList.contains('waiting');
    }

    function showPage() {
      if (logoWithoutData) logoWithoutData.kill();
      logoWithoutData = null;
      document.documentElement.classList.remove('waiting');
    }

    /** How long a page that was told to play waits for data it can read. */
    const DATA_WAIT_SEC = 1;
    let logoWithoutData = null;

    /** Without data the logo comes with the look of the last deploy, and no badge and no tag. */
    function showLogoWithoutData() {
      if (logoWithoutData) return;
      logoWithoutData = gsap.delayedCall(DATA_WAIT_SEC, function () {
        const last = BAKED_DEFAULT_PRESET || {};
        window.update({ rating: 'none', show_tag: 'none', logo_layer: logoIsElsewhere ? 30 : null, customLogoImage: last.customLogoImage });
      });
    }

    /** The data of an update as an object, or null when it cannot be read. */
    function readData(data) {
      let parsed = data;
      if (typeof data === 'string') {
        try { parsed = JSON.parse(data); } catch(e) { return null; }
      }
      return parsed && typeof parsed === 'object' ? parsed : null;
    }

    /** Whether it says enough for a first picture: the page of the logo is sent no rating. */
    function isWholeRow(parsed) {
      return !!parsed && (document.getElementById('advisory-stage') ? parsed.rating : parsed.show_tag) !== undefined;
    }

    // Counters for the on-air guard test (advisoryOnAir.test.ts). Only ever
    // created by a harness that sets window.__cgDebug = { ... } before load;
    // nothing in the template turns it on.
    window.update = function(data) {
      const parsed = readData(data);
      if (!isWaitingForData()) {
        // What is on air stays: without a rating or a layer nothing here can be decided.
        if (!parsed && document.documentElement.classList.contains('on-air')) {
          console.warn('[advisory] data that cannot be read');
          return;
        }
      } else if (!isWholeRow(parsed)) {
        console.warn('[advisory] the first data cannot be read');
        // Even so it may say who has the logo: never two of them.
        logoIsElsewhere = /logo_layer\W+30\b/.test(String(data)) && !!document.getElementById('advisory-stage');
        showLogoWithoutData();
        return;
      }
      if (parsed && parsed.logo_only && !isWaitingForData()) {
        // Another logo was chosen. The row may have changed since, so nothing else of this is read.
        // A page that has shown nothing yet takes all of it.
        if (!logoIsElsewhere) setStationLogo(parsed);
        return;
      }
      let goesOn = false;
      beginDeferredRender();
      try {
        goesOn = updateOnAir(data);
      } finally {
        // Flush whatever the helpers asked for as exactly one build.
        pendingTimelineBuild = !goesOn;
        endDeferredRender();
        showPage();
      }
      if (window.__cgDebug) window.__cgDebug.updates++;
      if (!goesOn) {
        startedByUpdate = false;
        window.play();
        startedByUpdate = true;
      }
    };

    /** The data of the last update that had a `row`, without what only the logo and the tag need. */
    let lastRowData = '';

    /**
     * Whether this is the row that is on screen, sent again with nothing new for
     * the badge and its texts while they are still moving through their holds.
     * PlayOut sends `row` with what it repeats to be safe; the button that shows
     * the advisory again sends none.
     */
    function isSameRowAgain(parsed) {
      const { is_live, show_tag, content_type, subtitle, customLogoSvg, customLogoImage, customLogoKeep, ...rest } = parsed;
      // The settings name the logo here too, on every page.
      if (rest.styling) rest.styling = Object.assign({}, rest.styling, { customLogoSvgPath: '', customLogoImage: '' });
      const rowData = parsed.row ? JSON.stringify(rest) : '';
      const same = rowData !== '' && rowData === lastRowData;
      lastRowData = rowData;
      return same && !!masterTL && !masterTL.paused() && masterTL.totalProgress() < 1;
    }

    /** @returns whether the timeline that runs is still the right one. */
    function updateOnAir(data) {
      document.documentElement.classList.add('on-air');
      document.body.classList.add('on-air');
      document.documentElement.classList.remove('studio-mode');
      document.body.classList.remove('studio-mode');
      let parsed = data;
      if (typeof data === 'string') {
        try { parsed = JSON.parse(data); } catch(e) { parsed = {}; }
      }
      if (parsed) {
        // Before anything is measured: a hidden logo has no size.
        logoIsElsewhere = Number(parsed.logo_layer) === 30 && !!document.getElementById('advisory-stage');
        if (parsed.show_station_logo !== undefined) currentConfig.show_station_logo = !!parsed.show_station_logo;
        showLogoStage();
        if (logoIsElsewhere) clearStationSubtitle();

        if (parsed.rating !== undefined) {
          currentConfig.rating = parsed.rating;
          if (!parsed.custom_text && !parsed.warning_text) {
            currentConfig.custom_text = null;
          }
        }
        if (parsed.custom_text !== undefined) currentConfig.custom_text = parsed.custom_text;
        if (parsed.warning_text !== undefined && !parsed.custom_text) currentConfig.custom_text = parsed.warning_text;
        if (parsed.warnings !== undefined) currentConfig.warnings = parsed.warnings;
        if (parsed.tp !== undefined) currentConfig.tp = !!parsed.tp;
        if (parsed.hold_time !== undefined) currentConfig.hold_time = parseFloat(parsed.hold_time) || 30.0;
        if (parsed.warning_hold_time !== undefined) currentConfig.warning_hold_time = parseFloat(parsed.warning_hold_time) || 30.0;
        if (parsed.show_explanation !== undefined) currentConfig.show_explanation = !!parsed.show_explanation;

        if (!logoIsElsewhere) setStationLogo(parsed);

        // Per-rating custom badge SVGs. PlayOut reads these off disk from
        // cgAdvisoryConfig.customRatingSvgPaths and has been sending them all
        // along; the template accepted them into currentConfig and rendered
        // none of them (audit 2.3.5). Same sanitiser as the station logo: the
        // markup comes from an arbitrary file on disk.
        if (parsed.customLogos && typeof parsed.customLogos === 'object') {
          currentConfig.customLogos = parsed.customLogos;
        }
        // Broadcast Show Tag handling & dismissal
        let tagKey = null;
        if (parsed.is_live || parsed.show_tag === 'live') tagKey = 'live';
        else if (parsed.show_tag === 'movie' || parsed.content_type === 'movie') tagKey = 'movie';
        else if (parsed.show_tag === 'documentary' || parsed.content_type === 'documentary') tagKey = 'documentary';
        else if (parsed.show_tag === 'show' || parsed.content_type === 'show') tagKey = 'show';
        else if (parsed.show_tag === 'news' || parsed.content_type === 'news') tagKey = 'news';
        else if (['kids', 'spot', 'promo', 'jingle'].indexOf(parsed.show_tag) !== -1) tagKey = parsed.show_tag;
        else if (['kids', 'spot', 'promo', 'jingle'].indexOf(parsed.content_type) !== -1) tagKey = parsed.content_type;
        else if (parsed.show_tag === 'telemarketing' || (parsed.tp && !parsed.content_type)) tagKey = 'telemarketing';
        else if (parsed.show_tag && parsed.show_tag !== 'none' && SHOW_TAG_PRESETS[parsed.show_tag]) tagKey = parsed.show_tag;

        // A type whose tag is switched off in the studio runs clean.
        if (tagKey && !isShowTagEnabled(tagKey, parsed.styling)) tagKey = null;

        if (tagKey && SHOW_TAG_PRESETS[tagKey]) {
          applyShowTagPreset(tagKey, parsed.subtitle);
        } else if (parsed.subtitle && parsed.subtitle.trim() && parsed.subtitle.toUpperCase() !== 'HD') {
          renderStationSubtitle('none', parsed.subtitle);
        } else {
          // No tag for this clip: animate dismissal into "|" and disappear!
          applyShowTagPreset('none', '');
        }

        if (isSameRowAgain(parsed)) return true;

        applyCustomRatingBadge(currentConfig.rating);
        if (parsed.styling) {
          applyStylingVariables(parsed.styling);
        }
      }
      return false;
    }

    /**
     * Swaps the rating badge for a custom SVG when the operator has configured
     * one for this rating, and puts the built-in stencil back when they have
     * not. Idempotent: called on every update, does nothing when the rendered
     * badge already matches.
     */
    function applyCustomRatingBadge(rating) {
      const host = document.getElementById('rating-badge-container');
      if (!host) return;

      const key = String(rating === undefined || rating === null ? '' : rating).toUpperCase();
      const markup = currentConfig.customLogos && currentConfig.customLogos[key];
      const safeSvg = markup ? sanitizeSvgMarkup(markup) : null;
      if (markup && !safeSvg) console.warn('[advisory] customLogos[' + key + '] rejected by sanitizer');
      const wanted = safeSvg ? key : '';
      if (host.getAttribute('data-custom-rating') === wanted) return;

      if (!safeSvg) {
        // Back to the built-in stencil, also when this row's artwork is refused:
        // the previous row's must not stay. setRatingShape rebuilds the mask and
        // the main shape from scratch, which is what the badge markup is.
        if (host.getAttribute('data-custom-rating')) {
          host.removeAttribute('data-custom-rating');
          const keep = host.querySelector('[data-custom-rating-svg]');
          if (keep) keep.remove();
          const builtIn = host.querySelector('#badge-svg');
          if (builtIn) builtIn.style.removeProperty('display');
        }
        return;
      }

      const previous = host.querySelector('[data-custom-rating-svg]');
      if (previous) previous.remove();
      makeDrawingItsOwn(safeSvg, 'station-');
      safeSvg.setAttribute('data-custom-rating-svg', '');
      safeSvg.classList.add('badge-svg');
      const builtIn = host.querySelector('#badge-svg');
      if (builtIn) builtIn.style.setProperty('display', 'none');
      host.appendChild(safeSvg);
      host.setAttribute('data-custom-rating', key);
    }

    /**
     * Applies a preset — from PlayOut's `styling` payload on air, or from the
     * preset picker in the studio.
     *
     * This used to be a hand-written list of thirty-odd setCtrl calls that had
     * to be kept in step with captureCurrentPresetPackage's own hand-written
     * list, and was not: keys were captured and then ignored here, so the
     * operator's design was silently reset to defaults on air. Both halves now
     * iterate CONTROL_SCHEMA, so a key cannot be in one and missing from the
     * other.
     */
    /**
     * Whether a content type's tag goes on air. Reads this update's styling
     * first: the tag is decided before that styling is applied to the state,
     * so on the very first update the state still holds the defaults.
     */
    function isShowTagEnabled(tagKey, style) {
      const fromStyle = style && style.tagEnabled ? style.tagEnabled[tagKey] : undefined;
      if (typeof fromStyle === 'boolean') return fromStyle;
      const fromState = stateGet('tag.enabled.' + tagKey);
      if (typeof fromState === 'boolean') return fromState;
      return SHOW_TAG_DEFAULT_ENABLED[tagKey] !== false;
    }

    function applyStylingVariables(style) {
      if (!style) return;
      beginDeferredRender();
      // The show tag has just been animated in by the caller; a subtitle
      // re-render here would kill that timeline and snap to the end state.
      suppressSubtitleRender = true;
      try {
        stateFromPreset(style);
        writeStateToDom();
        // A preset load touches everything, so render everything: the deferred
        // block still collapses it into one timeline build. Single-control
        // edits go through stateSet and render only what changed.
        renderState();
        applyDerivedStyling(style);
      } finally {
        suppressSubtitleRender = false;
        endDeferredRender();
      }
    }

    /**
     * The parts of a preset that are not one control each: the resolved font
     * stack, the margin tokens that two keys share, and the logo stage's inline
     * position, which has to beat the `!important` a previous drag left behind.
     */
    function applyDerivedStyling(style) {
      const root = document.documentElement;

      // Font. The preset may carry a key ('inter') or a resolved CSS stack.
      const resolvedFont = resolveFontFamily(
        stateGet('badge.font') || style.fontFamily || style.ratingFont || 'system'
      );
      root.style.setProperty('--cg-font-family', resolvedFont);
      const stText = document.getElementById('stencil-text');
      const stOutline = document.getElementById('stencil-outline-text');
      if (stText) stText.setAttribute('font-family', resolvedFont);
      if (stOutline) stOutline.setAttribute('font-family', resolvedFont);
      const subLabel = document.getElementById('station-subtitle-label');
      if (subLabel) subLabel.style.fontFamily = resolvedFont;
      const bSel = document.getElementById('sel-broadcast-font');
      if (bSel && Array.from(bSel.options).some(o => o.value === stateGet('badge.font'))) {
        bSel.value = stateGet('badge.font');
      }

      // Margins: one control drives two tokens each.
      const topMargin = stateGet('layout.margin.top');
      const sideMargin = stateGet('layout.margin.side');
      root.style.setProperty('--cg-top', topMargin + 'px');
      root.style.setProperty('--cg-bottom', topMargin + 'px');
      root.style.setProperty('--cg-left', sideMargin + 'px');
      root.style.setProperty('--cg-right', sideMargin + 'px');

      // Logo placement. The CSS tokens alone are not enough: a drag writes
      // inline top/left with !important on the stage, so a preset that does not
      // clear them would leave the logo where the last drag put it.
      const logoStage = document.getElementById('station-logo-stage');
      if (logoStage) {
        logoStage.style.setProperty('left', stateGet('logo.pos.left') + 'px', 'important');
        logoStage.style.setProperty('top', stateGet('logo.pos.top') + 'px', 'important');
        logoStage.style.setProperty('right', 'auto', 'important');
        logoStage.style.setProperty('bottom', 'auto', 'important');
      }

      // The badge goes to its corner. A change of orientation writes a class of its
      // own, and only when it changes: the first row of a flipped look had its
      // badge under the logo until the next one.
      const advStage = document.getElementById('advisory-stage');
      if (advStage) advStage.className = `anchor-${stateGet('layout.anchor')} canvas-draggable`;

      // The badge stencil's font size follows the badge font size control.
      const badgeFont = stateGet('badge.fontSize');
      if (stText) stText.setAttribute('font-size', badgeFont);
      if (stOutline) stOutline.setAttribute('font-size', badgeFont);
    }

