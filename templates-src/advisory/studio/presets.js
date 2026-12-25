    // The default preset is in core/presets.js, because the on-air page needs it.
    Object.assign(MASTER_STANDARD_PRESETS, {
      'live': {
        id: 'live',
        name: 'Sitia Live Broadcast',
        wordmark: 'SITIA',
        subtitle: 'LIVE',
        showTag: 'live',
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
        rating: 'K',
        warnings: [],
        tp: false,
        theme: 'frosted',
        hold_time: 30.0,
        warning_hold_time: 30.0,
        orientation: 'default',
        displayMode: 'combo'
      },
      'movie': {
        id: 'movie',
        name: 'Primetime Movie Night',
        wordmark: 'SITIA',
        subtitle: 'MOVIE TIME',
        showTag: 'movie',
        tagTexts: { live: 'LIVE', movie: 'MOVIE TIME', documentary: 'DOCUMENTARY', telemarketing: 'TELEMARKETING', show: 'SERIES', news: 'NEWS', kids: 'KID LAND', spot: 'SPOT', promo: 'COMING UP', jingle: 'JINGLE' },
        logoSize: 92,
        logoRadius: 54,
        logoExtrusion: 'convex',
        logoBase: '#581c87',
        logoGrad: '#3b0764',
        logoSpecular: '#f8fafc',
        logoShadow: '#0f051d',
        logoFont: 'display',
        logoShape: 'squircle',
        ratingCutout: 'frosted',
        ratingShape: 'squircle',
        badgeShape: 'squircle',
        ratingSize: 48,
        ratingFontSize: 24,
        ratingFont: 'system',
        rating: '16',
        warnings: ['violence', 'drugs'],
        tp: false,
        theme: 'frosted',
        hold_time: 30.0,
        warning_hold_time: 30.0,
        orientation: 'default',
        displayMode: 'combo'
      },
      'documentary': {
        id: 'documentary',
        name: 'World Nature & Docs',
        wordmark: 'SITIA',
        subtitle: 'DOCUMENTARY',
        showTag: 'documentary',
        tagTexts: { live: 'LIVE', movie: 'MOVIE TIME', documentary: 'DOCUMENTARY', telemarketing: 'TELEMARKETING', show: 'SERIES', news: 'NEWS', kids: 'KID LAND', spot: 'SPOT', promo: 'COMING UP', jingle: 'JINGLE' },
        logoSize: 88,
        logoRadius: 54,
        logoExtrusion: 'convex',
        logoBase: '#0284c7',
        logoGrad: '#075985',
        logoSpecular: '#f0f9ff',
        logoShadow: '#082f49',
        logoFont: 'geometric',
        logoShape: 'squircle',
        ratingCutout: 'frosted',
        ratingShape: 'squircle',
        badgeShape: 'squircle',
        ratingSize: 48,
        ratingFontSize: 24,
        ratingFont: 'system',
        rating: '8',
        warnings: [],
        tp: false,
        theme: 'frosted',
        hold_time: 30.0,
        warning_hold_time: 30.0,
        orientation: 'default',
        displayMode: 'combo'
      },
      'telemarketing': {
        id: 'telemarketing',
        name: 'Telemarketing Direct (ΤΠ)',
        wordmark: 'SITIA',
        subtitle: 'TELEMARKETING',
        showTag: 'telemarketing',
        tagTexts: { live: 'LIVE', movie: 'MOVIE TIME', documentary: 'DOCUMENTARY', telemarketing: 'TELEMARKETING', show: 'SERIES', news: 'NEWS', kids: 'KID LAND', spot: 'SPOT', promo: 'COMING UP', jingle: 'JINGLE' },
        logoSize: 86,
        logoRadius: 54,
        logoExtrusion: 'convex',
        logoBase: '#d97706',
        logoGrad: '#b45309',
        logoSpecular: '#fffbeb',
        logoShadow: '#451a03',
        logoFont: 'system',
        logoShape: 'squircle',
        ratingCutout: 'frosted',
        ratingShape: 'squircle',
        badgeShape: 'squircle',
        ratingSize: 46,
        ratingFontSize: 24,
        ratingFont: 'system',
        rating: 'K',
        warnings: [],
        tp: true,
        theme: 'frosted',
        hold_time: 30.0,
        warning_hold_time: 30.0,
        orientation: 'default',
        displayMode: 'combo'
      },
      'show': {
        id: 'show',
        name: 'Prime Drama Series',
        wordmark: 'SITIA',
        subtitle: 'SERIES',
        showTag: 'show',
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
        rating: '12',
        warnings: ['violence'],
        tp: false,
        theme: 'frosted',
        hold_time: 30.0,
        warning_hold_time: 30.0,
        orientation: 'default',
        displayMode: 'combo'
      },
      'news': {
        id: 'news',
        name: 'Breaking News & Reports',
        wordmark: 'SITIA',
        subtitle: 'NEWS',
        showTag: 'news',
        tagTexts: { live: 'LIVE', movie: 'MOVIE TIME', documentary: 'DOCUMENTARY', telemarketing: 'TELEMARKETING', show: 'SERIES', news: 'NEWS', kids: 'KID LAND', spot: 'SPOT', promo: 'COMING UP', jingle: 'JINGLE' },
        logoSize: 88,
        logoRadius: 54,
        logoExtrusion: 'convex',
        logoBase: '#dc2626',
        logoGrad: '#991b1b',
        logoSpecular: '#fef2f2',
        logoShadow: '#450a0a',
        logoFont: 'system',
        logoShape: 'squircle',
        ratingCutout: 'frosted',
        ratingShape: 'squircle',
        badgeShape: 'squircle',
        ratingSize: 48,
        ratingFontSize: 24,
        ratingFont: 'system',
        rating: 'K',
        warnings: [],
        tp: false,
        theme: 'frosted',
        hold_time: 30.0,
        warning_hold_time: 30.0,
        orientation: 'default',
        displayMode: 'combo'
      }
    });

    if (BAKED_DEFAULT_PRESET && typeof BAKED_DEFAULT_PRESET === 'object') {
      MASTER_STANDARD_PRESETS['default'] = Object.assign({}, MASTER_STANDARD_PRESETS['default'], BAKED_DEFAULT_PRESET);
    }

    // Populate the Master Preset Chooser dropdown
    function refreshMasterPresetDropdown() {
      const optgroup = document.getElementById('optgroup-master-user-presets');
      if (!optgroup) return;

      const userPresets = getUserPresetsList();
      if (userPresets.length === 0) {
        optgroup.innerHTML = '<option disabled>No custom presets saved</option>';
      } else {
        optgroup.innerHTML = userPresets.map(p => `
          <option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>
        `).join('');
      }

      const sel = document.getElementById('sel-master-preset');
      if (sel) sel.value = currentMasterPresetId;

      const btnDel = document.getElementById('btn-delete-preset');
      if (btnDel) {
        btnDel.style.display = (currentMasterPresetId && String(currentMasterPresetId).startsWith('preset_')) ? 'inline-flex' : 'none';
      }

      // The menu item says whether this preset is already the one the studio
      // opens with, so the operator is not guessing.
      const defaultId = localStorage.getItem('PLAYOUT_DEFAULT_PRESET_ID') || 'default';
      const menuDefault = document.getElementById('menu-make-default');
      if (menuDefault) {
        const isDefault = currentMasterPresetId === defaultId;
        menuDefault.classList.toggle('is-current', isDefault);
        menuDefault.lastChild.textContent = isDefault
          ? ' Already the startup default'
          : ' Use as startup default';
        menuDefault.disabled = isDefault;
      }
    }

    function onSelectMasterPreset(presetId) {
      currentMasterPresetId = presetId;
      window.currentMasterPresetId = presetId;
      let preset = null;

      if (MASTER_STANDARD_PRESETS[presetId]) {
        preset = MASTER_STANDARD_PRESETS[presetId];
      } else {
        const userPresets = getUserPresetsList();
        preset = userPresets.find(p => p.id === presetId);
      }

      if (!preset) return;
      applyPresetPackage(preset);
      refreshMasterPresetDropdown();
      recordAction('PRESET', `Applied preset: "${preset.name}"`);
    }

    /**
     * The one toast. Three tones (ok / warn / error), bottom-right of the
     * preview, never blocking. It replaces the alert() calls that stopped the
     * operator's hands mid-design to say "copied to clipboard", and the
     * confirm() that guarded preset deletion.
     *
     * @param {string} msg
     * @param {'ok'|'warn'|'error'} [tone]
     * @param {{label: string, run: Function}} [action] an inline button, which
     *        is how a destructive action asks now instead of confirm().
     */
    function showStudioToast(msg, tone, action) {
      let toast = document.getElementById('studio-toast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'studio-toast';
        toast.setAttribute('role', 'status');
        toast.setAttribute('aria-live', 'polite');
        document.body.appendChild(toast);
      }

      toast.className = 'studio-toast tone-' + (tone || 'ok');
      toast.textContent = '';

      const icon = document.createElement('i');
      icon.className = 'cg-i';
      icon.innerHTML = cgIconMarkup(tone === 'error' ? 'close' : tone === 'warn' ? 'shield' : 'check', 15);
      toast.appendChild(icon);

      const text = document.createElement('span');
      text.className = 'studio-toast-text';
      text.textContent = msg;
      toast.appendChild(text);

      clearTimeout(toast._timeout);

      if (action && typeof action.run === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'studio-toast-action';
        btn.textContent = action.label;
        btn.addEventListener('click', () => {
          hideStudioToast();
          action.run();
        });
        toast.appendChild(btn);
      }

      toast.classList.add('is-open');
      // An offer to act stays long enough to read and decide on.
      toast._timeout = setTimeout(hideStudioToast, action ? 9000 : 4000);
    }

    function hideStudioToast() {
      const toast = document.getElementById('studio-toast');
      if (!toast) return;
      clearTimeout(toast._timeout);
      toast.classList.remove('is-open');
    }

    async function markActivePresetAsDefault() {
      currentMasterPresetId = 'default';
      window.currentMasterPresetId = 'default';
      localStorage.setItem('PLAYOUT_DEFAULT_PRESET_ID', 'default');
      const pkg = captureCurrentPresetPackage(null);
      pkg.id = 'default';
      pkg.name = 'Sitia HD Standard (Default)';
      MASTER_STANDARD_PRESETS['default'] = Object.assign({}, MASTER_STANDARD_PRESETS['default'], pkg);
      localStorage.setItem('PLAYOUT_DEFAULT_PRESET_PACKAGE', JSON.stringify(pkg));

      refreshMasterPresetDropdown();
      const sel = document.getElementById('sel-master-preset');
      if (sel) sel.value = 'default';
      recordAction('PRESET', `Marked active customizations as startup default`);

      try {
        const res = await postToBridge('/api/deploy', pkg);
        if (res && res.success) {
          setBridgeReachable(true);
          markDeployedState();
          showStudioToast('Startup default set, and deployed', 'ok');
          return;
        }
      } catch (e) {
        try {
          const saved = await postToBridge('/api/save-default-preset', pkg);
          setBridgeReachable(true);
          if (saved.deployed) markDeployedState();
          showStudioToast('Startup default set, and saved to the template' + (saved.error ? ', but not deployed: ' + saved.error : ''), 'warn');
          return;
        } catch (_) {}
      }
      setBridgeReachable(false);
      showStudioToast('Bridge offline — saved in this browser only', 'error');
    }

    /**
     * Deploy: write the active preset to the bridge, which bakes it into both
     * template copies and redeploys them to CasparCG.
     *
     * This used to also set PLAYOUT_DEFAULT_PRESET_ID, so deploying a preset
     * silently made it the thing the studio opened with next time. That was
     * invisible and it was the same effect as the separate "Set Default"
     * button, which also deployed. Deploy deploys; the startup default is a
     * deliberate choice in the overflow menu (§4.1, owner decision 6).
     */
    async function saveCurrentActivePreset() {
      const pkg = captureCurrentPresetPackage(null);
      const isUserPreset = currentMasterPresetId && String(currentMasterPresetId).startsWith('preset_');

      if (isUserPreset) {
        const userPresets = getUserPresetsList();
        const idx = userPresets.findIndex(p => p.id === currentMasterPresetId);
        if (idx !== -1) {
          pkg.id = currentMasterPresetId;
          pkg.name = userPresets[idx].name;
          userPresets[idx] = pkg;
          localStorage.setItem('PLAYOUT_USER_PRESETS', JSON.stringify(userPresets));
          refreshMasterPresetDropdown();
          recordAction('PRESET', `Updated preset: "${pkg.name}"`);
        }
      } else {
        const pid = currentMasterPresetId || 'default';
        pkg.id = pid;
        if (MASTER_STANDARD_PRESETS[pid]) {
          pkg.name = MASTER_STANDARD_PRESETS[pid].name;
          MASTER_STANDARD_PRESETS[pid] = Object.assign({}, MASTER_STANDARD_PRESETS[pid], pkg);
          if (pid !== 'default') {
            localStorage.setItem('PLAYOUT_STANDARD_PRESET_' + pid, JSON.stringify(pkg));
          }
        }
        MASTER_STANDARD_PRESETS['default'] = Object.assign({}, MASTER_STANDARD_PRESETS['default'], pkg);
        localStorage.setItem('PLAYOUT_DEFAULT_PRESET_PACKAGE', JSON.stringify(pkg));
        recordAction('PRESET', `Updated "${pkg.name || 'Default'}"`);
      }

      // The default look reaches the bank with the deploy itself.
      if (pkg.id !== 'default') savePresetToBank(pkg);

      setDeployInFlight(true);
      try {
        try {
          const res = await postToBridge('/api/deploy', pkg);
          if (res && res.success) {
            setBridgeReachable(true);
            markDeployedState();
            showStudioToast('Deployed to CasparCG', 'ok');
            return;
          }
        } catch (e) {
          // The bridge may be up but the CasparCG redeploy unavailable; saving
          // the preset alone still gets it onto the next template deploy.
          try {
            const saved = await postToBridge('/api/save-default-preset', pkg);
            setBridgeReachable(true);
            if (saved.deployed) markDeployedState();
            showStudioToast(saved.error ? 'Saved, but not deployed: ' + saved.error : 'Saved to the template. Redeploy CasparCG to put it on air.', 'warn');
            return;
          } catch (_) {}
        }
        setBridgeReachable(false);
        showStudioToast('Bridge offline — saved in this browser only. Reopen CG Studio from PlayOut to deploy.', 'error');
      } finally {
        setDeployInFlight(false);
      }
    }

    const deployFromStudio = saveCurrentActivePreset;

    /**
     * Deletes the active user preset, asking in the toast rather than in a
     * modal confirm() that blocks the whole window. The deleted preset is kept
     * long enough to put back, so a misclick costs one click, not the work.
     */
    function deleteActiveMasterPreset() {
      if (!currentMasterPresetId || !String(currentMasterPresetId).startsWith('preset_')) return;

      const doomedId = currentMasterPresetId;
      const doomed = getUserPresetsList().find(p => p.id === doomedId);
      if (!doomed) return;

      showStudioToast('Delete "' + doomed.name + '"?', 'warn', {
        label: 'Delete',
        run: function () {
          const remaining = getUserPresetsList().filter(p => p.id !== doomedId);
          localStorage.setItem('PLAYOUT_USER_PRESETS', JSON.stringify(remaining));
          currentMasterPresetId = 'default';
          window.currentMasterPresetId = 'default';
          onSelectMasterPreset('default');

          showStudioToast('Deleted "' + doomed.name + '"', 'ok', {
            label: 'Undo',
            run: function () {
              const list = getUserPresetsList();
              list.push(doomed);
              localStorage.setItem('PLAYOUT_USER_PRESETS', JSON.stringify(list));
              refreshMasterPresetDropdown();
              onSelectMasterPreset(doomedId);
              showStudioToast('Restored "' + doomed.name + '"', 'ok');
            }
          });
        }
      });
    }

    function captureCurrentPresetPackage(name) {
      const isUserPreset = currentMasterPresetId && String(currentMasterPresetId).startsWith('preset_');
      const presetId = name ? ('preset_' + Date.now()) : (isUserPreset ? currentMasterPresetId : (currentMasterPresetId || 'default'));
      const presetName = name || (isUserPreset ? (getUserPresetsList().find(p => p.id === currentMasterPresetId)?.name || 'Custom Preset') : (MASTER_STANDARD_PRESETS[currentMasterPresetId]?.name || 'Sitia HD Standard (Default)'));

      // Pull the rail into the state, then let CONTROL_SCHEMA decide what a
      // preset contains. This used to be a hand-written property list, one
      // half of a pair that had to be kept in step with applyStylingVariables
      // and was not: about twenty things the operator could design were
      // captured in neither, or captured here and ignored there.
      readStateFromDom();

      return stateToPreset({
        id: presetId,
        name: presetName,
        // Payload and derived fields. Not design, so not schema entries.
        rating: currentConfig.rating || '16',
        warnings: currentConfig.warnings || [],
        tp: !!currentConfig.tp,
        fontFamily: resolveFontFamily(stateGet('badge.font'))
      });
    }

    function getUserPresetsList() {
      try {
        return JSON.parse(localStorage.getItem('PLAYOUT_USER_PRESETS') || '[]');
      } catch(e) {
        return [];
      }
    }

