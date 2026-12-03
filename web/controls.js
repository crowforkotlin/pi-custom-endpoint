import { bind } from "./i18n.js";

const paths = {
  language: ["M4 6h12M10 3v3M6 10c1.5 3 4 5.5 7 7M14 6c-.7 5.5-4 10-9 12M14 21l3.5-9 3.5 9M15.2 18h4.6"],
  system: ["M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM8 21h8M12 17v4"],
  light: ["M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4", "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0z"],
  dark: ["M20.4 15.3A8.9 8.9 0 0 1 8.7 3.6a9 9 0 1 0 11.7 11.7z"],
  chevron: ["m7 10 5 5 5-5"],
  check: ["m5 12 4 4L19 6"],
  back: ["M20 12H4m7-7-7 7 7 7"],
};

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2.15", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" })) {
    svg.setAttribute(key, value);
  }
  for (const data of paths[name]) {
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", data);
    svg.append(path);
  }
  return svg;
}

let active;
let id = 0;

export function closeChoices() { active?.close(); }

document.addEventListener("pointerdown", (event) => {
  if (active && !active.contains(event.target)) closeChoices();
});
document.addEventListener("focusin", (event) => {
  if (active && !active.contains(event.target)) closeChoices();
});
document.addEventListener("scroll", (event) => {
  if (active && !active.contains(event.target)) closeChoices();
}, true);
window.addEventListener("resize", closeChoices);
window.visualViewport?.addEventListener("resize", closeChoices);
window.visualViewport?.addEventListener("scroll", closeChoices);

export function choiceControl(value, entries, { label, glyph } = {}) {
  let current;
  let shown;
  let options = [];
  const element = document.createElement("button");
  element.type = "button";
  element.className = glyph ? "choice-trigger icon-trigger" : "choice-trigger";
  element.setAttribute("aria-haspopup", "listbox");
  element.setAttribute("aria-expanded", "false");
  const glyphBox = document.createElement("span");
  glyphBox.className = "choice-glyph";
  const text = document.createElement("span");
  text.className = glyph ? "sr-only" : "choice-value";
  const caret = icon("chevron");
  caret.classList.add("choice-caret");
  if (glyph) element.append(glyphBox);
  element.append(text, caret);
  const menu = document.createElement("div");
  menu.id = `choices-${++id}`;
  menu.className = "choice-menu";
  menu.setAttribute("role", "listbox");
  if (label) bind(menu, label, "aria-label");
  text.id = `${menu.id}-value`;
  if (label) {
    const name = document.createElement("span");
    name.id = `${menu.id}-label`;
    name.className = "sr-only";
    bind(name, label);
    element.prepend(name);
    element.setAttribute("aria-labelledby", `${name.id} ${text.id}`);
  }

  const popup = {
    contains(target) { return element.contains(target) || menu.contains(target); },
    close(focus = false) {
      if (active !== popup) return;
      active = undefined;
      menu.remove();
      element.removeAttribute("aria-controls");
      element.setAttribute("aria-expanded", "false");
      if (focus) element.focus({ preventScroll: true });
    },
  };

  function set(next) {
    current = options.some(([key]) => key === next) ? next : options[0]?.[0] ?? "";
    bind(text, options.find(([key]) => key === current)?.[1] ?? "");
    const nextGlyph = glyph?.(current);
    if (nextGlyph && shown !== nextGlyph) {
      shown = nextGlyph;
      glyphBox.replaceChildren(icon(shown));
    }
  }

  function replace(next, preferred) {
    popup.close();
    options = next;
    set(preferred);
  }

  function focusOption(row) {
    if (!row) return;
    row.focus({ preventScroll: true });
    const bounds = row.getBoundingClientRect();
    const viewport = menu.getBoundingClientRect();
    if (bounds.top < viewport.top) menu.scrollTop += bounds.top - viewport.top;
    else if (bounds.bottom > viewport.bottom) menu.scrollTop += bounds.bottom - viewport.bottom;
  }

  function open() {
    if (element.disabled || !options.length) return;
    closeChoices();
    menu.replaceChildren();
    for (const [key, caption] of options) {
      const row = document.createElement("button");
      row.type = "button";
      row.tabIndex = -1;
      row.className = "choice-option";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(key === current));
      const title = document.createElement("span");
      bind(title, caption);
      row.append(title, icon("check"));
      row.addEventListener("click", () => {
        const changed = key !== current;
        set(key);
        element.removeAttribute("aria-invalid");
        popup.close(true);
        if (changed) element.dispatchEvent(new Event("change", { bubbles: true }));
      });
      menu.append(row);
    }
    const box = element.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const leftEdge = viewport?.offsetLeft ?? 0;
    const bottom = top + (viewport?.height ?? document.documentElement.clientHeight);
    const rightEdge = leftEdge + (viewport?.width ?? document.documentElement.clientWidth);
    const gap = 6;
    const margin = 10;
    const below = bottom - Math.max(box.bottom + gap, top + margin) - margin;
    const above = Math.min(box.top - gap, bottom - margin) - top - margin;
    const up = below < 180 && above > below;
    const available = up ? above : below;
    if (available < 40 || rightEdge - leftEdge <= 2 * margin) return;
    const width = Math.min(rightEdge - leftEdge - 2 * margin, Math.max(210, box.width));
    const left = Math.max(leftEdge + margin, Math.min(glyph ? box.right - width : box.left, rightEdge - width - margin));
    menu.style.width = `${width}px`;
    menu.style.left = `${left}px`;
    menu.style.top = up ? "auto" : `${Math.max(box.bottom + gap, top + margin)}px`;
    menu.style.bottom = up ? `${document.documentElement.clientHeight - Math.min(box.top - gap, bottom - margin)}px` : "auto";
    menu.style.maxHeight = `${Math.min(280, available)}px`;
    menu.dataset.placement = up ? "above" : "below";
    active = popup;
    document.body.append(menu);
    element.setAttribute("aria-controls", menu.id);
    element.setAttribute("aria-expanded", "true");
    focusOption(menu.querySelector('[aria-selected="true"]') ?? menu.firstElementChild);
  }

  element.addEventListener("click", () => { if (active === popup) popup.close(true); else open(); });
  element.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      open();
    }
  });
  menu.addEventListener("keydown", (event) => {
    const rows = [...menu.children];
    const index = rows.indexOf(document.activeElement);
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
      popup.close(true);
      return;
    }
    const positions = { ArrowDown: (index + 1) % rows.length, ArrowUp: (index - 1 + rows.length) % rows.length, Home: 0, End: rows.length - 1 };
    if (Object.hasOwn(positions, event.key)) {
      event.preventDefault();
      focusOption(rows[positions[event.key]]);
    }
  });
  replace(entries, value);
  return { element, set, replace, get value() { return current; } };
}
