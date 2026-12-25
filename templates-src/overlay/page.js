    // =========================================================================
    // CASPARCG CONTRACT (LAYERS 36, 37 AND 38)
    // CG ADD calls update() and then play(); CG UPDATE update() alone.
    // The page is empty until it has data that it can read: without them it shows
    // nothing at all, however it is called.
    // =========================================================================
    const stage = document.getElementById('stage');
    const IN_SEC = 0.4;
    const OUT_SEC = 0.4;
    const SWAP_SEC = 0.25;

    /** What is on screen, or on its way there, as text. Empty: nothing. */
    let shown = '';
    let box = null;

    /** Where a look comes from, and where it leaves to. */
    const away = { title: { x: -60, y: 0 }, band: { x: 0, y: 40 }, corner: { x: 40, y: 0 } };

    window.update = function (data) {
      const overlay = readOverlay(data);
      if (!overlay) {
        console.warn('[overlay] the data cannot be read');
        return;
      }
      const next = JSON.stringify(overlay);
      if (next === shown) return;
      shown = next;
      const draw = () => {
        // Another update, or a stop, came while the font was loading.
        if (shown === next) show(overlay);
      };
      // The texts are measured, so the font comes first. One that is missing stops nothing.
      const text = overlay.title + overlay.subtitle;
      const faces = ['400', '700', '800'].map((weight) => `${weight} 60px Inter`);
      if (faces.every((face) => document.fonts.check(face, text))) draw();
      else Promise.all(faces.map((face) => document.fonts.load(face, text))).then(draw, draw);
    };

    function show(overlay) {
      const before = box;
      if (!before) {
        // Nothing, or something that is leaving.
        gsap.killTweensOf(stage);
        stage.replaceChildren();
      }
      box = drawOverlay(stage, overlay);
      box.dataset.look = overlay.look;
      if (!before) {
        gsap.fromTo(stage, { ...away[overlay.look], opacity: 0 }, { x: 0, y: 0, opacity: 1, duration: IN_SEC, ease: 'power3.out' });
        return;
      }
      // The new one comes up over the old one, in its place. The stage goes on with
      // what it was doing, so an entrance neither stops nor begins again.
      gsap.fromTo(box, { opacity: 0 }, { opacity: 1, duration: SWAP_SEC, ease: 'none' });
      gsap.to(before, { opacity: 0, duration: SWAP_SEC, delay: SWAP_SEC / 2, ease: 'none', overwrite: true, onComplete: () => before.remove() });
    }

    // update() has started the entrance by now, and nothing may start it again.
    window.play = function () {};

    window.stop = function () {
      shown = '';
      if (!box) return;
      const leaving = [...stage.children];
      const { look } = box.dataset;
      box = null;
      gsap.to(stage, {
        ...away[look], opacity: 0, duration: OUT_SEC, ease: 'power2.in', overwrite: true,
        onComplete: () => leaving.forEach((el) => el.remove()),
      });
    };
