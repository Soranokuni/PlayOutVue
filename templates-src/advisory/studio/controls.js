    function setMonitorBg(mode) {
      ['dark', 'bright', 'movie', 'checker', 'transparent'].forEach(m => {
        const btn = document.getElementById(`btn-bg-${m}`);
        if (btn) btn.classList.toggle('active', m === mode);
      });
      const canvas = document.getElementById('broadcast-canvas');
      if (canvas) {
        canvas.className = `bg-${mode}`;
      }
    }

    function toggleSafeAreas() {
      const overlay = document.getElementById('safe-area-overlay');
      const btn = document.getElementById('btn-toggle-safe-areas');
      if (overlay) {
        const isVis = overlay.classList.toggle('visible');
        if (btn) btn.classList.toggle('active', isVis);
      }
    }

    function snapStagesToSafe(type) {
      const margin = type === 'action' ? 48 : 96;
      document.getElementById('sld-top-margin').value = margin;
      document.getElementById('sld-right-margin').value = margin;
      updateStudioStyles();
    }

    
    function onLogoPosSliderChanged() {
      const topV = parseInt(document.getElementById('sld-logo-top')?.value) || 60;
      const leftV = parseInt(document.getElementById('sld-logo-left')?.value) || 60;
      const valTop = document.getElementById('val-logo-top');
      const valLeft = document.getElementById('val-logo-left');
      if (valTop) valTop.textContent = topV + 'px';
      if (valLeft) valLeft.textContent = leftV + 'px';

      const logoStage = document.getElementById('station-logo-stage');
      if (logoStage) {
        logoStage.style.setProperty('left', leftV + 'px', 'important');
        logoStage.style.setProperty('top', topV + 'px', 'important');
        logoStage.style.setProperty('right', 'auto', 'important');
        logoStage.style.setProperty('bottom', 'auto', 'important');
      }
      document.documentElement.style.setProperty('--cg-logo-left', leftV + 'px');
      document.documentElement.style.setProperty('--cg-logo-top', topV + 'px');
    }

    function resetLogoPositionToDefault() {
      const sldTop = document.getElementById('sld-logo-top');
      const sldLeft = document.getElementById('sld-logo-left');
      if (sldTop) sldTop.value = 60;
      if (sldLeft) sldLeft.value = 60;
      onLogoPosSliderChanged();
      recordAction('LAYOUT', 'Reset Station Logo to Default (60px, 60px)');
    }

    function onWarningTextEdited() {
      buildTimeline();
      replayTimeline();
    }

    function setAccentGradientPreset(startHex, midHex) {
      const cStart = document.getElementById('col-accent-start');
      const cMid = document.getElementById('col-accent-mid');
      if (cStart) cStart.value = startHex;
      if (cMid) cMid.value = midHex;
      updateAccentLineStyles();
      recordAction('THEME', 'Accent line set to: ' + midHex);
    }

    function onAccentHexInput(type, val) {
      if (/^#[0-9a-fA-F]{6}$/.test(val)) {
        if (type === 'start') {
          const c = document.getElementById('col-accent-start');
          if (c) c.value = val;
        } else {
          const c = document.getElementById('col-accent-mid');
          if (c) c.value = val;
        }
        updateAccentLineStyles();
      }
    }

    function updateStudioTimings() {
      const rHold = parseFloat(document.getElementById('sld-rating-hold')?.value || 30);
      const wHold = parseFloat(document.getElementById('sld-warning-hold')?.value || 30);
      document.getElementById('val-rating-hold').textContent = rHold + 's';
      document.getElementById('val-warning-hold').textContent = wHold + 's';

      currentConfig.hold_time = rHold;
      currentConfig.warning_hold_time = wHold;
      buildTimeline();
    }

    /**
     * Preview the sequence without waiting out the real holds.
     *
     * This used to write 2 into the live hold values, replay, and restore them
     * on a setTimeout(7000). Anything the operator did during those seven
     * seconds — including Save & Deploy — raced the restore, so a preview could
     * put two-second holds on air. The timeline bar owns this now: it builds a
     * throwaway timeline and puts the state straight back, with no window in
     * which the wrong values are the saved ones.
     */
    function quickPreviewCycle() {
      toggleShortHoldPreview();
    }

    function onBadgeColorPicked(kind) {
      const target = BADGE_COLOR_TARGETS[kind];
      const el = target && document.getElementById(target.id);
      applyBadgeColorOverride(kind, el ? el.value : null);
      updateRatingFromControls();
      recordAction('BADGE', kind === 'tint' ? 'Set badge fill tint' : 'Set badge rim stroke');
    }

    function applyLegalTextPreset(text) {
      currentConfig.custom_text = text;
      const txtInput = document.getElementById('txt-custom-advisory');
      if (txtInput) txtInput.value = text;
      updateStudioPreview();
    }

    function onCustomTextTyped() {
      const val = document.getElementById('txt-custom-advisory')?.value.trim();
      currentConfig.custom_text = val || null;
      buildTimeline();
      replayTimeline();
    }

    function updateBroadcastFont(fontKey) {
      const fontCss = resolveFontFamily(fontKey);
      document.documentElement.style.setProperty('--cg-font-family', fontCss);
      
      const stText = document.getElementById('stencil-text');
      const stOutline = document.getElementById('stencil-outline-text');
      if (stText) stText.setAttribute('font-family', fontCss);
      if (stOutline) stOutline.setAttribute('font-family', fontCss);
      
      const subLabel = document.getElementById('station-subtitle-label');
      if (subLabel) subLabel.style.fontFamily = fontCss;

      const rSel = document.getElementById('sel-rating-font');
      if (rSel && Array.from(rSel.options).some(o => o.value === fontKey)) {
        rSel.value = fontKey;
      }
      const bSel = document.getElementById('sel-broadcast-font');
      if (bSel && Array.from(bSel.options).some(o => o.value === fontKey)) {
        bSel.value = fontKey;
      }

      buildTimeline();
      replayTimeline();
      if (typeof renderTimelineBar === 'function') renderTimelineBar();
      recordAction('THEME', 'Changed Broadcast Font: ' + fontKey);
    }
