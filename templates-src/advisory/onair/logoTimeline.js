    // The page of the logo has no badge and no texts, so nothing of the timeline
    // of core/timeline.js. The show tag moves by itself (core/subtitle.js).
    function buildTimeline() {
      if (deferredRenderDepth > 0) { pendingTimelineBuild = true; return; }
      if (window.__cgDebug) window.__cgDebug.timelineBuilds++;
      // A stop() that is still fading.
      gsap.killTweensOf('#station-logo-stage');
      showLogoStage();
    }

    function replayTimeline() {}
