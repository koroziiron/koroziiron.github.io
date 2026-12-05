// Тема оформления: загружается в <head> до отрисовки, чтобы не мигал фон.
// Выбор хранится в localStorage; по умолчанию — тёмная.
(function () {
  var KEY = 'kp_theme';
  var root = document.documentElement;
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) {}
  root.dataset.theme = saved === 'light' ? 'light' : 'dark';

  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('#theme-btn');
    if (!btn) return;
    var next = root.dataset.theme === 'light' ? 'dark' : 'light';
    root.dataset.theme = next;
    try { localStorage.setItem(KEY, next); } catch (err) {}
  });
})();
