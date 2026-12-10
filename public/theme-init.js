(function () {
  try {
    var mode = null;
    var palette = null;
    var rawV2 = localStorage.getItem('inasset_appearance_v2');
    if (rawV2) {
      var parsed = JSON.parse(rawV2);
      if (parsed && typeof parsed === 'object') {
        mode = parsed.mode;
        palette = parsed.paletteId;
      }
    }
    if (!mode) {
      mode = localStorage.getItem('inasset_theme') || 'light';
    }
    var isDark =
      mode === 'dark' ||
      (mode === 'system' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (isDark) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    if (palette && /^[a-z_]{3,40}$/.test(palette)) {
      document.documentElement.setAttribute('data-ap-palette', palette);
    }
  } catch (e) {}
})();
