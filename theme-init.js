/* Applies the saved theme before first paint so light mode doesn't flash dark.
   app.js re-validates against the real theme list. */
(function () {
  var root = document.documentElement;
  var theme = 'reckoner';
  var mode = 'dark';
  try {
    var savedTheme = window.localStorage.getItem('reckoner.theme');
    var savedMode = window.localStorage.getItem('reckoner.mode');
    if (savedTheme && /^[a-z]+$/.test(savedTheme)) theme = savedTheme;
    if (savedMode === 'light' || savedMode === 'dark') mode = savedMode;
  } catch (err) { /* storage blocked: stay on defaults */ }
  root.setAttribute('data-theme', theme);
  root.setAttribute('data-mode', mode);
})();
