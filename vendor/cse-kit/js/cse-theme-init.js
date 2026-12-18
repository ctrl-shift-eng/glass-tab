(function () {
  try {
    var saved = window.localStorage.getItem("cse-theme");
    var root = document.documentElement;
    if (saved === "light" || saved === "dark") {
      root.setAttribute("data-theme", saved);
    } else {
      var cur = root.getAttribute("data-theme");
      if (cur === "light" || cur === "dark") {
        root.removeAttribute("data-theme");
      }
    }
  } catch (_err) {
    /* localStorage unavailable (e.g. strict sandbox) */
  }
})();
