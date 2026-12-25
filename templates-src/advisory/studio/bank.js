    // =========================================================================
    // GRAPHICS BANK
    //
    // Aether keeps a copy of the presets of this browser, with versions. The
    // presets stay in localStorage exactly as they are, and the studio keeps
    // reading them from there: without the bank nothing changes here.
    // =========================================================================

    const PRESETS_IN_BANK = 'PLAYOUT_PRESETS_IN_BANK';
    // The bridge takes 4 MB at a time, and a letter is up to 3 bytes.
    const BANK_BATCH_CHARS = 1000000;
    // MAX_PRESETS in looks.rs: more in one request are refused.
    const BANK_BATCH_PRESETS = 500;

    /** Every preset that was saved in this browser, as it is stored. */
    function presetsOfThisBrowser() {
      const presets = [];
      const add = function (preset) {
        if (preset && typeof preset === 'object' && !Array.isArray(preset)) presets.push(preset);
      };
      const read = function (key) {
        try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; }
      };
      const own = read('PLAYOUT_USER_PRESETS');
      if (Array.isArray(own)) own.forEach(add);
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key.startsWith('PLAYOUT_STANDARD_PRESET_')) add(read(key));
      }
      add(read('PLAYOUT_DEFAULT_PRESET_PACKAGE'));
      return presets;
    }

    /** One text for equal JSON: keys in order, and no last digit of a decimal. */
    function comparableJson(value) {
      if (Array.isArray(value)) return '[' + value.map(comparableJson).join(',') + ']';
      if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort().map(function (key) {
          return JSON.stringify(key) + ':' + comparableJson(value[key]);
        }).join(',') + '}';
      }
      if (typeof value === 'number') return String(Number(value.toPrecision(14)));
      return JSON.stringify(value);
    }

    /** How many of these came back from the bank as they were sent. */
    async function copyBatchToBank(batch) {
      try {
        const answer = await postToBridge('/api/bank/import-presets', { presets: batch });
        const stored = (answer && answer.stored) || [];
        return batch.filter(function (preset, i) {
          return stored[i] && stored[i].preset && comparableJson(stored[i].preset) === comparableJson(preset);
        }).length;
      } catch (err) {
        // 400: one of them cannot be read there, and it must not keep the others out.
        if (batch.length === 1 || !String(err && err.message).includes('(400)')) return 0;
        let kept = 0;
        for (const preset of batch) kept += await copyBatchToBank([preset]);
        return kept;
      }
    }

    /**
     * Copies the presets to the bank at every opening. What the bank has already
     * makes no doubles there, and a bank that was lost fills again by itself. The
     * mark is the time of the last copy where each preset came back as it was sent.
     */
    async function importPresetsToBank() {
      try {
        if (!getBridgeToken()) return;
        const presets = presetsOfThisBrowser();
        if (!presets.length) return;

        let kept = 0;
        for (let from = 0; from < presets.length;) {
          let to = from + 1;
          let size = JSON.stringify(presets[from]).length;
          while (to < presets.length && to - from < BANK_BATCH_PRESETS && (size += JSON.stringify(presets[to]).length) <= BANK_BATCH_CHARS) to++;
          kept += await copyBatchToBank(presets.slice(from, to));
          from = to;
        }

        if (kept === presets.length) localStorage.setItem(PRESETS_IN_BANK, new Date().toISOString());
        else console.warn('Graphics bank: ' + (presets.length - kept) + ' of ' + presets.length + ' presets were not copied. They are safe in this browser.');
      } catch (err) {
        console.warn('Graphics bank: the presets were not copied.', err);
      }
    }

    /** After a save in this browser. A failure here only means that the next opening copies again. */
    async function savePresetToBank(preset) {
      try {
        await postToBridge('/api/bank/save-preset', preset);
      } catch (err) {
        localStorage.removeItem(PRESETS_IN_BANK);
        console.warn('Graphics bank: the preset is saved in this browser only.', err);
      }
    }

