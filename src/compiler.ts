/**
 * --------------------------------------------------------------------
 * High-performance MDX Compiler for lite-mdx
 * --------------------------------------------------------------------
 */

import { MdxCompileOptions, MdxResult } from './types.js';
import { safeEvalResult } from './expression.js';
import {
  protectFences,
  restoreFences,
  parseImportsAndExports,
  findNextJsxTag,
} from './parser.js';

const ESCAPE_ATTR_TEST_RE = /[&"<>]/;
const ESCAPE_ATTR_REPLACE_RE = /[&"<>]/g;
const ATTR_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '"': '&quot;',
  '<': '&lt;',
  '>': '&gt;',
};

const SAFE_HTML_ATTR_KEY_RE = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;
const IMPORT_EXPORT_HINT_RE = /(?:^|\n)[ \t]*(?:import|export)\s/;

function escapeHtmlAttr(val: any): string {
  if (typeof val === 'object') {
    val = JSON.stringify(val);
  }
  const str = String(val);
  return ESCAPE_ATTR_TEST_RE.test(str)
    ? str.replace(ESCAPE_ATTR_REPLACE_RE, (ch) => ATTR_ESCAPE_MAP[ch])
    : str;
}

function propsToHtmlAttrs(props: Record<string, any>): string {
  const attrs: string[] = [];
  for (const [key, val] of Object.entries(props)) {
    if (!SAFE_HTML_ATTR_KEY_RE.test(key)) continue;
    if (val === false || val === null || val === undefined) continue;
    if (val === true) {
      attrs.push(key);
    } else {
      attrs.push(`${key}="${escapeHtmlAttr(val)}"`);
    }
  }
  return attrs.length > 0 ? ' ' + attrs.join(' ') : '';
}

/**
 * Replaces inline `{expression}` tags in markdown with evaluated values,
 * and unescapes `\{` and `\}`.
 */
function evaluateTextExpressions(text: string, scope: Record<string, any>): string {
  if (!text.includes('{') && !text.includes('\\}')) {
    return text;
  }

  let result = '';
  let i = 0;

  while (i < text.length) {
    if (text[i] === '\\' && (text[i + 1] === '{' || text[i + 1] === '}')) {
      result += text[i + 1];
      i += 2;
      continue;
    }

    if (text[i] === '{') {
      let depth = 1;
      let inStr: string | null = null;
      let j = i + 1;
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (inStr) {
          if (c === '\\' && j + 1 < text.length) {
            j += 2;
            continue;
          }
          if (c === inStr) inStr = null;
        } else {
          if (c === '"' || c === "'" || c === '`') {
            inStr = c;
          } else if (c === '{') {
            depth++;
          } else if (c === '}') {
            depth--;
          }
        }
        if (depth > 0) j++;
      }

      if (depth === 0) {
        const rawWithBraces = text.slice(i, j + 1);
        const expr = text.slice(i + 1, j).trim();
        if (expr) {
          const { success, value } = safeEvalResult(expr, scope);
          if (success) {
            result +=
              value === undefined || value === null
                ? ''
                : typeof value === 'object'
                  ? JSON.stringify(value)
                  : String(value);
          } else {
            result += rawWithBraces;
          }
        } else {
          result += rawWithBraces;
        }
        i = j + 1;
        continue;
      }
    }

    result += text[i];
    i++;
  }

  return result;
}

/**
 * Recursively renders parsed JSX tags within a text string.
 */
function processJsxInText(
  text: string,
  options: MdxCompileOptions,
  mergedScope: Record<string, any>
): string {
  if (!text.includes('<')) return text;

  const components = options.components || {};
  const allowUnknown = options.allowUnknownTags !== false;
  let result = '';
  let cursor = 0;

  while (cursor < text.length) {
    const tag = findNextJsxTag(text, cursor, mergedScope);
    if (!tag) {
      result += text.slice(cursor);
      break;
    }

    result += text.slice(cursor, tag.start);

    let processedChildren = tag.children;
    if (processedChildren && (processedChildren.includes('<') || processedChildren.includes('{'))) {
      processedChildren = processJsxInText(processedChildren, options, mergedScope);
    }

    let rendered = '';
    const customHandler = Object.prototype.hasOwnProperty.call(components, tag.tagName)
      ? components[tag.tagName]
      : undefined;

    if (typeof customHandler === 'function') {
      rendered = String(customHandler(tag.props, processedChildren));
    } else if (typeof customHandler === 'string') {
      rendered = customHandler;
    } else if (options.onUnknownComponent) {
      rendered = options.onUnknownComponent(tag.tagName, tag.props, processedChildren);
    } else if (allowUnknown) {
      const attrsStr = propsToHtmlAttrs(tag.props);
      if (tag.isSelfClosing) {
        rendered = `<${tag.tagName}${attrsStr} />`;
      } else {
        rendered = `<${tag.tagName}${attrsStr}>${processedChildren || ''}</${tag.tagName}>`;
      }
    } else {
      rendered = tag.raw;
    }

    result += rendered;
    cursor = tag.end;
  }

  return result;
}

/**
 * Compiles MDX source text into clean Markdown / HTML output.
 */
export function compile(mdx: string, options: MdxCompileOptions = {}): MdxResult {
  if (!mdx || typeof mdx !== 'string') {
    return { content: '', exports: {}, imports: [] };
  }

  // O(1)-ish bypass for plain Markdown documents with no JSX, expressions, or ESM declarations
  if (
    !mdx.includes('<') &&
    !mdx.includes('{') &&
    !mdx.includes('\\}') &&
    !IMPORT_EXPORT_HINT_RE.test(mdx)
  ) {
    return { content: mdx, exports: {}, imports: [] };
  }

  // 1. Protect code blocks, backticks, comments, and frontmatter
  const { cleanedText: textNoFences, fences } = protectFences(mdx);

  // 2. Extract and strip import/export statements
  const initialScope = options.scope || {};
  const { cleanedText: textNoImports, imports, exports: parsedExports } = parseImportsAndExports(
    textNoFences,
    initialScope
  );

  const mergedScope = {
    ...initialScope,
    ...parsedExports,
  };

  // 3. Process JSX components
  let transformed = processJsxInText(textNoImports, options, mergedScope);

  // 4. Evaluate text expressions { ... } if enabled
  if (options.evaluateExpressions !== false) {
    transformed = evaluateTextExpressions(transformed, mergedScope);
  }

  // 5. Restore protected code blocks & frontmatter untouched
  const finalContent = restoreFences(transformed, fences);

  return {
    content: finalContent,
    exports: parsedExports,
    imports,
  };
}

/**
 * Shortcut to compile and evaluate MDX directly to string.
 */
export function evaluate(mdx: string, scope: Record<string, any> = {}): string {
  const result = compile(mdx, { scope });
  return result.content;
}
