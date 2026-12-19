// WHYspace icon system — the single shared source of truth for every UI icon.
//
// Icons are Lucide (ISC licence, https://lucide.dev) inlined as SVG path data:
// one consistent outline set (24x24 viewBox, 2px round strokes, currentColor)
// with no runtime dependency and no build step. Presentation attributes live
// on each sprite <symbol> (and on the svgs icon() emits), so an icon never has
// to be restyled per call site — sizing classes (.icon-xs … .icon-2xl in
// styles.css) are the only per-context knob.
//
// Usage:
//   - JS-generated UI: container.innerHTML = icon('trash-2') + '<span>Delete</span>'
//   - Static HTML:      <svg class="icon icon-md" aria-hidden="true"><use href="#i-trash-2"></use></svg>
//     (mountIconSprite() must run once at boot — app.js calls it before any
//     view renders; <use> also resolves live if markup exists first.)
//
// Node-safe by design: no DOM access at module scope, so orbitView.test.mjs
// and the other plain `node --test` suites can import it transitively.

export const ICONS = {
  'x': '<path d="M18 6 6 18"/> <path d="m6 6 12 12"/>',
  'search': '<path d="m21 21-4.34-4.34"/> <circle cx="11" cy="11" r="8"/>',
  'plus': '<path d="M5 12h14"/> <path d="M12 5v14"/>',
  'settings': '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/> <circle cx="12" cy="12" r="3"/>',
  'ellipsis': '<circle cx="12" cy="12" r="1"/> <circle cx="19" cy="12" r="1"/> <circle cx="5" cy="12" r="1"/>',
  'menu': '<path d="M4 5h16"/> <path d="M4 12h16"/> <path d="M4 19h16"/>',
  'panel-left-close': '<rect width="18" height="18" x="3" y="3" rx="2"/> <path d="M9 3v18"/> <path d="m16 15-3-3 3-3"/>',
  'panel-left-open': '<rect width="18" height="18" x="3" y="3" rx="2"/> <path d="M9 3v18"/> <path d="m14 9 3 3-3 3"/>',
  'contrast': '<circle cx="12" cy="12" r="10"/> <path d="M12 18a6 6 0 0 0 0-12v12z"/>',
  'globe': '<circle cx="12" cy="12" r="10"/> <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/> <path d="M2 12h20"/>',
  'arrow-up': '<path d="m5 12 7-7 7 7"/> <path d="M12 19V5"/>',
  'square': '<rect width="18" height="18" x="3" y="3" rx="2"/>',
  'sparkles': '<path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"/> <path d="M20 2v4"/> <path d="M22 4h-4"/> <circle cx="4" cy="20" r="2"/>',
  'copy': '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/> <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  'rotate-ccw': '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/> <path d="M3 3v5h5"/>',
  'trash-2': '<path d="M10 11v6"/> <path d="M14 11v6"/> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/> <path d="M3 6h18"/> <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  'chevron-right': '<path d="m9 18 6-6-6-6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-up': '<path d="m18 15-6-6-6 6"/>',
  'play': '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>',
  'ban': '<circle cx="12" cy="12" r="10"/> <path d="M4.929 4.929 19.07 19.071"/>',
  'triangle-alert': '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/> <path d="M12 9v4"/> <path d="M12 17h.01"/>',
  'info': '<circle cx="12" cy="12" r="10"/> <path d="M12 16v-4"/> <path d="M12 8h.01"/>',
  'file': '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/> <path d="M14 2v5a1 1 0 0 0 1 1h5"/>',
  'check': '<path d="M20 6 9 17l-5-5"/>',
  'clock': '<circle cx="12" cy="12" r="10"/> <path d="M12 6v6l4 2"/>',
  // Studio redesign (used by the cosmic Creator Studio markup).
  'image': '<rect width="18" height="18" x="3" y="3" rx="2"/> <circle cx="9" cy="9" r="2"/> <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
  'arrow-right': '<path d="M5 12h14"/> <path d="m12 5 7 7-7 7"/>',
  'download': '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/> <polyline points="7 10 12 15 17 10"/> <line x1="12" x2="12" y1="15" y2="3"/>',
  'sliders-horizontal': '<line x1="21" x2="14" y1="4" y2="4"/> <line x1="10" x2="3" y1="4" y2="4"/> <line x1="21" x2="12" y1="12" y2="12"/> <line x1="8" x2="3" y1="12" y2="12"/> <line x1="21" x2="16" y1="20" y2="20"/> <line x1="12" x2="3" y1="20" y2="20"/> <line x1="14" x2="14" y1="2" y2="6"/> <line x1="8" x2="8" y1="10" y2="14"/> <line x1="16" x2="16" y1="18" y2="22"/>',
  // Provider brand marks for the composer's model chip (badge-sized: the
  // company logo + the model's number, not the full model name).
  'brand-ollama': '<path d="M9.6 8.6 8.5 3.4"/> <path d="M14.4 8.6 15.5 3.4"/> <path d="M8.7 9.5c-1.5 1.7-2.1 4-1.5 6.3.7 2.6 2.9 4.4 4.8 4.4s4.1-1.8 4.8-4.4c.6-2.3 0-4.6-1.5-6.3"/> <path d="M10.7 14.3h.01"/> <path d="M13.3 14.3h.01"/>',
  'brand-gemini': '<path d="M12 2.5c.75 5.1 3.65 8 8.75 8.75-5.1.75-8 3.65-8.75 8.75-.75-5.1-3.65-8-8.75-8.75C8.35 10.5 11.25 7.6 12 2.5Z"/>',
  'brand-groq': '<path d="M19.4 7.6A8.5 8.5 0 1 0 20.5 13H13"/>'
};

export const hasIcon = (name) => typeof name === 'string' && Object.prototype.hasOwnProperty.call(ICONS, name);

// Build standalone <svg> markup for one icon. Decorative by default
// (aria-hidden); pass `label` to expose it as an image with a name.
export const icon = (name, { size, className = '', label } = {}) => {
  const body = ICONS[name];
  if (!body) return '';
  const classes = className ? ` class="icon ${className}"` : ' class="icon"';
  const dimensions = Number.isFinite(size) ? ` width="${size}" height="${size}"` : '';
  const a11y = label ? ` role="img" aria-label="${String(label).replace(/"/g, '&quot;')}"` : ' aria-hidden="true"';
  return `<svg${classes}${dimensions} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"${a11y}>${body}</svg>`;
};

// Inject the shared <symbol> sprite once so static HTML can reference icons
// with <use href="#i-name">. Browser-only; a no-op under node --test.
export const mountIconSprite = () => {
  if (typeof document === 'undefined' || document.getElementById('whyspace-icon-sprite')) return;
  const sprite = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  sprite.id = 'whyspace-icon-sprite';
  sprite.setAttribute('aria-hidden', 'true');
  sprite.style.display = 'none';
  sprite.innerHTML = Object.entries(ICONS)
    .map(([name, body]) => `<symbol id="i-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</symbol>`)
    .join('');
  document.body.prepend(sprite);
};
