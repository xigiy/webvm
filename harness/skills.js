// Skills: import a .zip containing SKILL.md (+ optional tools.js) into OPFS.
// A skill is a prompt fragment triggered with /name; tools.js may export
// `export const tools = { ... }` in the same shape as agent.js tools.

const LS_KEY = 'agent-skills';

export function listSkills() {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]'); } catch (e) { return []; }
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
  const all = listSkills();
  all.push(skill);
  saveSkills(all);
  return skill;
}

export async function deleteSkill(id) {
  saveSkills(listSkills().filter(s => s.id !== id));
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
