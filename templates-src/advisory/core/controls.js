    // Renderers that read their values from the controls. The on-air page has
    // the same controls, hidden, so a value is clamped the same way there.

    /** The number beside a slider. The on-air page has the slider only. */
    function setControlLabel(id, text) {
      const label = document.getElementById(id);
      if (label) label.textContent = text;
    }

    function updateStudioStyles() {
      const topM = document.getElementById('sld-top-margin')?.value || 60;
      const rightM = document.getElementById('sld-right-margin')?.value || 60;
      const textOffY = document.getElementById('sld-text-offset-y')?.value || 0;
      const expFont = document.getElementById('sld-explanation-font')?.value || 13;
      const warnBodyFont = document.getElementById('sld-warning-body-font')?.value || 12;
      const warnLeadFont = document.getElementById('sld-warning-lead-font')?.value || 10.5;
      const warnIconSize = document.getElementById('sld-warning-icon-size')?.value || 28;

      setControlLabel('val-top-margin', topM + 'px');
      setControlLabel('val-right-margin', rightM + 'px');
      setControlLabel('val-text-offset-y', textOffY + 'px');
      setControlLabel('val-explanation-font', expFont + 'px');
      setControlLabel('val-warning-body-font', warnBodyFont + 'px');
      setControlLabel('val-warning-lead-font', warnLeadFont + 'px');
      setControlLabel('val-warning-icon-size', warnIconSize + 'px');

      const root = document.documentElement;
      root.style.setProperty('--cg-top', topM + 'px');
      root.style.setProperty('--cg-bottom', topM + 'px');
      root.style.setProperty('--cg-left', rightM + 'px');
      root.style.setProperty('--cg-right', rightM + 'px');
      // --cg-logo-top / --cg-logo-left belong to the logo position controls,
      // not to the safe-area margins. Setting them here made the margin
      // sliders drag the logo back to the corner whenever anything else was
      // re-applied. --cg-logo-right has no control of its own, so the side
      // margin still owns it for right-anchored layouts.
      root.style.setProperty('--cg-logo-right', rightM + 'px');
      root.style.setProperty('--cg-text-offset-y', textOffY + 'px');
      root.style.setProperty('--cg-explanation-font-size', expFont + 'px');
      root.style.setProperty('--cg-warning-body-font-size', warnBodyFont + 'px');
      root.style.setProperty('--cg-warning-lead-font-size', warnLeadFont + 'px');
      root.style.setProperty('--cg-warning-icon-size', warnIconSize + 'px');

      buildTimeline();
      replayTimeline();
    }

    function updateAccentLineStyles() {
      const colStart = document.getElementById('col-accent-start')?.value || '#ffffff';
      const colMid = document.getElementById('col-accent-mid')?.value || '#38bdf8';
      const height = document.getElementById('sld-accent-line-height')?.value || '2';

      const txtStart = document.getElementById('txt-accent-start');
      const txtMid = document.getElementById('txt-accent-mid');
      const valH = document.getElementById('val-accent-line-height');
      if (txtStart) txtStart.value = colStart;
      if (txtMid) txtMid.value = colMid;
      if (valH) valH.textContent = height + 'px';

      const root = document.documentElement;
      const gradient = `linear-gradient(270deg, ${colStart} 0%, ${colMid} 50%, rgba(255, 255, 255, 0) 100%)`;
      root.style.setProperty('--accent-color-start', colStart);
      root.style.setProperty('--accent-color-mid', colMid);
      root.style.setProperty('--accent-bg', gradient);
      root.style.setProperty('--accent-line-height', height + 'px');

      buildTimeline();
      replayTimeline();
    }

    function updateStudioPreview() {
      const v = document.getElementById('chk-violence')?.checked;
      const s = document.getElementById('chk-sex')?.checked;
      const d = document.getElementById('chk-drugs')?.checked;
      const l = document.getElementById('chk-language')?.checked;
      const tp = document.getElementById('chk-tp')?.checked;
      const logo = document.getElementById('chk-station-logo')?.checked;

      const warnings = [];
      if (v) warnings.push('violence');
      if (s) warnings.push('sex');
      if (d) warnings.push('drugs');
      if (l) warnings.push('language');

      currentConfig.warnings = warnings;
      currentConfig.tp = !!tp;
      currentConfig.show_station_logo = !!logo;

      buildTimeline();
      replayTimeline();
    }

    function lightenHex(col, amt) {
      let usePound = false;
      if (col[0] === '#') { col = col.slice(1); usePound = true; }
      const num = parseInt(col, 16);
      const r = Math.min(255, Math.max(0, (num >> 16) + amt));
      const g = Math.min(255, Math.max(0, ((num >> 8) & 0x00FF) + amt));
      const b = Math.min(255, Math.max(0, (num & 0x0000FF) + amt));
      return (usePound ? '#' : '') + (b | (g << 8) | (r << 16)).toString(16).padStart(6, '0');
    }

    function darkenHex(col, amt) {
      return lightenHex(col, -amt);
    }
