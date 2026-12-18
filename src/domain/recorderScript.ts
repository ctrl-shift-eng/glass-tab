// The recorder's page side and its step rules (src/main/pageRecorder.ts). README → "Recordings".
//
// The script runs in an isolated world of its own in every frame: the page's scripts cannot see it, call it or
// change what it sends. It listens in the capture phase for trusted input only and describes the element acted on
// before the page's handlers run, reporting through a protocol binding that exists only in that world.
//
// Beside the steps it tells the recorder what a password field holds (`secret`, never a step: the recorder takes it
// out of everything it keeps) and when a password field has the focus (`focus`: no screenshot is taken meanwhile).

import { RECORDING_LIMITS, type Step } from "./browserRecording.js";

export const RECORDER_WORLD = "glasstab-recorder";
export const RECORDER_BINDING = "__glasstabRecord";
/** Resource types worth keeping: what the page asked for, not its images and scripts. */
export const RECORDED_TYPES: ReadonlySet<string> = new Set([
	"Document",
	"XHR",
	"Fetch",
	"EventSource",
	"WebSocket",
]);
/** A screenshot waits this long after a step, so it shows what the step did. */
export const SHOT_MS = 700;

// Plain JavaScript, run in the recorder's world of every frame. Reports only trusted events: what the person (or
// an agent's real input) did, never the page's own dispatches.
export const RECORDER_SCRIPT = String.raw`(() => {
const g = globalThis;
if (g.__glasstabRecorder) { g.__glasstabRecorder.on = true; g.__glasstabRecorder.tellAll(); return; }
const state = { on: true };
g.__glasstabRecorder = state;
const send = (o) => { if (!state.on) return; try { g.${RECORDER_BINDING}(JSON.stringify({ at: Date.now(), ...o })); } catch {} };
const frame = window === window.top ? undefined : location.href;
const clean = (s, n = 120) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const ROLES = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', IMG: 'img', SUMMARY: 'button', OPTION: 'option', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading', LI: 'listitem', DIALOG: 'dialog', TD: 'cell', TH: 'columnheader' };
const INPUTS = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button', range: 'slider', search: 'searchbox', file: 'button', number: 'spinbutton' };
const role = (el) => {
  const r = el.getAttribute('role'); if (r) return r.split(' ')[0];
  if (el.tagName === 'INPUT') return INPUTS[(el.type || 'text').toLowerCase()] || 'textbox';
  if (el.tagName === 'A') return el.hasAttribute('href') ? 'link' : undefined;
  if (el.isContentEditable) return 'textbox';
  return ROLES[el.tagName];
};
const field = (el) => /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
const labelOf = (el) => {
  if (el.labels && el.labels.length) return clean([...el.labels].map((l) => l.innerText || l.textContent).join(' '));
  const l = el.closest('label'); return l ? clean(l.innerText || l.textContent) : undefined;
};
const nameOf = (el) => {
  const aria = el.getAttribute('aria-label'); if (aria) return clean(aria);
  const by = el.getAttribute('aria-labelledby');
  if (by) { const t = clean(by.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((e) => e.textContent).join(' ')); if (t) return t; }
  if (field(el)) { const l = labelOf(el); if (l) return l; if (/^(submit|button|reset)$/.test(el.type)) return clean(el.value); }
  if (el.tagName === 'IMG') return clean(el.alt) || undefined;
  const inner = clean(el.innerText || el.textContent);
  if (inner && (/^(A|BUTTON|SUMMARY|OPTION|LABEL|H[1-6]|LI|TD|TH)$/.test(el.tagName) || el.hasAttribute('role'))) return inner;
  if (!inner && el.querySelector) { const img = el.querySelector('img[alt], [aria-label]'); if (img) return clean(img.getAttribute('alt') || img.getAttribute('aria-label')) || undefined; }
  return clean(el.getAttribute('title')) || undefined;
};
const only = (sel, el) => { try { const all = document.querySelectorAll(sel); return all.length === 1 && all[0] === el; } catch { return false; } };
const cssOf = (el) => {
  const out = []; const tag = el.tagName.toLowerCase(); const esc = CSS.escape;
  if (el.id && only('#' + esc(el.id), el)) out.push('#' + esc(el.id));
  for (const a of ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label', 'placeholder']) {
    const v = el.getAttribute(a);
    if (!v || v.length > 100) continue;
    const s = tag + '[' + a + '="' + v.replace(/["\\]/g, '\\$&') + '"]';
    if (only(s, el)) { out.push(s); break; }
  }
  const parts = []; let e = el;
  for (let i = 0; e && e.nodeType === 1 && i < 7; i++) {
    if (i > 0 && e.id && only('#' + esc(e.id), e)) parts.unshift('#' + esc(e.id));
    else {
      let p = e.tagName.toLowerCase();
      const up = e.parentElement;
      if (up) { const same = [...up.children].filter((c) => c.tagName === e.tagName); if (same.length > 1) p += ':nth-of-type(' + (same.indexOf(e) + 1) + ')'; }
      parts.unshift(p);
    }
    const s = parts.join(' > ');
    if (only(s, el)) { out.push(s); break; }
    if (parts[0].startsWith('#')) break;
    e = e.parentElement;
  }
  return [...new Set(out)].slice(0, 3);
};
const secrets = new WeakSet();
const secret = (el) => { if (secrets.has(el)) return true; const hide = el.type === 'password' || /cc-|one-time-code|current-password|new-password/.test(el.getAttribute('autocomplete') || ''); if (hide) secrets.add(el); return hide; };
const ACT = 'a,button,input,select,textarea,label,summary,option,[role],[contenteditable],[onclick],[tabindex],[data-testid]';
const actionable = (n) => { const el = n instanceof Element ? n : n && n.parentElement; if (!el) return null; return el.closest(ACT) || el; };
const describe = (el, x, y) => {
  const r = el.getBoundingClientRect();
  const t = { tag: el.tagName.toLowerCase(), role: role(el), name: nameOf(el), css: cssOf(el), x: Math.round(x ?? r.left + r.width / 2), y: Math.round(y ?? r.top + r.height / 2) };
  const text = clean(el.innerText, 120); if (text && text !== t.name) t.text = text;
  if (field(el)) { const l = labelOf(el); if (l && l !== t.name) t.label = l; if (el.placeholder) t.placeholder = clean(el.placeholder, 80); if (el.type) t.type = el.type; }
  const id = el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa'); if (id) t.testId = id;
  if (el.id) t.id = el.id;
  if (el.tagName === 'A' && el.href) t.href = el.href;
  if (frame) t.frame = frame;
  return t;
};
const origin = (e) => (e.composedPath && e.composedPath()[0]) || e.target;
const pending = new Map();
const valueOf = (el) => 'value' in el && !el.isContentEditable ? String(el.value) : clean(el.innerText, 2000);
const tellSecret = (el) => { const v = valueOf(el); if (v) send({ kind: 'secret', value: v }); };
const secretTimers = new Map();
// Every password-like field's value as it is now: autofilled, or typed before the script was there.
const tellAll = () => { try { for (const el of document.querySelectorAll('input,textarea')) if (secret(el)) tellSecret(el); } catch {} };
state.tellAll = tellAll;
const fill = (el) => { const hide = secret(el); if (hide) tellSecret(el); send({ kind: 'fill', target: describe(el), value: hide ? '' : valueOf(el), secret: hide || undefined }); };
const flush = (el) => { const t = pending.get(el); if (t === undefined) return; clearTimeout(t); pending.delete(el); fill(el); };
const flushAll = () => { for (const el of [...pending.keys()]) flush(el); tellAll(); };
const choice = (el) => el.tagName === 'SELECT' || (el.tagName === 'INPUT' && /^(checkbox|radio|file)$/.test(el.type));
addEventListener('input', (e) => {
  if (!e.isTrusted) return;
  const el = actionable(origin(e)); if (!el || choice(el)) return;
  if (secret(el)) { clearTimeout(secretTimers.get(el)); secretTimers.set(el, setTimeout(() => { secretTimers.delete(el); tellSecret(el); }, 250)); }
  clearTimeout(pending.get(el)); pending.set(el, setTimeout(() => { pending.delete(el); fill(el); }, 1000));
}, true);
addEventListener('change', (e) => {
  if (!e.isTrusted) return;
  const el = origin(e); if (!(el instanceof Element)) return;
  if (el.tagName === 'SELECT') send({ kind: 'select', target: describe(el), values: [...el.selectedOptions].map((o) => clean(o.label || o.text || o.value, 200)) });
  else if (el.type === 'checkbox' || el.type === 'radio') send({ kind: el.checked ? 'check' : 'uncheck', target: describe(el) });
  else if (el.type === 'file') send({ kind: 'files', target: describe(el), files: [...el.files].map((f) => ({ name: f.name, size: f.size, type: f.type })) });
  else flush(el);
}, true);
addEventListener('focusout', (e) => { const el = actionable(origin(e)); if (!el) return; flush(el); if (secrets.has(el)) send({ kind: 'focus', secret: false }); }, true);
addEventListener('focusin', (e) => { const el = actionable(origin(e)); if (el && field(el)) send({ kind: 'focus', secret: secret(el) }); }, true);
const clicked = (kind) => (e) => {
  if (!e.isTrusted || (kind === 'click' && (e.button !== 0 || e.detail === 0))) return;
  flushAll();
  const el = actionable(origin(e)); if (!el) return;
  if (choice(el) || el.tagName === 'OPTION' || (el.tagName === 'LABEL' && el.control && choice(el.control))) return;
  send({ kind, target: describe(el, e.clientX, e.clientY) });
};
addEventListener('click', clicked('click'), true);
addEventListener('dblclick', clicked('dblclick'), true);
addEventListener('contextmenu', clicked('rightclick'), true);
let moved = 0;
for (const t of ['wheel', 'touchmove', 'pointerdown']) addEventListener(t, () => { moved = Date.now(); }, { capture: true, passive: true });
addEventListener('keydown', (e) => {
  if (!e.isTrusted || e.repeat || e.isComposing) return;
  if (/^(Shift|Control|Alt|Meta|CapsLock|Dead|Unidentified)$/.test(e.key)) return;
  if (/^(PageUp|PageDown|ArrowUp|ArrowDown|Home|End| )$/.test(e.key)) moved = Date.now();
  const chord = e.ctrlKey || e.metaKey || e.altKey;
  const el = actionable(origin(e));
  const editable = el && (/^(INPUT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable);
  if (!chord && e.key.length === 1) return;
  // A character typed with Option (macOS) or AltGr is typing, not a shortcut: in a field it is the fill's, and in a
  // password field no character is ever a step.
  const altGraph = e.getModifierState && e.getModifierState('AltGraph');
  if (e.key.length === 1 && editable && (altGraph || (!e.ctrlKey && !e.metaKey))) return;
  if (e.key.length === 1 && el && secret(el)) return;
  if (!chord && editable && /^(Backspace|Delete|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End)$/.test(e.key)) return;
  if (chord && editable && /^[acvxyz]$/i.test(e.key)) return;
  flushAll();
  const key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  const value = (e.ctrlKey ? 'Control+' : '') + (e.altKey ? 'Alt+' : '') + (e.metaKey ? 'Meta+' : '') + (e.shiftKey && (chord || e.key.length > 1) ? 'Shift+' : '') + key;
  send({ kind: 'key', value, target: el && el !== document.body && el !== document.documentElement ? describe(el) : undefined, secret: (el && secrets.has(el)) || undefined });
}, true);
addEventListener('submit', (e) => { if (!e.isTrusted || !(e.target instanceof Element)) return; flushAll(); send({ kind: 'submit', target: describe(e.target) }); }, true);
let scrolled = null;
addEventListener('scroll', (e) => {
  if (!e.isTrusted || Date.now() - moved > 1000) return;
  const el = e.target instanceof Element ? e.target : null;
  if (scrolled) clearTimeout(scrolled.timer);
  scrolled = { el, timer: setTimeout(() => {
    const s = scrolled; scrolled = null;
    send({ kind: 'scroll', target: s.el ? describe(s.el) : undefined, scrollX: s.el ? s.el.scrollLeft : scrollX, scrollY: s.el ? s.el.scrollTop : scrollY });
  }, 600) };
}, true);
addEventListener('drop', (e) => {
  if (!e.isTrusted) return;
  const el = actionable(origin(e)); if (!el) return;
  send({ kind: 'drop', target: describe(el, e.clientX, e.clientY), files: [...((e.dataTransfer && e.dataTransfer.files) || [])].map((f) => ({ name: f.name, size: f.size, type: f.type })) });
}, true);
// A hover is kept when the page answers it: something appears, or opens, within a second of the pointer resting.
let over = null, rest = null, timer = 0;
addEventListener('mouseover', (e) => {
  if (!e.isTrusted) return;
  const el = actionable(origin(e)); if (!el || el === over) return;
  over = el; clearTimeout(timer); rest = null;
  const x = e.clientX, y = e.clientY;
  timer = setTimeout(() => { rest = { el, x, y, at: Date.now() }; }, 250);
}, true);
new MutationObserver((records) => {
  if (!rest || Date.now() - rest.at > 1000) return;
  const el = rest.el;
  const answered = records.some((r) => r.type === 'childList'
    ? [...r.addedNodes].some((n) => n.nodeType === 1)
    : r.attributeName !== 'style' || !(r.target === el || r.target.contains(el)));
  if (!answered) return;
  const at = rest; rest = null;
  send({ kind: 'hover', target: describe(at.el, at.x, at.y) });
}).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-expanded', 'aria-hidden', 'hidden', 'open', 'style'] });
tellAll();
addEventListener('load', tellAll);
})()`;

/**
 * Add a step to the steps so far, folding what a person's single act arrives as: a double click's two clicks, a
 * hover the click on the same element follows, a scroll that goes on, a fill repeated, and the click into a field
 * its fill says. Returns the step added, or null: folded away, or over the limit (counted in `dropped`).
 */
export function addStep(
	rec: { steps: Array<Step>; dropped: { steps: number } },
	s: Omit<Step, "n" | "by" | "url">,
	by: Step["by"],
	url: string,
): Step | null {
	const steps = rec.steps;
	const last = steps.at(-1);
	function same(a?: Step): boolean {
		return (
			!!a?.target &&
			!!s.target &&
			(a.target.css[0] ?? a.target.name) === (s.target.css[0] ?? s.target.name)
		);
	}
	if (s.kind === "dblclick")
		while (
			steps.at(-1)?.kind === "click" &&
			same(steps.at(-1)) &&
			s.at - (steps.at(-1)?.at ?? 0) < 700
		)
			steps.pop();
	if (s.kind === "click" && last?.kind === "hover" && same(last) && s.at - last.at < 5000)
		steps.pop();
	if (s.kind === "scroll" && last?.kind === "scroll" && same(last) && s.at - last.at < 2000)
		steps.pop();
	if (s.kind === "fill" && last?.kind === "fill" && same(last)) {
		// The same field filled again (typing that paused, then went on): the later fill is what it holds.
		if (last.value === s.value) return null;
		steps.pop();
	}
	if (s.kind === "fill" && last?.kind === "click" && same(last)) steps.pop();
	if (steps.length >= RECORDING_LIMITS.steps) {
		rec.dropped.steps++;
		return null;
	}
	const step: Step = { ...s, n: (steps.at(-1)?.n ?? 0) + 1, by, url: url.slice(0, 2000) };
	steps.push(step);
	return step;
}
