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

    // =========================================================================
    // THE STATION'S OWN LOGO
    //
    // An SVG as markup, or the name of a picture that a deploy put next to this
    // page. It stands in the box of the preset's logo, which stays in the page,
    // hidden and up to date, and comes back when an update names no logo.
    // =========================================================================
    const LOGO_IMAGE = /^assets\/[0-9a-f]{64}\.(?:png|webp)$/;

    /** The picture that is loading. An update that wants another logo lets go of it. */
    let awaitedLogoImage = null;

    /** A page that has just loaded shows no other logo while the first picture is on its way. */
    const FIRST_LOGO_WAIT_SEC = 1;
    let isFirstLogo = true;

    function setStationLogo(svgMarkup, image) {
      const host = document.getElementById('station-logo-container');
      if (!host) return;
      const wasFirst = isFirstLogo;
      isFirstLogo = false;
      if (svgMarkup || !image) host.style.removeProperty('visibility');

      if (svgMarkup) {
        awaitedLogoImage = null;
        const mark = hashAssetMarkup(svgMarkup);
        if (shownStationLogo(host) === mark) return;
        // Audit T2-7: the markup comes from an arbitrary file on disk (read_svg_file).
        const safeSvg = sanitizeSvgMarkup(svgMarkup);
        if (!safeSvg) {
          console.warn('[advisory] customLogoSvg rejected by sanitizer');
          return;
        }
        putStationLogo(host, safeSvg, mark);
        return;
      }

      if (image) {
        if (typeof image !== 'string' || !LOGO_IMAGE.test(image)) {
          console.warn('[advisory] customLogoImage is not the name of a picture');
          return;
        }
        if (shownStationLogo(host) === image) {
          awaitedLogoImage = null;
          return;
        }
        if (awaitedLogoImage && awaitedLogoImage.name === image) return;
        const picture = document.createElement('img');
        const awaited = { name: image };
        awaitedLogoImage = awaited;
        picture.className = 'station-logo-svg';
        picture.style.objectFit = 'contain';
        picture.src = image;
        if (wasFirst) {
          host.style.visibility = 'hidden';
          gsap.delayedCall(FIRST_LOGO_WAIT_SEC, function () { host.style.removeProperty('visibility'); });
        }
        // Until it can be painted, the logo that is there stays.
        picture.decode().then(function () {
          if (awaitedLogoImage !== awaited) return;
          awaitedLogoImage = null;
          putStationLogo(host, picture, image);
        }, function () {
          if (awaitedLogoImage !== awaited) return;
          // The next update tries again.
          awaitedLogoImage = null;
          host.style.removeProperty('visibility');
          console.warn('[advisory] the logo picture did not load: ' + image);
        });
        return;
      }

      awaitedLogoImage = null;
      const previous = stationLogoIn(host);
      if (previous) previous.remove();
      showOneLogo();
    }

    function stationLogoIn(host) {
      return Array.prototype.slice.call(host.children).filter(function (el) { return el.hasAttribute('data-station-logo'); })[0] || null;
    }

    function shownStationLogo(host) {
      const own = stationLogoIn(host);
      return own ? own.getAttribute('data-station-logo') : '';
    }

    /** In one go, so that no frame is without a logo. */
    function putStationLogo(host, logo, mark) {
      const previous = stationLogoIn(host);
      if (previous) previous.remove();
      if (logo.localName === 'svg') makeDrawingItsOwn(logo, 'station-');
      logo.setAttribute('data-station-logo', mark);
      host.appendChild(logo);
      showOneLogo();
      host.style.removeProperty('visibility');
    }

    /** One logo at a time: the station's own, else the preset's drawing, else the built-in. */
    function showOneLogo() {
      const host = document.getElementById('station-logo-container');
      if (!host) return;
      const logos = [stationLogoIn(host), host.querySelector('[data-preset-asset]'), host.querySelector('#station-logo-svg')].filter(Boolean);
      logos.forEach(function (logo, i) {
        if (i > 0) logo.style.setProperty('display', 'none');
        // The display that the station's own drawing came with is its own.
        else if (!logo.hasAttribute('data-station-logo')) logo.style.removeProperty('display');
      });
    }
