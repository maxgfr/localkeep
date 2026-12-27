/** Constructable style sheet: works under `style-src 'self'`. Colours meet WCAG AA in both themes. */
const LIGHT = `
color-scheme: light;
--_accent: var(--lk-accent, #1a56b0);
--_on-accent: var(--lk-on-accent, #fff);
--_bg: var(--lk-bg, #fff);
--_fg: var(--lk-fg, #1b1f24);
--_muted: var(--lk-muted, #57606a);
--_line: var(--lk-line, #8c959f);
--_danger: var(--lk-danger, #b3261e);`;
const DARK = `
color-scheme: dark;
--_accent: var(--lk-accent, #8ab4f8);
--_on-accent: var(--lk-on-accent, #0b1526);
--_bg: var(--lk-bg, #16191d);
--_fg: var(--lk-fg, #e8eaed);
--_muted: var(--lk-muted, #a9b1ba);
--_line: var(--lk-line, #6e7781);
--_danger: var(--lk-danger, #f2a19a);`;

export const STYLE = `
:host {${LIGHT}
  display: block;
  box-sizing: border-box;
  padding: 1rem;
  background: var(--_bg);
  color: var(--_fg);
  font: 1rem/1.5 var(--lk-font, system-ui, sans-serif);
  border-radius: var(--lk-radius, 10px);
  overflow-wrap: anywhere;
  text-align: start;
}
@media (prefers-color-scheme: dark) { :host(:not([theme="light"])) {${DARK} } }
:host([theme="dark"]) {${DARK} }
:host([hidden]) { display: none; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
h2, h3, p, ul, fieldset, pre { margin: 0; }
h2 { font-size: 1.25rem; line-height: 1.3; }
h3, legend { font-size: 1rem; font-weight: 600; }
legend, fieldset { padding: 0; border: 0; min-width: 0; }
ul { padding: 0; list-style: none; }
.stack, form, section { display: grid; gap: .75rem; grid-template-columns: minmax(0, 1fr); }
.panel { gap: 1.5rem; }
.panel > :empty { position: absolute; }
section { padding-top: 1.25rem; border-top: 1px solid var(--_line); }
.hint { color: var(--_muted); font-size: .9rem; }
.row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
.item { display: flex; flex-wrap: wrap; gap: .25rem .75rem; align-items: center; justify-content: space-between; padding: .25rem 0; }
.item > :first-child { flex: 1 1 12rem; min-width: 0; }
.field { display: grid; gap: .25rem; }
label { font-weight: 600; }
.pick { display: flex; gap: .6rem; align-items: center; min-height: 44px; font-weight: 400; cursor: pointer; }
.pick input { width: 1.25rem; height: 1.25rem; margin: 0; flex: none; accent-color: var(--_accent); }
.kinds { display: flex; flex-wrap: wrap; gap: 0 1.25rem; }
input:not([type="radio"], [type="checkbox"]), textarea {
  width: 100%; min-height: 44px; padding: .55rem .7rem; font: inherit; color: var(--_fg); background: var(--_bg);
  border: 1px solid var(--_line); border-radius: calc(var(--lk-radius, 10px) * .7);
}
textarea, pre, .mono { font-family: ui-monospace, monospace; font-size: .875rem; }
pre { padding: .75rem; overflow: auto; border: 1px solid var(--_line); border-radius: calc(var(--lk-radius, 10px) * .7); }
[aria-invalid="true"] { border-color: var(--_danger) !important; }
button, summary, .link {
  display: inline-flex; align-items: center; justify-content: center; min-height: 44px; min-width: 44px;
  padding: .5rem 1rem; font: inherit; font-weight: 600; color: var(--_accent); cursor: pointer;
}
button { background: var(--_bg); border: 1px solid var(--_accent); border-radius: calc(var(--lk-radius, 10px) * .7); }
button.main { background: var(--_accent); color: var(--_on-accent); }
button.danger { color: var(--_danger); border-color: var(--_danger); }
button[aria-disabled="true"] { opacity: .7; cursor: progress; }
summary, .link { justify-content: flex-start; padding: .5rem 0; }
summary { display: list-item; align-content: center; }
:focus-visible { outline: 3px solid var(--_accent); outline-offset: 2px; }
.box { padding: .9rem; border: 1px solid var(--_line); border-radius: var(--lk-radius, 10px); }
.error, .wrong { color: var(--_danger); }
.error { font-weight: 600; }
`;
