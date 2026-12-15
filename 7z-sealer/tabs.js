// Mode tab switching, kept in its own small file so the tabs keep working
// even if a cached older app.js is served alongside a newer index.html.
// Loaded with a version query from index.html; bump it together with app.js.
(function () {
  var tabSeal = document.getElementById("tab-seal");
  var tabOpen = document.getElementById("tab-open");
  var sealPanel = document.getElementById("seal-panel");
  var openPanel = document.getElementById("open-panel");
  if (!tabSeal || !tabOpen || !sealPanel || !openPanel) return;

  function setMode(mode) {
    var opening = mode === "open";
    tabSeal.setAttribute("aria-selected", String(!opening));
    tabOpen.setAttribute("aria-selected", String(opening));
    sealPanel.hidden = opening;
    openPanel.hidden = !opening;
  }

  tabSeal.addEventListener("click", function () { setMode("seal"); });
  tabOpen.addEventListener("click", function () { setMode("open"); });
})();
