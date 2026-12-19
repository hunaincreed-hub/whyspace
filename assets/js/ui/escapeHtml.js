// Single shared HTML escaper for JS-generated markup — one authoritative
// implementation (the view modules previously each carried their own copy).
// Every server-, model-, or job-provided string interpolated into an
// attribute or text node goes through the same rules: &, <, >, " and '
// (as &#39;) escaped in that order, in that entity style.
export const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
