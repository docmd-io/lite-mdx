/**
 * --------------------------------------------------------------------
 * Tokenizer & AST-free JSX/MDX Parser for lite-mdx
 * --------------------------------------------------------------------
 */

import { ParsedJsxTag } from './types.js';
import { safeEval } from './expression.js';

export interface FencedState {
  cleanedText: string;
  fences: string[];
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Temporarily extracts code blocks, comments, and frontmatter to ensure
 * they are never parsed as JSX or expressions.
 */
export function protectFences(text: string): FencedState {
  const fences: string[] = [];
  const lines = text.split('\n');
  const outputLines: string[] = [];

  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;
  let fenceBuffer: string[] = [];

  // 1. Frontmatter check at document start (must begin at line 0)
  let startLine = 0;
  if (lines.length > 0 && lines[0].replace(/\r$/, '') === '---') {
    let fmEnd = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].replace(/\r$/, '') === '---') {
        fmEnd = i;
        break;
      }
    }
    if (fmEnd !== -1) {
      const fmContent = lines.slice(0, fmEnd + 1).join('\n');
      fences.push(fmContent);
      outputLines.push(`\x00DOCMD_LITEMDX_FENCE_${fences.length - 1}\x00`);
      startLine = fmEnd + 1;
    }
  }

  // 2. Multi-line code fence blocks (``` or ~~~ with any info string, attributes, or titles)
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    const lineClean = line.replace(/\r$/, '');

    if (!inFence) {
      const match = lineClean.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
      if (match) {
        const marker = match[1];
        const info = match[2];
        const ch = marker[0];
        if (ch !== '`' || !info.includes('`')) {
          inFence = true;
          fenceChar = ch;
          fenceLength = marker.length;
          fenceBuffer = [line];
          continue;
        }
      }
      outputLines.push(line);
    } else {
      fenceBuffer.push(line);
      const closeRegex = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLength},}[ \\t]*$`);
      if (closeRegex.test(lineClean)) {
        inFence = false;
        fences.push(fenceBuffer.join('\n'));
        outputLines.push(`\x00DOCMD_LITEMDX_FENCE_${fences.length - 1}\x00`);
        fenceBuffer = [];
      }
    }
  }

  if (inFence && fenceBuffer.length > 0) {
    fences.push(fenceBuffer.join('\n'));
    outputLines.push(`\x00DOCMD_LITEMDX_FENCE_${fences.length - 1}\x00`);
  }

  let cleaned = outputLines.join('\n');

  // 3. Protect HTML comments
  if (cleaned.includes('<!--')) {
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, (match) => {
      fences.push(match);
      return `\x00DOCMD_LITEMDX_FENCE_${fences.length - 1}\x00`;
    });
  }

  // 4. Protect <script> and <style> blocks
  if (cleaned.includes('<')) {
    cleaned = cleaned.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, (match) => {
      fences.push(match);
      return `\x00DOCMD_LITEMDX_FENCE_${fences.length - 1}\x00`;
    });
  }

  // 5. Protect inline code (backticks without paragraph breaks)
  if (cleaned.includes('`')) {
    cleaned = cleaned.replace(/(?<!`)(`+)(?!`)([^\r\n]+?)\1(?!`)/g, (match) => {
      fences.push(match);
      return `\x00DOCMD_LITEMDX_FENCE_${fences.length - 1}\x00`;
    });
  }

  return { cleanedText: cleaned, fences };
}

/**
 * Restores protected blocks back into the text.
 */
export function restoreFences(text: string, fences: string[]): string {
  if (fences.length === 0) return text;
  return text.replace(/\x00DOCMD_LITEMDX_FENCE_(\d+)\x00/g, (_, idx) => {
    const i = parseInt(idx, 10);
    return fences[i] !== undefined ? fences[i] : '';
  });
}

/**
 * Extracts import and export statements from the document top/body.
 */
export function parseImportsAndExports(
  text: string,
  scope: Record<string, any> = {}
): {
  cleanedText: string;
  imports: Array<{ raw: string; specifiers: string[]; source: string; defaultImport?: string }>;
  exports: Record<string, any>;
} {
  const imports: Array<{ raw: string; specifiers: string[]; source: string; defaultImport?: string }> = [];
  const exportsObj: Record<string, any> = {};

  if (!text.includes('import') && !text.includes('export')) {
    return { cleanedText: text, imports, exports: exportsObj };
  }

  // Parse imports: import { A, B } from 'source' or import A from 'source'
  const importRegex = /^import\s+(?:(?:(\w+)\s*,?\s*)?(?:\{([^}]+)\})?)\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
  let cleaned = text.replace(importRegex, (match, defaultImport, namedImports, source) => {
    const specifiers: string[] = [];
    if (namedImports) {
      namedImports.split(',').forEach((s: string) => {
        const item = s.trim();
        if (item) specifiers.push(item);
      });
    }
    imports.push({
      raw: match,
      source,
      defaultImport: defaultImport ? defaultImport.trim() : undefined,
      specifiers,
    });
    return '';
  });

  // Parse exports: export const name = value;
  const exportRegex = /^export\s+(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*([^;\r\n]+);?/gm;
  cleaned = cleaned.replace(exportRegex, (_match, varName, valueRaw) => {
    if (!DANGEROUS_KEYS.has(varName)) {
      const val = safeEval(valueRaw.trim(), { ...scope, ...exportsObj });
      exportsObj[varName] = val;
    }
    return '';
  });

  return { cleanedText: cleaned, imports, exports: exportsObj };
}

/**
 * Parses JSX attributes from an attribute string:
 * e.g. `title="Hello" count={42} active items={['a', 'b']} {...rest}`
 */
export function parseAttributes(
  rawAttrs: string,
  scope: Record<string, any> = {}
): Record<string, any> {
  const props: Record<string, any> = {};
  if (!rawAttrs || !rawAttrs.trim()) return props;

  const str = rawAttrs.trim();
  let i = 0;

  while (i < str.length) {
    while (i < str.length && /\s/.test(str[i])) i++;
    if (i >= str.length) break;

    // Spread attribute: {...obj}
    if (str[i] === '{' && str[i + 1] === '.' && str[i + 2] === '.' && str[i + 3] === '.') {
      let depth = 1;
      const start = i + 4;
      i += 4;
      let inStr: string | null = null;
      while (i < str.length && depth > 0) {
        const c = str[i];
        if (inStr) {
          if (c === '\\' && i + 1 < str.length) i++;
          else if (c === inStr) inStr = null;
        } else {
          if (c === '"' || c === "'" || c === '`') inStr = c;
          else if (c === '{') depth++;
          else if (c === '}') depth--;
        }
        i++;
      }
      const spreadExpr = str.slice(start, i - 1).trim();
      const spreadVal = safeEval(spreadExpr, scope);
      if (spreadVal && typeof spreadVal === 'object' && !Array.isArray(spreadVal)) {
        for (const k of Object.keys(spreadVal)) {
          if (!DANGEROUS_KEYS.has(k)) {
            props[k] = spreadVal[k];
          }
        }
      }
      continue;
    }

    // Read attribute key
    const keyStart = i;
    while (i < str.length && /[a-zA-Z0-9_$.:-]/.test(str[i])) i++;
    const key = str.slice(keyStart, i);
    if (!key) {
      i++;
      continue;
    }

    const isSafeKey = !DANGEROUS_KEYS.has(key);

    while (i < str.length && /\s/.test(str[i])) i++;

    // Boolean flag if not followed by '='
    if (i >= str.length || str[i] !== '=') {
      if (isSafeKey) props[key] = true;
      continue;
    }

    i++;
    while (i < str.length && /\s/.test(str[i])) i++;
    if (i >= str.length) {
      if (isSafeKey) props[key] = true;
      break;
    }

    const quote = str[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      while (i < str.length && str[i] !== quote) {
        if (str[i] === '\\' && i + 1 < str.length) i++;
        i++;
      }
      if (isSafeKey) props[key] = str.slice(valStart, i);
      i++;
    } else if (quote === '{') {
      i++;
      const valStart = i;
      let depth = 1;
      let inStr: string | null = null;
      while (i < str.length && depth > 0) {
        const c = str[i];
        if (inStr) {
          if (c === '\\' && i + 1 < str.length) i++;
          else if (c === inStr) inStr = null;
        } else {
          if (c === '"' || c === "'" || c === '`') inStr = c;
          else if (c === '{') depth++;
          else if (c === '}') depth--;
        }
        if (depth > 0) i++;
      }
      const expr = str.slice(valStart, i).trim();
      if (isSafeKey) props[key] = safeEval(expr, scope);
      i++;
    } else {
      const valStart = i;
      while (i < str.length && !/\s/.test(str[i])) i++;
      const rawVal = str.slice(valStart, i);
      if (isSafeKey) props[key] = safeEval(rawVal, scope);
    }
  }

  return props;
}

const TAG_NAME_START_RE = /<([A-Z][a-zA-Z0-9_$.-]*|[a-z0-9]+-[a-z0-9-]*)(?=[\s/>])/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Quote-aware and `{...}` brace-depth-aware scanner from right after `<TagName`
 * to the matching closing `>` or `/>` of the opening tag.
 * Fixes `<Card title="a > b" />` and `<Alert show={x > 0}>` without regex backtracking.
 */
function scanOpeningTagEnd(
  text: string,
  attrStart: number
): { end: number; rawAttrs: string; isSelfClosing: boolean } | null {
  let i = attrStart;
  let quote: string | null = null;
  let braceDepth = 0;

  while (i < text.length) {
    const c = text[i];

    if (quote) {
      if (c === '\\' && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (c === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      i++;
      continue;
    }

    if (c === '{') {
      braceDepth++;
      i++;
      continue;
    }

    if (c === '}') {
      if (braceDepth > 0) braceDepth--;
      i++;
      continue;
    }

    if (braceDepth === 0 && c === '>') {
      // Check if preceded by `/` (`/>`)
      let slashPos = i - 1;
      const isSelfClosing = slashPos >= attrStart && text[slashPos] === '/';
      const rawAttrs = text.slice(attrStart, isSelfClosing ? slashPos : i);
      return { end: i + 1, rawAttrs, isSelfClosing };
    }

    // Unquoted `<` at braceDepth 0 means this wasn't a closed JSX opening tag
    if (braceDepth === 0 && c === '<') {
      return null;
    }

    i++;
  }

  return null;
}

/**
 * Searches and parses top-level JSX tags within text.
 * Accurately tracks nesting depth and quote/brace-escaped `>` inside attributes.
 */
export function findNextJsxTag(
  text: string,
  startIndex: number = 0,
  scope: Record<string, any> = {}
): ParsedJsxTag | null {
  const startRegex = new RegExp(TAG_NAME_START_RE.source, 'g');
  startRegex.lastIndex = startIndex;

  let match: RegExpExecArray | null;
  while ((match = startRegex.exec(text)) !== null) {
    const tagStart = match.index;
    const tagName = match[1];
    const attrStart = tagStart + 1 + tagName.length;

    const scanned = scanOpeningTagEnd(text, attrStart);
    if (!scanned) {
      startRegex.lastIndex = attrStart;
      continue;
    }

    const rawOpening = text.slice(tagStart, scanned.end);
    const props = parseAttributes(scanned.rawAttrs, scope);

    if (scanned.isSelfClosing) {
      return {
        raw: rawOpening,
        tagName,
        props,
        isSelfClosing: true,
        start: tagStart,
        end: scanned.end,
      };
    }

    const escapedTag = escapeRegExp(tagName);
    const closePattern = new RegExp(`</${escapedTag}\\s*>`, 'g');
    const nestedOpenStart = new RegExp(`<${escapedTag}(?=[\\s/>])`, 'g');

    let depth = 1;
    let cursor = scanned.end;
    let finalEnd = -1;
    let children = '';

    while (depth > 0 && cursor < text.length) {
      closePattern.lastIndex = cursor;
      nestedOpenStart.lastIndex = cursor;

      const nextClose = closePattern.exec(text);
      if (!nextClose) {
        return {
          raw: rawOpening,
          tagName,
          props,
          isSelfClosing: true,
          start: tagStart,
          end: scanned.end,
        };
      }

      const nextOpenMatch = nestedOpenStart.exec(text);
      if (nextOpenMatch && nextOpenMatch.index < nextClose.index) {
        const nestedAttrStart = nextOpenMatch.index + 1 + tagName.length;
        const nestedScanned = scanOpeningTagEnd(text, nestedAttrStart);
        if (nestedScanned) {
          if (!nestedScanned.isSelfClosing) {
            depth++;
          }
          cursor = nestedScanned.end;
          continue;
        }
      }

      depth--;
      cursor = nextClose.index + nextClose[0].length;
      if (depth === 0) {
        finalEnd = cursor;
        children = text.slice(scanned.end, nextClose.index);
      }
    }

    if (finalEnd !== -1) {
      return {
        raw: text.slice(tagStart, finalEnd),
        tagName,
        props,
        children,
        isSelfClosing: false,
        start: tagStart,
        end: finalEnd,
      };
    }
  }

  return null;
}
