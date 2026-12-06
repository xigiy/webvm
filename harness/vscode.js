// VS Code compatibility layer for the Ha editor.
// Full VS Code extensions need a Node/web extension host and cannot run in a
// plain static page. What CAN run is the declarative part of the ecosystem:
//   - Color themes (themes/*.json -> CSS variables)
//   - Keybindings / command palette conventions
// This module handles theme import + a small command palette helper.

// Map VS Code theme color keys -> Ha CSS variables.
const COLOR_MAP = {
  'editor.background': '--code-bg',
  'editor.foreground': '--editor-text',
  'editorLineNumber.foreground': '--gutter-text',
  'editorLineNumber.activeForeground': '--accent',
  'editorCursor.foreground': '--accent',
  'editor.selectionBackground': '--accent-soft',
  'editor.lineHighlightBackground': '--tool-head',
  'editorGutter.background': '--gutter-bg',
  'sideBar.background': '--panel',
  'sideBar.foreground': '--text',
  'editorWidget.background': '--card',
  'editorWidget.border': '--line-2',
  'input.background': '--input-bg',
  'input.foreground': '--text',
  'focusBorder': '--focus',
  'activityBar.background': '--panel',
  'statusBar.background': '--panel'
};

// Token colors -> CodeMirror/editor token colors (best effort; CM6 bundle has
// fixed highlight classes, so we expose them for the plain textarea fallback
// and future dynamic reconfigure).
export function parseVscodeTheme(json) {
  let obj = json;
  if (typeof json === 'string') {
    try { obj = JSON.parse(json); } catch (e) { throw new Error('不是合法 JSON：' + e.message); }
  }
  if (!obj || typeof obj !== 'object') throw new Error('主题内容无效');
  const colors = obj.colors || {};
  const vars = {};
  for (const [k, v] of Object.entries(colors)) {
    const cssVar = COLOR_MAP[k];
    if (cssVar && typeof v === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) {
      vars[cssVar] = normalizeHex(v);
    }
  }
  // Also accept the legacy `tokenColors` as a hint for accent.
  const tokenColors = Array.isArray(obj.tokenColors) ? obj.tokenColors : [];
  let accent = null;
  for (const rule of tokenColors) {
    const fg = rule && rule.settings && rule.settings.foreground;
    if (fg && /^#[0-9a-f]{6}$/i.test(fg)) { accent = normalizeHex(fg); break; }
  }
  if (accent && !vars['--accent']) vars['--accent'] = accent;
  return {
    name: String(obj.name || obj.label || 'VSCode 主题').slice(0, 60),
    type: obj.type === 'light' ? 'light' : 'dark',
    vars,
    colorCount: Object.keys(vars).length
  };
}

function normalizeHex(v) {
  if (/^#([0-9a-f]{3})$/i.test(v)) {
    return '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
  }
  if (/^#([0-9a-f]{8})$/i.test(v)) return '#' + v.slice(1, 7); // drop alpha
  return v.toLowerCase();
}

// Apply parsed theme variables to an element (default: document.body).
export function applyVscodeTheme(parsed, el) {
  const target = el || document.body;
  for (const [k, v] of Object.entries(parsed.vars || {})) target.style.setProperty(k, v);
  if (parsed.type === 'light') target.style.setProperty('color-scheme', 'light');
  else target.style.setProperty('color-scheme', 'dark');
}
