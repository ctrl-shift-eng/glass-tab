// src/react/types.ts
function joinClassNames(parts) {
  return parts.filter(Boolean).join(" ");
}

// src/react/controls.tsx
import { jsx, jsxs } from "react/jsx-runtime";
function Button(props) {
  const {
    variant = "secondary",
    size = "md",
    iconOnly = false,
    pressed,
    selected,
    className,
    type = "button",
    children,
    ...rest
  } = props;
  const classes = joinClassNames([
    "cse-btn",
    variant === "primary" ? "cse-btn-primary" : null,
    variant === "signal" ? "cse-btn-signal" : null,
    variant === "ghost" ? "cse-btn-ghost" : null,
    size === "sm" ? "cse-btn-sm" : null,
    size === "lg" ? "cse-btn-lg" : null,
    iconOnly ? "cse-btn-icon" : null,
    pressed ? "cse-is-pressed" : null,
    selected ? "cse-is-selected" : null,
    className
  ]);
  return /* @__PURE__ */ jsx(
    "button",
    {
      type,
      className: classes,
      "aria-pressed": typeof pressed === "boolean" ? pressed : rest["aria-pressed"],
      ...rest,
      children
    }
  );
}
function Tag(props) {
  const { variant = "default", className, children } = props;
  const classes = joinClassNames([
    "cse-tag",
    variant === "accent" ? "cse-tag-accent" : null,
    variant === "highlight" ? "cse-tag-highlight" : null,
    variant === "signal" ? "cse-tag-signal" : null,
    variant === "outline" ? "cse-tag-outline" : null,
    className
  ]);
  return /* @__PURE__ */ jsx("span", { className: classes, children });
}
function Keycap(props) {
  const { cell = false, className, children } = props;
  return /* @__PURE__ */ jsx("kbd", { className: joinClassNames(["cse-keycap", cell ? "cse-keycap-cell" : null, className]), children });
}
function Input(props) {
  const { compact = false, mono = false, invalid = false, className, ...rest } = props;
  return /* @__PURE__ */ jsx(
    "input",
    {
      className: joinClassNames([
        "cse-input",
        compact ? "cse-input-sm" : null,
        mono ? "cse-input-mono" : null,
        className
      ]),
      "aria-invalid": invalid ? true : rest["aria-invalid"],
      ...rest
    }
  );
}
function TextField(props) {
  const { id, label, hint, error, invalid, ...inputProps } = props;
  const hintId = hint ? `${id}-hint` : void 0;
  const errorId = error ? `${id}-error` : void 0;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || void 0;
  return /* @__PURE__ */ jsxs("div", { className: "cse-field", children: [
    /* @__PURE__ */ jsx("label", { className: "cse-field-label", htmlFor: id, children: label }),
    /* @__PURE__ */ jsx(
      Input,
      {
        id,
        invalid: Boolean(error) || Boolean(invalid),
        "aria-describedby": describedBy,
        ...inputProps
      }
    ),
    error ? /* @__PURE__ */ jsx("span", { id: errorId, className: "cse-field-error", role: "alert", children: error }) : null,
    hint ? /* @__PURE__ */ jsx("span", { id: hintId, className: "cse-field-hint", children: hint }) : null
  ] });
}
function SearchField(props) {
  const {
    id,
    label = "Search",
    value,
    placeholder = "Filter items...",
    disabled = false,
    onChange,
    onClear
  } = props;
  function handleChange(event) {
    onChange(event.target.value);
  }
  function handleClear() {
    if (onClear) {
      onClear();
    } else {
      onChange("");
    }
  }
  return /* @__PURE__ */ jsxs("div", { className: "cse-field", children: [
    /* @__PURE__ */ jsx("label", { className: "cse-sr-only", htmlFor: id, children: label }),
    /* @__PURE__ */ jsxs("div", { className: "cse-search", children: [
      /* @__PURE__ */ jsx("span", { className: "cse-search-icon", "aria-hidden": "true", children: /* @__PURE__ */ jsxs(
        "svg",
        {
          className: "cse-icon",
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          children: [
            /* @__PURE__ */ jsx("circle", { cx: "11", cy: "11", r: "8" }),
            /* @__PURE__ */ jsx("path", { d: "m21 21-4.3-4.3" })
          ]
        }
      ) }),
      /* @__PURE__ */ jsx(
        "input",
        {
          id,
          type: "search",
          className: "cse-input cse-search-input",
          value,
          placeholder,
          disabled,
          onChange: handleChange
        }
      ),
      value.length > 0 ? /* @__PURE__ */ jsx(
        Button,
        {
          variant: "ghost",
          size: "sm",
          iconOnly: true,
          className: "cse-search-clear",
          "aria-label": "Clear search",
          disabled,
          onClick: handleClear,
          children: /* @__PURE__ */ jsxs(
            "svg",
            {
              className: "cse-icon",
              viewBox: "0 0 24 24",
              fill: "none",
              stroke: "currentColor",
              strokeWidth: 1.5,
              strokeLinecap: "round",
              strokeLinejoin: "round",
              "aria-hidden": "true",
              children: [
                /* @__PURE__ */ jsx("path", { d: "M18 6 6 18" }),
                /* @__PURE__ */ jsx("path", { d: "m6 6 12 12" })
              ]
            }
          )
        }
      ) : null
    ] })
  ] });
}
function Select(props) {
  const { id, label, options, compact = false, className, ...rest } = props;
  return /* @__PURE__ */ jsxs("div", { className: "cse-field", children: [
    /* @__PURE__ */ jsx("label", { className: "cse-field-label", htmlFor: id, children: label }),
    /* @__PURE__ */ jsx(
      "select",
      {
        id,
        className: joinClassNames(["cse-select", compact ? "cse-select-sm" : null, className]),
        ...rest,
        children: options.map((opt) => /* @__PURE__ */ jsx("option", { value: opt.value, disabled: opt.disabled, children: opt.label }, opt.value))
      }
    )
  ] });
}
function Checkbox(props) {
  const { label, disabled = false, className, ...rest } = props;
  return /* @__PURE__ */ jsxs("label", { className: joinClassNames(["cse-choice", disabled ? "cse-choice-disabled" : null, className]), children: [
    /* @__PURE__ */ jsx("input", { type: "checkbox", className: "cse-checkbox-input", disabled, ...rest }),
    /* @__PURE__ */ jsx("span", { children: label })
  ] });
}
function Radio(props) {
  const { label, disabled = false, className, ...rest } = props;
  return /* @__PURE__ */ jsxs("label", { className: joinClassNames(["cse-choice", disabled ? "cse-choice-disabled" : null, className]), children: [
    /* @__PURE__ */ jsx("input", { type: "radio", className: "cse-radio-input", disabled, ...rest }),
    /* @__PURE__ */ jsx("span", { children: label })
  ] });
}
function Switch(props) {
  const { id, label, checked, disabled = false, onChange } = props;
  return /* @__PURE__ */ jsxs(
    "button",
    {
      id,
      type: "button",
      role: "switch",
      "aria-checked": checked,
      disabled,
      className: "cse-switch",
      onClick: () => onChange(!checked),
      children: [
        /* @__PURE__ */ jsx("span", { className: "cse-switch-track", "aria-hidden": "true", children: /* @__PURE__ */ jsx("span", { className: "cse-switch-thumb" }) }),
        /* @__PURE__ */ jsx("span", { children: label })
      ]
    }
  );
}
function Slider(props) {
  const { id, label, readout, className, ...rest } = props;
  return /* @__PURE__ */ jsxs("div", { className: "cse-field", children: [
    /* @__PURE__ */ jsxs("div", { className: "cse-row-between", children: [
      /* @__PURE__ */ jsx("label", { className: "cse-field-label", htmlFor: id, children: label }),
      readout ? /* @__PURE__ */ jsx("span", { className: "cse-caption", children: readout }) : null
    ] }),
    /* @__PURE__ */ jsx(
      "input",
      {
        id,
        type: "range",
        className: joinClassNames(["cse-slider", className]),
        ...rest
      }
    )
  ] });
}
function ThemeToggle(props) {
  const { mode = "system", onChange, className } = props;
  const items = [
    { value: "system", label: "System" },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" }
  ];
  return /* @__PURE__ */ jsx(
    "div",
    {
      className: joinClassNames(["cse-theme-toggle", className]),
      role: "group",
      "aria-label": "Theme",
      "data-cse-theme-toggle": "",
      "data-cse-theme-controlled": onChange ? "true" : void 0,
      "data-cse-theme-current": mode,
      children: items.map((item) => /* @__PURE__ */ jsx(
        "button",
        {
          type: "button",
          className: joinClassNames([
            "cse-theme-btn",
            mode === item.value ? "cse-is-selected" : null
          ]),
          "data-cse-theme-value": item.value,
          "aria-pressed": mode === item.value,
          onClick: () => {
            if (onChange) onChange(item.value);
          },
          children: item.label
        },
        item.value
      ))
    }
  );
}

// src/react/surfaces.tsx
import {
  Children,
  Fragment,
  cloneElement,
  isValidElement,
  useEffect,
  useRef,
  useState
} from "react";
import { jsx as jsx2, jsxs as jsxs2 } from "react/jsx-runtime";
function DataPlate(props) {
  const { title, eyebrow, code, fields, hazard = false, footer, className } = props;
  return /* @__PURE__ */ jsxs2("section", { className: joinClassNames(["cse-plate", className]), children: [
    /* @__PURE__ */ jsxs2("div", { className: "cse-plate-head", children: [
      /* @__PURE__ */ jsxs2("div", { children: [
        eyebrow ? /* @__PURE__ */ jsx2("div", { className: "cse-label cse-muted", children: eyebrow }) : null,
        /* @__PURE__ */ jsx2("h3", { className: "cse-plate-title", children: title })
      ] }),
      code ? /* @__PURE__ */ jsx2("span", { className: "cse-tag cse-tag-outline", children: code }) : null
    ] }),
    hazard ? /* @__PURE__ */ jsx2("div", { className: "cse-hazard", "aria-hidden": "true" }) : null,
    /* @__PURE__ */ jsx2("dl", { className: "cse-plate-grid", children: fields.map((field) => /* @__PURE__ */ jsxs2("div", { className: "cse-plate-cell", children: [
      /* @__PURE__ */ jsx2("dt", { className: "cse-plate-term", children: field.label }),
      /* @__PURE__ */ jsx2("dd", { className: "cse-plate-value", children: field.value })
    ] }, field.label)) }),
    footer ? /* @__PURE__ */ jsx2("div", { className: "cse-plate-foot cse-caption", children: footer }) : null
  ] });
}
function Panel(props) {
  const { title, eyebrow, actions, footer, sunken = false, className, children } = props;
  return /* @__PURE__ */ jsxs2("section", { className: joinClassNames(["cse-panel", sunken ? "cse-panel-sunken" : null, className]), children: [
    title || actions || eyebrow ? /* @__PURE__ */ jsxs2("header", { className: "cse-panel-header", children: [
      /* @__PURE__ */ jsxs2("div", { children: [
        eyebrow ? /* @__PURE__ */ jsx2("div", { className: "cse-label cse-muted", children: eyebrow }) : null,
        title ? /* @__PURE__ */ jsx2("h2", { className: "cse-heading-3", children: title }) : null
      ] }),
      actions ? /* @__PURE__ */ jsx2("div", { className: "cse-row", children: actions }) : null
    ] }) : null,
    /* @__PURE__ */ jsx2("div", { className: "cse-panel-body", children }),
    footer ? /* @__PURE__ */ jsx2("footer", { className: "cse-panel-footer", children: footer }) : null
  ] });
}
function Toolbar(props) {
  const { label, className, children } = props;
  return /* @__PURE__ */ jsx2("div", { role: "toolbar", "aria-label": label, className: joinClassNames(["cse-toolbar", className]), children });
}
function Tabs(props) {
  const { idPrefix, label, tabs, activeId, onChange, className } = props;
  function handleKeyDown(event, index) {
    const enabled = tabs.map((t, i) => ({ tab: t, i })).filter((entry) => !entry.tab.disabled);
    const pos = enabled.findIndex((entry) => entry.i === index);
    if (pos === -1) return;
    let targetPos = -1;
    if (event.key === "ArrowRight") targetPos = (pos + 1) % enabled.length;
    if (event.key === "ArrowLeft") targetPos = (pos - 1 + enabled.length) % enabled.length;
    if (event.key === "Home") targetPos = 0;
    if (event.key === "End") targetPos = enabled.length - 1;
    if (targetPos !== -1) {
      event.preventDefault();
      const next = enabled[targetPos].tab;
      onChange(next.id);
      const nextEl = document.getElementById(`${idPrefix}-tab-${next.id}`);
      if (nextEl) nextEl.focus();
    }
  }
  return /* @__PURE__ */ jsxs2("div", { className: joinClassNames(["cse-tabs", className]), children: [
    /* @__PURE__ */ jsx2("div", { className: "cse-tablist", role: "tablist", "aria-label": label, "data-cse-tabs-managed": "", children: tabs.map((tab, index) => {
      const isSelected = tab.id === activeId;
      return /* @__PURE__ */ jsx2(
        "button",
        {
          id: `${idPrefix}-tab-${tab.id}`,
          type: "button",
          role: "tab",
          className: "cse-tab",
          "aria-selected": isSelected,
          "aria-controls": `${idPrefix}-panel-${tab.id}`,
          tabIndex: isSelected ? 0 : -1,
          disabled: tab.disabled,
          onClick: () => onChange(tab.id),
          onKeyDown: (event) => handleKeyDown(event, index),
          children: tab.label
        },
        tab.id
      );
    }) }),
    tabs.map((tab) => {
      const isSelected = tab.id === activeId;
      return /* @__PURE__ */ jsx2(
        "div",
        {
          id: `${idPrefix}-panel-${tab.id}`,
          role: "tabpanel",
          "aria-labelledby": `${idPrefix}-tab-${tab.id}`,
          className: "cse-tabpanel",
          hidden: !isSelected,
          children: isSelected ? tab.content : null
        },
        tab.id
      );
    })
  ] });
}
function Dialog(props) {
  const { id, open, title, onClose, footer, children } = props;
  const dialogRef = useRef(null);
  const previousFocusRef = useRef(null);
  const openRef = useRef(open);
  const onCloseRef = useRef(onClose);
  openRef.current = open;
  onCloseRef.current = onClose;
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    function handleNativeClose() {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected && typeof prev.focus === "function") {
        prev.focus();
      }
      if (openRef.current) {
        onCloseRef.current();
      }
    }
    dlg.addEventListener("close", handleNativeClose);
    return () => {
      dlg.removeEventListener("close", handleNativeClose);
    };
  }, []);
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      if (!dlg.open && typeof dlg.showModal === "function") {
        previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        dlg.showModal();
      }
    } else if (dlg.open && typeof dlg.close === "function") {
      dlg.close();
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected && typeof prev.focus === "function") {
        prev.focus();
      }
    }
  }, [open]);
  return /* @__PURE__ */ jsxs2(
    "dialog",
    {
      ref: dialogRef,
      id,
      className: "cse-dialog",
      "aria-labelledby": `${id}-title`,
      "data-cse-dialog-managed": "",
      onCancel: (event) => {
        event.preventDefault();
        onClose();
      },
      children: [
        /* @__PURE__ */ jsxs2("div", { className: "cse-dialog-head", children: [
          /* @__PURE__ */ jsx2("h2", { id: `${id}-title`, className: "cse-heading-3", children: title }),
          /* @__PURE__ */ jsx2(
            Button,
            {
              variant: "ghost",
              size: "sm",
              iconOnly: true,
              "aria-label": "Close dialog",
              "data-cse-dialog-close": "",
              onClick: onClose,
              children: /* @__PURE__ */ jsxs2(
                "svg",
                {
                  className: "cse-icon",
                  viewBox: "0 0 24 24",
                  fill: "none",
                  stroke: "currentColor",
                  strokeWidth: 1.5,
                  strokeLinecap: "round",
                  strokeLinejoin: "round",
                  "aria-hidden": "true",
                  children: [
                    /* @__PURE__ */ jsx2("path", { d: "M18 6 6 18" }),
                    /* @__PURE__ */ jsx2("path", { d: "m6 6 12 12" })
                  ]
                }
              )
            }
          )
        ] }),
        /* @__PURE__ */ jsx2("div", { className: "cse-dialog-body", children }),
        footer ? /* @__PURE__ */ jsx2("div", { className: "cse-dialog-foot", children: footer }) : null
      ]
    }
  );
}
function collectListItems(children, out) {
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    if (child.type === Fragment) {
      const fragProps = child.props;
      collectListItems(fragProps.children, out);
      return;
    }
    if (child.type === ListItem) {
      const itemProps = child.props;
      out.push({
        disabled: Boolean(itemProps.disabled),
        selected: Boolean(itemProps.selected)
      });
    }
  });
}
function assignListItemTabIndex(children, focusableIndex, cursor) {
  return Children.map(children, (child) => {
    if (!isValidElement(child)) return child;
    if (child.type === Fragment) {
      const fragProps = child.props;
      return cloneElement(
        child,
        void 0,
        assignListItemTabIndex(fragProps.children, focusableIndex, cursor)
      );
    }
    if (child.type === ListItem) {
      const idx = cursor.index;
      cursor.index += 1;
      const itemProps = child.props;
      if (itemProps.disabled) return child;
      return cloneElement(child, {
        tabIndex: idx === focusableIndex ? 0 : -1
      });
    }
    return child;
  });
}
function List(props) {
  const { label, className, children } = props;
  const listRef = useRef(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const items = [];
  collectListItems(children, items);
  const enabledIndices = [];
  let selectedIndex = -1;
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].disabled) continue;
    enabledIndices.push(i);
    if (selectedIndex === -1 && items[i].selected) {
      selectedIndex = i;
    }
  }
  let focusableIndex = -1;
  if (selectedIndex !== -1) {
    focusableIndex = selectedIndex;
  } else if (enabledIndices.includes(activeIndex)) {
    focusableIndex = activeIndex;
  } else if (enabledIndices.length > 0) {
    focusableIndex = enabledIndices[0];
  }
  const decoratedChildren = assignListItemTabIndex(children, focusableIndex, { index: 0 });
  function handleFocus(event) {
    const host = listRef.current;
    if (!host) return;
    const target = event.target instanceof HTMLElement ? event.target.closest('[role="option"]') : null;
    if (!target || !host.contains(target)) return;
    const allOptions = Array.from(host.querySelectorAll('[role="option"]'));
    const idx = allOptions.indexOf(target);
    if (idx !== -1 && idx !== activeIndex) {
      setActiveIndex(idx);
    }
  }
  function handleKeyDown(event) {
    const host = listRef.current;
    if (!host) return;
    const target = event.target instanceof HTMLElement ? event.target.closest('[role="option"]') : null;
    if (!target || !host.contains(target)) return;
    const enabled = Array.from(
      host.querySelectorAll('[role="option"]:not(:disabled):not([aria-disabled="true"])')
    );
    const idx = enabled.indexOf(target);
    if (idx === -1) return;
    let nextIdx = -1;
    if (event.key === "ArrowDown") nextIdx = (idx + 1) % enabled.length;
    if (event.key === "ArrowUp") nextIdx = (idx - 1 + enabled.length) % enabled.length;
    if (event.key === "Home") nextIdx = 0;
    if (event.key === "End") nextIdx = enabled.length - 1;
    if (nextIdx !== -1) {
      event.preventDefault();
      const nextEl = enabled[nextIdx];
      const allOptions = Array.from(host.querySelectorAll('[role="option"]'));
      const nextItemIndex = allOptions.indexOf(nextEl);
      if (nextItemIndex !== -1) {
        setActiveIndex(nextItemIndex);
      }
      nextEl.focus();
      nextEl.click();
    }
  }
  return /* @__PURE__ */ jsx2(
    "div",
    {
      ref: listRef,
      role: "listbox",
      "aria-label": label,
      "data-cse-listbox-managed": "",
      className: joinClassNames(["cse-list", className]),
      onFocus: handleFocus,
      onKeyDown: handleKeyDown,
      children: decoratedChildren
    }
  );
}
function ListItem(props) {
  const {
    title,
    subtitle,
    meta,
    selected = false,
    disabled = false,
    tabIndex,
    onSelect,
    className
  } = props;
  return /* @__PURE__ */ jsxs2(
    "button",
    {
      type: "button",
      role: "option",
      "aria-selected": selected,
      tabIndex: disabled ? void 0 : tabIndex ?? (selected ? 0 : -1),
      disabled,
      className: joinClassNames(["cse-list-item", selected ? "cse-is-selected" : null, className]),
      onClick: onSelect,
      children: [
        /* @__PURE__ */ jsxs2("span", { className: "cse-list-item-main", children: [
          /* @__PURE__ */ jsx2("span", { className: "cse-body-strong", children: title }),
          subtitle ? /* @__PURE__ */ jsx2("span", { className: "cse-caption cse-muted", children: subtitle }) : null
        ] }),
        meta ? /* @__PURE__ */ jsx2("span", { className: "cse-list-item-meta", children: meta }) : null
      ]
    }
  );
}

// src/react/media.tsx
import { jsx as jsx3, jsxs as jsxs3 } from "react/jsx-runtime";
function Meter(props) {
  const { label, value, max = 100, readout, zone, className } = props;
  const clamped = Math.max(0, Math.min(max, value));
  const pct = max > 0 ? Math.round(clamped / max * 100) : 0;
  const computedZone = zone ?? (pct >= 90 ? "clip" : pct >= 72 ? "hot" : "nominal");
  const zoneTag = computedZone === "clip" ? "CLIP" : computedZone === "hot" ? "HOT" : "NOM";
  return /* @__PURE__ */ jsxs3(
    "div",
    {
      className: joinClassNames(["cse-meter", className]),
      role: "meter",
      "aria-label": label,
      "aria-valuemin": 0,
      "aria-valuemax": max,
      "aria-valuenow": clamped,
      children: [
        /* @__PURE__ */ jsx3("div", { className: "cse-meter-track", children: /* @__PURE__ */ jsx3(
          "div",
          {
            className: joinClassNames([
              "cse-meter-fill",
              computedZone === "hot" ? "cse-meter-hot" : null,
              computedZone === "clip" ? "cse-meter-clip" : null
            ]),
            style: { width: `${pct}%` }
          }
        ) }),
        /* @__PURE__ */ jsx3("span", { className: "cse-meter-readout", children: readout ?? `${pct}% ${zoneTag}` })
      ]
    }
  );
}
function Transport(props) {
  const { playing, looping, position, tempo, onPlayPause, onStop, onLoopToggle, className } = props;
  return /* @__PURE__ */ jsxs3("div", { className: joinClassNames(["cse-transport", className]), role: "region", "aria-label": "Transport", children: [
    /* @__PURE__ */ jsxs3("div", { className: "cse-transport-controls", children: [
      /* @__PURE__ */ jsx3(
        Button,
        {
          variant: "primary",
          size: "sm",
          pressed: playing,
          onClick: onPlayPause,
          "aria-label": playing ? "Pause playback" : "Start playback",
          children: playing ? "Pause" : "Play"
        }
      ),
      /* @__PURE__ */ jsx3(Button, { variant: "secondary", size: "sm", onClick: onStop, "aria-label": "Stop playback", children: "Stop" }),
      /* @__PURE__ */ jsx3(
        Button,
        {
          variant: "secondary",
          size: "sm",
          pressed: looping,
          onClick: onLoopToggle,
          "aria-label": "Toggle loop",
          children: "Loop"
        }
      )
    ] }),
    /* @__PURE__ */ jsxs3("div", { className: "cse-transport-readout", children: [
      /* @__PURE__ */ jsx3("span", { children: position }),
      /* @__PURE__ */ jsx3("span", { className: "cse-muted", children: tempo })
    ] })
  ] });
}
function logoFilename(variant, resolvedTheme) {
  if (variant === "micro") {
    return resolvedTheme === "dark" || resolvedTheme === "mono-ivory" ? "cse-micro-dark.svg" : "cse-micro-light.svg";
  }
  if (variant === "mark") {
    return `cse-mark-${resolvedTheme}.svg`;
  }
  return `cse-lockup-${variant}-${resolvedTheme}.svg`;
}
function Logo(props) {
  const {
    variant = "mark",
    theme = "auto",
    size = 32,
    assetBase = "../svg",
    alt = "Ctrl Shift Engineering",
    className
  } = props;
  const effectiveVariant = variant === "mark" && size < 32 ? "micro" : variant;
  const base = assetBase.replace(/\/$/, "");
  const isSquare = effectiveVariant === "mark" || effectiveVariant === "micro";
  if (theme === "auto") {
    const lightSrc = `${base}/${logoFilename(effectiveVariant, "light")}`;
    const darkSrc = `${base}/${logoFilename(effectiveVariant, "dark")}`;
    return /* @__PURE__ */ jsxs3("span", { className: joinClassNames(["cse-logo", className]), children: [
      /* @__PURE__ */ jsx3(
        "img",
        {
          src: lightSrc,
          alt,
          height: size,
          width: isSquare ? size : void 0,
          className: "cse-logo-light"
        }
      ),
      /* @__PURE__ */ jsx3(
        "img",
        {
          src: darkSrc,
          alt,
          height: size,
          width: isSquare ? size : void 0,
          className: "cse-logo-dark"
        }
      )
    ] });
  }
  const singleSrc = `${base}/${logoFilename(effectiveVariant, theme)}`;
  return /* @__PURE__ */ jsx3("span", { className: joinClassNames(["cse-logo", className]), children: /* @__PURE__ */ jsx3(
    "img",
    {
      src: singleSrc,
      alt,
      height: size,
      width: isSquare ? size : void 0
    }
  ) });
}
function EmptyState(props) {
  const { title, description, action, className } = props;
  return /* @__PURE__ */ jsxs3("div", { className: joinClassNames(["cse-state cse-state-empty", className]), role: "status", children: [
    /* @__PURE__ */ jsxs3(
      "svg",
      {
        className: "cse-icon cse-icon-xl cse-muted",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        children: [
          /* @__PURE__ */ jsx3("polyline", { points: "22 12 16 12 14 15 10 15 8 12 2 12" }),
          /* @__PURE__ */ jsx3("path", { d: "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" })
        ]
      }
    ),
    /* @__PURE__ */ jsx3("h3", { className: "cse-heading-3", children: title }),
    /* @__PURE__ */ jsx3("p", { className: "cse-body-s cse-muted", children: description }),
    action ? /* @__PURE__ */ jsx3("div", { children: action }) : null
  ] });
}
function LoadingState(props) {
  const { title, description, className } = props;
  return /* @__PURE__ */ jsxs3(
    "div",
    {
      className: joinClassNames(["cse-state cse-state-loading", className]),
      role: "status",
      "aria-live": "polite",
      children: [
        /* @__PURE__ */ jsx3("div", { className: "cse-spinner", "aria-hidden": "true" }),
        /* @__PURE__ */ jsx3("h3", { className: "cse-heading-3", children: title }),
        /* @__PURE__ */ jsx3("p", { className: "cse-body-s cse-muted", children: description })
      ]
    }
  );
}
function ErrorState(props) {
  const { title, description, action, className } = props;
  return /* @__PURE__ */ jsxs3("div", { className: joinClassNames(["cse-state cse-state-error", className]), role: "alert", children: [
    /* @__PURE__ */ jsxs3(
      "svg",
      {
        className: "cse-icon cse-icon-xl cse-signal-text",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        children: [
          /* @__PURE__ */ jsx3("path", { d: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" }),
          /* @__PURE__ */ jsx3("path", { d: "M12 9v4" }),
          /* @__PURE__ */ jsx3("path", { d: "M12 17h.01" })
        ]
      }
    ),
    /* @__PURE__ */ jsx3("h3", { className: "cse-heading-3", children: title }),
    /* @__PURE__ */ jsx3("p", { className: "cse-body-s cse-muted", children: description }),
    action ? /* @__PURE__ */ jsx3("div", { children: action }) : null
  ] });
}
export {
  Button,
  Checkbox,
  DataPlate,
  Dialog,
  EmptyState,
  ErrorState,
  Input,
  Keycap,
  List,
  ListItem,
  LoadingState,
  Logo,
  Meter,
  Panel,
  Radio,
  SearchField,
  Select,
  Slider,
  Switch,
  Tabs,
  Tag,
  TextField,
  ThemeToggle,
  Toolbar,
  Transport,
  joinClassNames
};
