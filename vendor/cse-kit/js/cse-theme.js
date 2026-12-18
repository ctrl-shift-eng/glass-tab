/* Ctrl Shift Engineering — Theme controller and lightweight UI helpers (zero dependencies) */
(function (globalScope) {
  "use strict";

  var STORAGE_KEY = "cse-theme";
  var VALID_MODES = { system: true, light: true, dark: true };
  var listeners = [];

  function safeGetStorage() {
    try {
      var val = globalScope.localStorage.getItem(STORAGE_KEY);
      if (val === "light" || val === "dark") {
        return val;
      }
      return "system";
    } catch (_err) {
      return "system";
    }
  }

  function safeSetStorage(mode) {
    try {
      if (mode === "system") {
        globalScope.localStorage.removeItem(STORAGE_KEY);
      } else {
        globalScope.localStorage.setItem(STORAGE_KEY, mode);
      }
    } catch (_err) {
      /* ignore storage errors */
    }
  }

  function getMediaQuery() {
    if (typeof globalScope.matchMedia === "function") {
      return globalScope.matchMedia("(prefers-color-scheme: dark)");
    }
    return null;
  }

  function resolveTheme(mode) {
    if (mode === "light" || mode === "dark") {
      return mode;
    }
    var mq = getMediaQuery();
    return mq && mq.matches ? "dark" : "light";
  }

  function applyDom(mode) {
    var root = document.documentElement;
    if (mode === "light" || mode === "dark") {
      root.setAttribute("data-theme", mode);
    } else {
      var cur = root.getAttribute("data-theme");
      if (cur === "light" || cur === "dark") {
        root.removeAttribute("data-theme");
      }
    }
    syncToggles(mode);
  }

  function syncToggles(mode) {
    var current = mode || getTheme();
    var resolved = resolveTheme(current);
    var hosts = document.querySelectorAll("[data-cse-theme-toggle]");
    for (var i = 0; i < hosts.length; i += 1) {
      var host = hosts[i];
      host.setAttribute("data-cse-theme-current", current);
      host.setAttribute("data-cse-theme-resolved", resolved);
      var buttons = host.querySelectorAll("[data-cse-theme-value]");
      if (buttons.length > 0) {
        for (var j = 0; j < buttons.length; j += 1) {
          var btn = buttons[j];
          var val = btn.getAttribute("data-cse-theme-value");
          var active = val === current;
          btn.setAttribute("aria-pressed", active ? "true" : "false");
          if (active) {
            btn.classList.add("cse-is-selected");
          } else {
            btn.classList.remove("cse-is-selected");
          }
        }
      } else if (host.tagName === "BUTTON") {
        host.setAttribute(
          "aria-label",
          "Theme: " + current + " (" + resolved + "). Activate to switch."
        );
      }
    }
  }

  function notify(mode) {
    var detail = { mode: mode, resolved: resolveTheme(mode) };
    for (var i = 0; i < listeners.length; i += 1) {
      try {
        listeners[i](detail);
      } catch (_err) {
        /* isolate subscriber errors */
      }
    }
    if (typeof CustomEvent === "function") {
      document.dispatchEvent(new CustomEvent("cse:theme-change", { detail: detail }));
    }
  }

  function getTheme() {
    return safeGetStorage();
  }

  function setTheme(mode) {
    var next = VALID_MODES[mode] ? mode : "system";
    safeSetStorage(next);
    applyDom(next);
    notify(next);
    return next;
  }

  function cycleTheme() {
    var cur = getTheme();
    if (cur === "system") return setTheme("light");
    if (cur === "light") return setTheme("dark");
    return setTheme("system");
  }

  function wireControls() {
    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      var valueBtn = target.closest("[data-cse-theme-toggle] [data-cse-theme-value]");
      if (valueBtn) {
        var host = valueBtn.closest("[data-cse-theme-toggle]");
        if (host && host.getAttribute("data-cse-theme-controlled") === "true") {
          return;
        }
        var next = valueBtn.getAttribute("data-cse-theme-value");
        if (next && VALID_MODES[next]) {
          setTheme(next);
        }
        return;
      }
      var singleToggle = target.closest("button[data-cse-theme-toggle]");
      if (
        singleToggle &&
        singleToggle.getAttribute("data-cse-theme-controlled") !== "true" &&
        singleToggle.querySelectorAll("[data-cse-theme-value]").length === 0
      ) {
        cycleTheme();
      }
    });

    var mq = getMediaQuery();
    if (mq && typeof mq.addEventListener === "function") {
      mq.addEventListener("change", function () {
        if (getTheme() === "system") {
          syncToggles("system");
          notify("system");
        }
      });
    }

    if (typeof globalScope.addEventListener === "function") {
      globalScope.addEventListener("storage", function (event) {
        if (!event || event.key === STORAGE_KEY || event.key === null) {
          var next = getTheme();
          applyDom(next);
          notify(next);
        }
      });
    }
  }

  /* Accessible dialog helper: traps Tab inside open <dialog>, Escape closes, returns focus */
  var dialogTriggers = typeof WeakMap === "function" ? new WeakMap() : null;

  function getFocusable(container) {
    var selector = [
      "a[href]",
      "button:not([disabled])",
      "input:not([disabled]):not([type='hidden'])",
      "select:not([disabled])",
      "textarea:not([disabled])",
      "[tabindex]:not([tabindex='-1'])"
    ].join(",");
    var nodes = container.querySelectorAll(selector);
    var out = [];
    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      if (el.offsetParent !== null || el === document.activeElement) {
        out.push(el);
      }
    }
    return out;
  }

  function openDialog(dialog, trigger) {
    if (!dialog || typeof dialog.showModal !== "function") return;
    if (dialogTriggers) {
      dialogTriggers.set(dialog, trigger || document.activeElement);
    }
    if (!dialog.open) {
      dialog.showModal();
    }
    var focusables = getFocusable(dialog);
    if (focusables.length > 0) {
      focusables[0].focus();
    }
  }

  function closeDialog(dialog) {
    if (!dialog) return;
    if (dialog.open && typeof dialog.close === "function") {
      dialog.close();
    }
    if (dialogTriggers) {
      var prev = dialogTriggers.get(dialog);
      dialogTriggers.delete(dialog);
      if (prev && typeof prev.focus === "function") {
        prev.focus();
      }
    }
  }

  function wireDialogs() {
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Tab") return;
      var openDialogs = document.querySelectorAll("dialog.cse-dialog[open]");
      if (openDialogs.length === 0) return;
      var topDialog = openDialogs[openDialogs.length - 1];
      var focusables = getFocusable(topDialog);
      if (focusables.length === 0) return;
      var first = focusables[0];
      var last = focusables[focusables.length - 1];
      if (event.shiftKey) {
        if (document.activeElement === first || !topDialog.contains(document.activeElement)) {
          event.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !topDialog.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    });

    document.addEventListener(
      "close",
      function (event) {
        var target = event.target;
        if (target && target.tagName === "DIALOG" && target.classList.contains("cse-dialog")) {
          if (dialogTriggers) {
            var prev = dialogTriggers.get(target);
            dialogTriggers.delete(target);
            if (prev && typeof prev.focus === "function") {
              prev.focus();
            }
          }
        }
      },
      true
    );

    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      var closer = target.closest("[data-cse-dialog-close]");
      if (closer) {
        var dlg = closer.closest("dialog.cse-dialog");
        if (dlg && !dlg.hasAttribute("data-cse-dialog-managed")) {
          closeDialog(dlg);
        }
      }
    });
  }

  /* Accessible tablist activation and keyboard navigation */
  function isDisabledEl(el) {
    return Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
  }

  function activateTab(chosen) {
    if (!chosen || isDisabledEl(chosen)) return;
    var tablist = chosen.closest('[role="tablist"]');
    if (!tablist) return;
    var tabs = Array.prototype.slice.call(tablist.querySelectorAll('[role="tab"].cse-tab'));
    for (var i = 0; i < tabs.length; i += 1) {
      var tab = tabs[i];
      var active = tab === chosen;
      tab.setAttribute("aria-selected", active ? "true" : "false");
      if (!isDisabledEl(tab)) {
        tab.setAttribute("tabindex", active ? "0" : "-1");
      } else {
        tab.setAttribute("tabindex", "-1");
      }
      var panelId = tab.getAttribute("aria-controls");
      var panel = panelId ? document.getElementById(panelId) : null;
      if (panel) {
        panel.hidden = !active;
      }
    }
    if (typeof CustomEvent === "function") {
      tablist.dispatchEvent(
        new CustomEvent("cse:tab-change", {
          bubbles: true,
          detail: { tab: chosen, panelId: chosen.getAttribute("aria-controls") }
        })
      );
    }
  }

  function syncTablists() {
    var lists = document.querySelectorAll('[role="tablist"]:not([data-cse-tabs-managed])');
    for (var i = 0; i < lists.length; i += 1) {
      var tablist = lists[i];
      var tabs = Array.prototype.slice.call(tablist.querySelectorAll('[role="tab"].cse-tab'));
      var enabled = tabs.filter(function (t) { return !isDisabledEl(t); });
      if (enabled.length === 0) continue;
      var selected = enabled.find(function (t) { return t.getAttribute("aria-selected") === "true"; }) || enabled[0];
      for (var j = 0; j < tabs.length; j += 1) {
        var tab = tabs[j];
        var active = tab === selected;
        tab.setAttribute("aria-selected", active ? "true" : "false");
        tab.setAttribute("tabindex", active ? "0" : "-1");
        var panelId = tab.getAttribute("aria-controls");
        var panel = panelId ? document.getElementById(panelId) : null;
        if (panel) {
          panel.hidden = !active;
        }
      }
    }
  }

  function wireTabs() {
    syncTablists();

    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      var tab = target.closest('[role="tab"].cse-tab');
      if (!tab || isDisabledEl(tab)) return;
      var tablist = tab.closest('[role="tablist"]');
      if (!tablist || tablist.hasAttribute("data-cse-tabs-managed")) return;
      activateTab(tab);
    });

    document.addEventListener("keydown", function (event) {
      if (event.defaultPrevented) return;
      var target = event.target;
      if (!target || !target.matches || !target.matches('[role="tab"].cse-tab')) return;
      var tablist = target.closest('[role="tablist"]');
      if (!tablist || tablist.hasAttribute("data-cse-tabs-managed")) return;
      var tabs = Array.prototype.slice.call(
        tablist.querySelectorAll('[role="tab"].cse-tab')
      ).filter(function (t) { return !isDisabledEl(t); });
      var idx = tabs.indexOf(target);
      if (idx === -1) return;
      var nextIdx = -1;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      if (event.key === "Home") nextIdx = 0;
      if (event.key === "End") nextIdx = tabs.length - 1;
      if (nextIdx !== -1) {
        event.preventDefault();
        tabs[nextIdx].focus();
        tabs[nextIdx].click();
      }
    });
  }

  /* Accessible listbox activation, roving tabindex, and ArrowUp/ArrowDown/Home/End navigation */
  function getEnabledOptions(listbox) {
    return Array.prototype.slice
      .call(listbox.querySelectorAll('[role="option"]'))
      .filter(function (el) { return !isDisabledEl(el); });
  }

  function syncListbox(listbox) {
    if (!listbox || listbox.hasAttribute("data-cse-listbox-managed")) return;
    var all = Array.prototype.slice.call(listbox.querySelectorAll('[role="option"]'));
    var enabled = getEnabledOptions(listbox);
    if (enabled.length === 0) return;
    var selected =
      enabled.find(function (opt) { return opt.getAttribute("aria-selected") === "true"; }) ||
      enabled[0];
    for (var i = 0; i < all.length; i += 1) {
      var opt = all[i];
      var isFocusTarget = opt === selected;
      if (!isDisabledEl(opt)) {
        opt.setAttribute("tabindex", isFocusTarget ? "0" : "-1");
      } else {
        opt.removeAttribute("tabindex");
      }
    }
  }

  function activateOption(chosen) {
    if (!chosen || isDisabledEl(chosen)) return;
    var listbox = chosen.closest('[role="listbox"]');
    if (!listbox) return;
    var all = Array.prototype.slice.call(listbox.querySelectorAll('[role="option"]'));
    for (var i = 0; i < all.length; i += 1) {
      var opt = all[i];
      var active = opt === chosen;
      opt.setAttribute("aria-selected", active ? "true" : "false");
      if (active) {
        opt.classList.add("cse-is-selected");
      } else {
        opt.classList.remove("cse-is-selected");
      }
      if (!isDisabledEl(opt)) {
        opt.setAttribute("tabindex", active ? "0" : "-1");
      }
    }
    if (typeof CustomEvent === "function") {
      listbox.dispatchEvent(
        new CustomEvent("cse:listbox-change", {
          bubbles: true,
          detail: { option: chosen }
        })
      );
    }
  }

  function wireListboxes() {
    var listboxes = document.querySelectorAll('[role="listbox"].cse-list:not([data-cse-listbox-managed])');
    for (var i = 0; i < listboxes.length; i += 1) {
      syncListbox(listboxes[i]);
    }

    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || typeof target.closest !== "function") return;
      var opt = target.closest('[role="listbox"].cse-list [role="option"]');
      if (!opt || isDisabledEl(opt)) return;
      var listbox = opt.closest('[role="listbox"]');
      if (!listbox || listbox.hasAttribute("data-cse-listbox-managed")) return;
      activateOption(opt);
    });

    document.addEventListener("keydown", function (event) {
      if (event.defaultPrevented) return;
      var target = event.target;
      if (!target || !target.matches || !target.matches('[role="listbox"].cse-list [role="option"]')) {
        return;
      }
      var listbox = target.closest('[role="listbox"]');
      if (!listbox || listbox.hasAttribute("data-cse-listbox-managed")) return;
      var opts = getEnabledOptions(listbox);
      var idx = opts.indexOf(target);
      if (idx === -1) return;
      var nextIdx = -1;
      if (event.key === "ArrowDown") nextIdx = (idx + 1) % opts.length;
      if (event.key === "ArrowUp") nextIdx = (idx - 1 + opts.length) % opts.length;
      if (event.key === "Home") nextIdx = 0;
      if (event.key === "End") nextIdx = opts.length - 1;
      if (nextIdx !== -1) {
        event.preventDefault();
        var nextOpt = opts[nextIdx];
        nextOpt.focus();
        nextOpt.click();
      }
    });
  }

  function init() {
    applyDom(getTheme());
    wireControls();
    wireDialogs();
    wireTabs();
    wireListboxes();
  }

  var api = {
    get: getTheme,
    resolved: function () {
      return resolveTheme(getTheme());
    },
    set: setTheme,
    sync: function () {
      syncToggles(getTheme());
    },
    subscribe: function (fn) {
      if (typeof fn === "function") {
        listeners.push(fn);
      }
      return function unsubscribe() {
        var idx = listeners.indexOf(fn);
        if (idx !== -1) listeners.splice(idx, 1);
      };
    }
  };

  globalScope.CSE = globalScope.CSE || {};
  globalScope.CSE.theme = api;
  globalScope.CSE.dialog = { open: openDialog, close: closeDialog };
  globalScope.CSE.tabs = { activate: activateTab, sync: syncTablists };
  globalScope.CSE.listbox = { activate: activateOption, sync: syncListbox };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})(typeof window !== "undefined" ? window : globalThis);
