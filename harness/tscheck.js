// TypeScript-based type checker for the Ha harness.
// Loads the TS compiler on demand and type-checks JS/TS source in memory.
// Used by the fallback verifier and exposed as a tool to the agent.

import { libs } from './libs.js?v=1';

function scriptKind(name, ts) {
  if (/\.tsx$/i.test(name)) return ts.ScriptKind.TSX;
  if (/\.ts$/i.test(name)) return ts.ScriptKind.TS;
  if (/\.jsx$/i.test(name)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

// Check a single source string. Returns a structured report.
export async function typecheckSource(name, source, { strict = false } = {}) {
  const ts = await libs.typescript();
  const fileName = String(name || 'file.ts').replace(/^\/+/, '');
  const kind = scriptKind(fileName, ts);
  const opts = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    allowJs: true,
    checkJs: true,
    strict: !!strict,
    noEmit: true,
    skipLibCheck: true,
    jsx: ts.JsxEmit.Preserve,
    noResolve: true,
    noLib: true
  };
  const virtualText = String(source || '');
  // Minimal compiler host that works in the browser (no ts.sys dependency).
  // noResolve=true means no lib.d.ts / imports needed — we only check syntax
  // and local type errors, which is what matters for single-file fallback mode.
  const sourceFile = ts.createSourceFile(fileName, virtualText, opts.target, true, kind);
  const host = {
    getSourceFile: (f) => (String(f).replace(/\\/g, '/') === fileName ? sourceFile : undefined),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '',
    getCanonicalFileName: (f) => String(f).replace(/\\/g, '/'),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (f) => String(f).replace(/\\/g, '/') === fileName,
    readFile: (f) => (String(f).replace(/\\/g, '/') === fileName ? virtualText : undefined),
    readDirectory: () => [],
    directoryExists: () => true,
    getDirectories: () => []
  };
  const program = ts.createProgram([fileName], opts, host);
  const diags = ts.getPreEmitDiagnostics(program);
  // With noLib/noResolve we can't have lib.d.ts, so ignore the unavoidable
  // "Cannot find global type" / "lib.d.ts not found" noise. Keep real errors.
  const IGNORE = /Cannot find global type|Cannot find name '(Array|Boolean|Function|IArguments|Number|Object|RegExp|String|Symbol|console|window|document)'|lib\.d\.ts.*not found|Cannot find module/;
  const issues = diags
    .filter(d => !IGNORE.test(ts.flattenDiagnosticMessageText(d.messageText, '\n')))
    .slice(0, 50).map(d => {
      const pos = d.file && typeof d.start === 'number' ? d.file.getLineAndCharacterOfPosition(d.start) : null;
      return {
        severity: d.category === ts.DiagnosticCategory.Error ? 'error' : 'warning',
        line: pos ? pos.line + 1 : 0,
        column: pos ? pos.character + 1 : 0,
        message: ts.flattenDiagnosticMessageText(d.messageText, '\n')
      };
    });
  return {
    ok: issues.filter(i => i.severity === 'error').length === 0,
    file: fileName,
    errors: issues.filter(i => i.severity === 'error').length,
    warnings: issues.filter(i => i.severity === 'warning').length,
    issues
  };
}

export const typecheckTool = {
  requiresSandbox: false,
  description: 'Run TypeScript type checking on a JS/TS file in the workspace. Returns errors and warnings with line numbers. Use this to verify code correctness without executing it.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'path of the JS/TS file to check' },
      strict: { type: 'boolean', description: 'use strict type checking (default false)' }
    },
    required: ['name']
  },
  run: async (a, signal, workspace) => {
    const r = await workspace.read(a.name, a.__scope);
    const source = String((r && r.text) || '');
    if (!source.trim()) return { ok: false, error: '文件为空或不存在' };
    const result = await typecheckSource(a.name, source, { strict: !!a.strict });
    result.notice = result.ok ? '类型检查通过' : '类型检查发现问题';
    return result;
  }
};
