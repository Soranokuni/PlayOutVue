    // =========================================================================
    // CANVAS CENTERING & RESPONSIVE SCALING
    // =========================================================================
    function resizeCanvas() {
      const canvas = document.getElementById('broadcast-canvas');
      const viewport = document.getElementById('preview-screen-viewport');
      if (!canvas) return;
      if (document.documentElement.classList.contains('on-air') || document.body.classList.contains('on-air')) {
        canvas.style.top = '0px';
        canvas.style.left = '0px';
        canvas.style.transform = 'none';
        canvas.style.transformOrigin = '0 0';
        canvas.style.width = '1920px';
        canvas.style.height = '1080px';
        return;
      }
      if (!viewport) return;
      const vw = viewport.clientWidth;
      const vh = viewport.clientHeight;
      if (vw <= 0 || vh <= 0) return;
      const scale = Math.min(vw / 1920, vh / 1080);
      const offX = Math.round((vw - 1920 * scale) / 2);
      const offY = Math.round((vh - 1080 * scale) / 2);
      canvas.style.top = `${offY}px`;
      canvas.style.left = `${offX}px`;
      canvas.style.transformOrigin = '0 0';
      canvas.style.transform = `scale(${scale})`;
    }

    window.addEventListener('resize', resizeCanvas);
