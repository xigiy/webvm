// Skills: import a .zip containing SKILL.md (+ optional tools.js) into OPFS.
// A skill is a prompt fragment triggered with /name; tools.js may export
// `export const tools = { ... }` in the same shape as agent.js tools.

const LS_KEY = 'agent-skills';

// Built-in skills are never stored in OPFS; they are always available and
// cannot be deleted. Imported skills live in localStorage + OPFS.
export const BUILTIN_SKILLS = [
  {
    id: 'builtin-plugin-dev',
    name: 'plugin-dev',
    builtin: true,
    description: '开发 Harness 单文件插件（plugin.json + index.html），声明权限并打包。',
    prompt: [
      '你负责开发 Harness 插件。插件是单文件 HTML + plugin.json，运行在无同源权限的沙箱 iframe 中。',
      '步骤：1) 明确功能与所需权限（storage/fs:read/fs:write/clipboard/notify/agent）；2) 在工作区写 index.html，界面自包含、手机可用；3) 通过宿主 postMessage RPC 调用权限内能力；4) 说明安装方式与权限。',
      '不要请求超出功能所需的权限，不要内联远程脚本。'
    ].join('\n')
  },
  {
    id: 'builtin-web-builder',
    name: 'web-builder',
    builtin: true,
    description: '从零构建精致、可用的网页 / 单页应用，含响应式与动效。',
    prompt: [
      '你负责构建网页与单页应用。先确认目标用户、核心交互与风格，再动手。',
      '要求：语义化 HTML、移动优先的响应式布局、可访问性（键盘/对比度）、克制的动效、真实内容而非占位符。',
      '优先单文件或少量文件，便于在工作区预览；完成后用文件预览自检，并说明如何运行。'
    ].join('\n')
  },
  {
    id: 'builtin-data-analysis',
    name: 'data-analysis',
    builtin: true,
    description: '分析工作区中的数据文件，计算指标并给出结论与图表建议。',
    prompt: [
      '你负责数据分析。先用 fs.list/fs.read 查看数据结构，确认字段、类型与缺失值，再计算。',
      '需要计算时优先用 wasm.python（pandas 可用）或 wasm.sqlite；把中间结果写入工作区。',
      '输出：关键指标、异常点、可执行结论；不要编造数据，明确说明假设与样本量。'
    ].join('\n')
  },
  {
    id: 'builtin-doc-writer',
    name: 'doc-writer',
    builtin: true,
    description: '撰写结构化的技术文档、README、报告或方案。',
    prompt: [
      '你负责文档写作。先明确读者、目的与篇幅，再列出结构。',
      '要求：先结论后细节，标题层级清晰，代码块标注语言，避免空话与重复；必要时给出示例与检查清单。',
      '文档写入工作区（.md），并在结尾给出下一步建议。'
    ].join('\n')
  },
  {
    id: 'builtin-code-review',
    name: 'code-review',
    builtin: true,
    description: '审查工作区代码：正确性、边界、安全、性能与可维护性。',
    prompt: [
      '你负责代码审查。先用 fs.glob/fs.grep/fs.read 了解改动范围，再逐项检查。',
      '关注：正确性与边界条件、错误处理、安全（注入/泄漏/权限）、性能热点、可维护性与测试缺口。',
      '按严重程度输出问题，每条给出文件:行号、原因与修复建议；不要提出与本次改动无关的大重构。'
    ].join('\n')
  }
];

export function listSkills() {
  let stored = [];
  try { stored = JSON.parse(localStorage.getItem(LS_KEY) || '[]'); } catch (e) { stored = []; }
  if (!Array.isArray(stored)) stored = [];
  return [...BUILTIN_SKILLS, ...stored];
}

function storedSkills() {
  try {
    const a = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
    return Array.isArray(a) ? a : [];
  } catch (e) { return []; }
}

function saveSkills(arr) {
  localStorage.setItem(LS_KEY, JSON.stringify(arr));
}

const skillDir = async (id, create = true) => {
  if (!navigator.storage || !navigator.storage.getDirectory) {
    throw new Error('当前环境不支持 OPFS（需要 HTTPS 安全上下文）');
  }
  const root = await navigator.storage.getDirectory();
  const skills = await root.getDirectoryHandle('agent-skills', { create });
  return skills.getDirectoryHandle(id, { create });
};

export function sanitizeSkill(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'skill';
}

function parseFrontmatter(text) {
  const meta = {};
  let body = text;
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (m) {
    body = text.slice(m[0].length);
    for (const line of m[1].split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    }
  }
  return { meta, body };
}

/* ---------- minimal zip reader (store + deflate) ---------- */
async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持解压（需要 DecompressionStream）');
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function unzip(buffer) {
  const buf = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder('utf-8');
  const files = {};
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const compSize = dv.getUint32(off + 20, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const name = dec.decode(buf.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    try {
      files[name] = method === 0 ? raw : await inflateRaw(raw);
    } catch (e) { /* skip unreadable entry */ }
  }
  return files;
}

/* ---------- import / delete ---------- */
export async function importZip(file) {
  const files = await unzip(await file.arrayBuffer());
  const names = Object.keys(files);
  const skillPath = names
    .filter(n => /(^|\/)skill\.md$/i.test(n))
    .sort((a, b) => a.length - b.length)[0];
  if (!skillPath) throw new Error('压缩包里没有找到 SKILL.md');
  const dec = new TextDecoder('utf-8');
  const text = dec.decode(files[skillPath]);
  const { meta, body } = parseFrontmatter(text);
  const root = skillPath.replace(/skill\.md$/i, '');
  const toolsPath = names.find(n => n === root + 'tools.js' || (/tools\.js$/i.test(n) && n.startsWith(root)));
  const base = (meta.name || root.replace(/\/$/, '').split('/').pop() || file.name.replace(/\.zip$/i, '') || 'skill');
  const id = sanitizeSkill(base) + '-' + Date.now().toString(36);

  const dir = await skillDir(id);
  const fh = await dir.getFileHandle('SKILL.md', { create: true });
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();

  let hasTools = false;
  if (toolsPath) {
    const tf = await dir.getFileHandle('tools.js', { create: true });
    const tw = await tf.createWritable();
    await tw.write(files[toolsPath]);
    await tw.close();
    hasTools = true;
  }

  const skill = {
    id,
    name: base,
    description: meta.description || body.replace(/\s+/g, ' ').slice(0, 100),
    prompt: body.trim(),
    hasTools
  };
  const all = storedSkills();
  all.push(skill);
  saveSkills(all);
  return skill;
}

export async function deleteSkill(id) {
  if (BUILTIN_SKILLS.some(s => s.id === id)) return;
  saveSkills(storedSkills().filter(s => s.id !== id));
  try {
    const root = await navigator.storage.getDirectory();
    const skills = await root.getDirectoryHandle('agent-skills', { create: false });
    await skills.removeEntry(id, { recursive: true });
  } catch (e) { /* already gone */ }
}

export async function loadSkillTools(skill) {
  if (!skill.hasTools) return {};
  try {
    const dir = await skillDir(skill.id, false);
    const fh = await dir.getFileHandle('tools.js');
    const text = await (await fh.getFile()).text();
    const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
    const mod = await import(/* @vite-ignore */ url);
    URL.revokeObjectURL(url);
    const raw = mod.tools || {};
    const out = {};
    const prefix = 'skill_' + sanitizeSkill(skill.name) + '_';
    for (const [k, v] of Object.entries(raw)) out[prefix + k] = v;
    return out;
  } catch (e) {
    throw new Error('加载 skill 工具失败: ' + ((e && e.message) || e));
  }
}

export function buildSkillPrompt(skill) {
  return '[Skill: ' + skill.name + ']\n' + skill.prompt;
}
