    // =========================================================================
    // STATE STORE, the part of the workstation: reading the rail, writing a
    // preset, undo and redo. The state itself is in core/store.js.
    // =========================================================================

    /** Sets many keys at once. @returns {string[]} the keys that changed. */
    function stateSetMany(values) {
      const changed = [];
      Object.keys(values).forEach(function (key) {
        if (stateSet(key, values[key])) changed.push(key);
      });
      return changed;
    }

    /** Pulls the current control values into the state. */
    function readStateFromDom() {
      CONTROL_SCHEMA.forEach(function (entry) {
        const accessor = STATE_ACCESSORS[entry.key];
        if (accessor) {
          cgState[entry.key] = coerceValue(entry, accessor.read());
          return;
        }
        if (!entry.control) return;
        const el = document.getElementById(entry.control);
        if (!el) return;
        cgState[entry.key] = coerceValue(entry, entry.type === 'bool' ? el.checked : el.value);
      });
      return cgState;
    }

    // -------------------------------------------------------------------------
    // Preset round trip
    // -------------------------------------------------------------------------

    /**
     * Serialises the state to a preset.
     *
     * Every entry writes its canonical key and every legacy alias, because
     * operators have presets in localStorage under the old names and PlayOut's
     * updateCgAdvisoryFromDeployedPreset reads the flat names today. Adding a
     * key never renames one.
     */
    function stateToPreset(extra) {
      const preset = {};
      Object.keys(cgPassthrough).forEach(function (k) { preset[k] = cgPassthrough[k]; });

      CONTROL_SCHEMA.forEach(function (entry) {
        const value = cgState[entry.key];
        writePresetPath(preset, entry.preset, value);
        (entry.legacy || []).forEach(function (alias) { writePresetPath(preset, alias, value); });
      });

      // Artwork rides along with the look it belongs to.
      const assets = getPresetAssets();
      if (assets && Object.keys(assets).length) preset.assets = assets;

      if (extra) Object.keys(extra).forEach(function (k) { preset[k] = extra[k]; });
      return preset;
    }

    // -------------------------------------------------------------------------
    // Undo / redo
    // -------------------------------------------------------------------------

    const UNDO_LIMIT = 200;
    const undoStack = [];
    const redoStack = [];

    /** Snapshots the state so a later undo can put it back. */
    function pushUndoSnapshot(label) {
      undoStack.push({ label: label || 'Change', values: Object.assign({}, cgState) });
      if (undoStack.length > UNDO_LIMIT) undoStack.shift();
      redoStack.length = 0;
    }

    function restoreSnapshot(snapshot) {
      const changed = [];
      Object.keys(snapshot.values).forEach(function (key) {
        if (cgState[key] !== snapshot.values[key]) {
          cgState[key] = snapshot.values[key];
          changed.push(key);
        }
      });
      writeStateToDom(changed);
      renderState(changed);
      replayTimeline();
    }

    function undoState() {
      const snapshot = undoStack.pop();
      if (!snapshot) return false;
      redoStack.push({ label: snapshot.label, values: Object.assign({}, cgState) });
      restoreSnapshot(snapshot);
      return true;
    }

    function redoState() {
      const snapshot = redoStack.pop();
      if (!snapshot) return false;
      undoStack.push({ label: snapshot.label, values: Object.assign({}, cgState) });
      restoreSnapshot(snapshot);
      return true;
    }

    /** Writes a possibly dotted preset key, creating the intermediate objects. */
    function writePresetPath(obj, path, value) {
      const parts = path.split('.');
      if (parts.some(function (p) { return p === '__proto__' || p === 'constructor' || p === 'prototype'; })) return;
      let cur = obj;
      for (let i = 0; i < parts.length - 1; i++) {
        if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = value;
    }
