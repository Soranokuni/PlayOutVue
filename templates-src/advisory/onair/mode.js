    // Before the first paint, so that transparency is never late.
    (function() {
      const params = new URLSearchParams(window.location.search);
      const hash = (window.location.hash || '').toLowerCase();
      const wantsStudio = params.has('studio') || params.has('editor') || hash.includes('studio') || hash.includes('editor');
      // The CEF of CasparCG always has one of these. The engine never leaves this page.
      const inEngine = typeof window.caspar !== 'undefined' || typeof window.casparcg !== 'undefined';
      if (wantsStudio && !inEngine) {
        window.location.replace('advisory_studio.html' + window.location.search + window.location.hash);
      }
      document.documentElement.classList.add('on-air');
      // The engine may paint before the data of the first row arrives: nothing
      // shows until then (showPage in core/caspar.js, the rule in css/onair-override.css).
      if (inEngine) document.documentElement.classList.add('waiting');
    })();
