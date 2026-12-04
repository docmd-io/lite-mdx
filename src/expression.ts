/**
 * --------------------------------------------------------------------
 * Safe sandboxed expression evaluator for lite-mdx
 * --------------------------------------------------------------------
 */

const BLACKLIST_GLOBALS = [
  'process',
  'require',
  'globalThis',
  'global',
  'Function',
  'Reflect',
  'Proxy',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'child_process',
  'fs',
  'Buffer',
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'window',
  'document',
  'self',
];

const DANGEROUS_PROPS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_IDENT_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

const RESERVED_WORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let',
  'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static',
  'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void',
  'while', 'with', 'yield', 'await',
]);

const MAX_EXPR_CACHE = 512;
const exprFnCache = new Map<string, (...args: any[]) => any>();

/**
 * Replaces string literals (`"..."`, `'...'`, `` `...` ``) with harmless spaces
 * so structural security checks only inspect executable expression tokens,
 * while still catching bracket-literal prototype access like `x['constructor']`.
 */
function stripStringLiterals(expr: string): string {
  let out = '';
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += '""';
      i++;
      while (i < expr.length && expr[i] !== quote) {
        if (expr[i] === '\\' && i + 1 < expr.length) {
          i += 2;
          continue;
        }
        // Preserve `${...}` interpolations inside template literals so they are still audited!
        if (quote === '`' && expr[i] === '$' && expr[i + 1] === '{') {
          out += '+(';
          i += 2;
          let depth = 1;
          while (i < expr.length && depth > 0) {
            if (expr[i] === '{') depth++;
            else if (expr[i] === '}') depth--;
            if (depth > 0) out += expr[i];
            i++;
          }
          out += ')+""';
          continue;
        }
        i++;
      }
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Static security gate preventing prototype-chain sandbox escapes (`constructor`,
 * `__proto__`, `prototype`), dynamic `import()`, `eval()`, `Function`, computed
 * bracket invocation (`x['con'+'structor'](...)`), and state mutation.
 */
function isUnsafeExpression(expr: string): boolean {
  // Catch bracket-quoted prototype/constructor access before stripping strings
  if (/\[\s*['"`]\s*(?:constructor|__proto__|prototype)\s*['"`]\s*\]/.test(expr)) {
    return true;
  }

  const stripped = stripStringLiterals(expr);

  // Block prototype chain & meta-programming identifiers
  if (/\b(?:__proto__|prototype|constructor|eval|Function|Reflect|Proxy|AsyncFunction|GeneratorFunction)\b/.test(stripped)) {
    return true;
  }

  // Block dynamic ES import()
  if (/\bimport\s*\(/.test(stripped)) {
    return true;
  }

  // Block invoking a computed bracket lookup (e.g. ""['con'+'structor']('return process')())
  if (/\]\s*\(/.test(stripped)) {
    return true;
  }

  // Block state mutation / assignment operators (`=`, `++`, `--`, `delete`) while allowing `==`, `===`, `!=`, `!==`, `<=`, `>=`, `=>`
  if (/(?<![=!<>])=(?![=>])|\+\+|--|\bdelete\b/.test(stripped)) {
    return true;
  }

  return false;
}

export interface SafeEvalResult {
  success: boolean;
  value?: any;
}

/**
 * Safely evaluates an inline expression string against an isolated scope,
 * returning both a success indicator and the evaluated value.
 */
export function safeEvalResult(expr: string, scope: Record<string, any> = {}): SafeEvalResult {
  const trimmed = expr.trim();
  if (!trimmed) return { success: true, value: '' };

  // 1. Primitive literal fast paths
  if (trimmed === 'true') return { success: true, value: true };
  if (trimmed === 'false') return { success: true, value: false };
  if (trimmed === 'null') return { success: true, value: null };
  if (trimmed === 'undefined') return { success: true, value: undefined };
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return { success: true, value: Number(trimmed) };

  // Exact single quoted string literal (without operations/methods)
  if (/^"([^"\\]|\\.)*"$/.test(trimmed)) {
    try {
      return { success: true, value: JSON.parse(trimmed) };
    } catch {
      return { success: true, value: trimmed.slice(1, -1) };
    }
  }
  if (/^'([^'\\]|\\.)*'$/.test(trimmed)) {
    return { success: true, value: trimmed.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\') };
  }
  if (/^`([^`\\$]|\\.)*`$/.test(trimmed)) {
    return { success: true, value: trimmed.slice(1, -1).replace(/\\`/g, '`').replace(/\\\\/g, '\\') };
  }

  // 2. Direct property path fast path (e.g. "frontmatter.title" or "config.siteTitle")
  if (/^[a-zA-Z_$][a-zA-Z0-9_$.]*$/.test(trimmed)) {
    const parts = trimmed.split('.');
    for (const p of parts) {
      if (DANGEROUS_PROPS.has(p)) {
        return { success: false, value: undefined };
      }
    }
    const rootVar = parts[0];
    if (!scope || !Object.prototype.hasOwnProperty.call(scope, rootVar)) {
      return { success: false, value: undefined };
    }
    let curr: any = scope;
    for (const p of parts) {
      if (curr === null || curr === undefined || typeof curr !== 'object') {
        return { success: true, value: undefined };
      }
      if (!Object.prototype.hasOwnProperty.call(curr, p)) {
        return { success: true, value: undefined };
      }
      curr = curr[p];
    }
    return { success: true, value: curr };
  }

  // 3. Security guard against sandbox escapes & mutations
  if (isUnsafeExpression(trimmed)) {
    return { success: false, value: undefined };
  }

  // 4. Isolated evaluator with valid-identifier filtering & compiled function LRU cache
  try {
    const safeScope = scope && typeof scope === 'object' ? scope : {};
    const keys: string[] = [];
    const values: any[] = [];
    const seenKeys = new Set<string>();

    for (const k of Object.keys(safeScope)) {
      if (!VALID_IDENT_RE.test(k) || RESERVED_WORDS.has(k) || DANGEROUS_PROPS.has(k)) {
        continue;
      }
      seenKeys.add(k);
      keys.push(k);
      values.push(safeScope[k]);
    }

    for (const bad of BLACKLIST_GLOBALS) {
      if (!seenKeys.has(bad)) {
        seenKeys.add(bad);
        keys.push(bad);
        values.push(undefined);
      }
    }

    const cacheKey = `${keys.join(',')}\0${trimmed}`;
    let fn = exprFnCache.get(cacheKey);
    if (!fn) {
      fn = new Function(...keys, `"use strict"; return (${trimmed});`) as (...args: any[]) => any;
      if (exprFnCache.size >= MAX_EXPR_CACHE) {
        const oldest = exprFnCache.keys().next().value;
        if (oldest !== undefined) exprFnCache.delete(oldest);
      }
      exprFnCache.set(cacheKey, fn);
    }

    const val = fn(...values);
    // Never leak raw Function / constructor references out of expressions
    if (typeof val === 'function') {
      return { success: false, value: undefined };
    }
    return { success: true, value: val };
  } catch {
    return { success: false, value: undefined };
  }
}

/**
 * Safely evaluates an inline expression string against an isolated scope.
 */
export function safeEval(expr: string, scope: Record<string, any> = {}): any {
  return safeEvalResult(expr, scope).value;
}
