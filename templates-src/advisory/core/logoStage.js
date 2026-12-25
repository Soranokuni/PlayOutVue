    // =========================================================================
    // THE STATION LOGO: ON WHICH PAGE IT IS DRAWN
    //
    // Since 4.0 the logo and its show tag have a page of their own (logo.html,
    // CasparCG layer 30) and advisory.html draws only the badge and its texts.
    // PlayOut says so in every payload with `logo_layer: 30`. Without that field
    // advisory.html draws everything, as PlayOut 3.x expects.
    // =========================================================================
    let logoIsElsewhere = false;

    /** Whether this page draws the logo stage now. */
    function isLogoStageDrawn() {
      if (document.getElementById('advisory-stage')) return !logoIsElsewhere;
      return currentConfig.show_station_logo !== false;
    }

    // Station ID Logo Bug is ALWAYS permanent on-screen and NEVER resets, flickers, or respawns!
    function showLogoStage() {
      const stLogoStage = document.getElementById('station-logo-stage');
      if (!stLogoStage) return;
      if (!isLogoStageDrawn()) {
        stLogoStage.style.display = 'none';
        return;
      }
      stLogoStage.style.display = 'flex';
      gsap.set(stLogoStage, { scale: 1, opacity: 1 });
    }
