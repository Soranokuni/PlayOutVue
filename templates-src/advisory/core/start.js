    /** Frame 0 on air: the whole look is there before the first row arrives. */
    function startOnAir() {
      document.documentElement.classList.add('on-air');
      document.body.classList.add('on-air');
      document.documentElement.classList.remove('studio-mode');
      document.body.classList.remove('studio-mode');

      // Frame 0 initialization: synchronously apply baked default preset or master standard preset
      if (typeof BAKED_DEFAULT_PRESET === 'object' && BAKED_DEFAULT_PRESET !== null) {
        applyPresetPackage(BAKED_DEFAULT_PRESET);
      } else if (typeof MASTER_STANDARD_PRESETS === 'object' && MASTER_STANDARD_PRESETS['default']) {
        applyPresetPackage(MASTER_STANDARD_PRESETS['default']);
      }
      updateLogoFromControls();
      updateRatingFromControls();
      resizeCanvas();
      buildTimeline();
    }
