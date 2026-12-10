/**
 * --------------------------------------------------------------------
 * Safe zero-eval recursive-descent expression evaluator for lite-mdx.
 * Never invokes `eval` or `new Function` — impossible to escape sandbox.
 * --------------------------------------------------------------------
 */

const DANGEROUS_PROPS = new Set(['__proto__', 'constructor', 'prototype']);

const SAFE_STRING_METHODS = new Set([
  'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd',
  'slice', 'substring', 'startsWith', 'endsWith', 'includes',
  'indexOf', 'lastIndexOf', 'split', 'replace', 'replaceAll',
  'repeat', 'padStart', 'padEnd', 'charAt', 'at', 'concat',
]);

const SAFE_ARRAY_METHODS = new Set([
  'join', 'slice', 'includes', 'indexOf', 'lastIndexOf', 'concat', 'at', 'flat',
]);

const SAFE_NUMBER_METHODS = new Set(['toFixed', 'toString', 'toPrecision']);

const MAX_AST_DEPTH = 64;
const MAX_TOKENS = 512;

type TokType =
  | 'num' | 'str' | 'ident' | 'op' | 'punct' | 'tpl' | 'eof';

interface Token {
  type: TokType;
  value: string;
  parts?: Array<{ kind: 'text'; text: string } | { kind: 'expr'; expr: string }>;
}

function unescapeString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[++i];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === '0') out += '\0';
      else if (next === 'u') {
        if (raw[i + 1] === '{') {
          const end = raw.indexOf('}', i + 2);
          if (end === -1) throw new Error('Invalid unicode escape');
          const cp = parseInt(raw.slice(i + 2, end), 16);
          if (!Number.isFinite(cp)) throw new Error('Invalid unicode escape');
          out += String.fromCodePoint(cp);
          i = end;
        } else {
          const hex = raw.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('Invalid unicode escape');
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        }
      } else if (next === 'x') {
        const hex = raw.slice(i + 1, i + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('Invalid hex escape');
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2;
      } else {
        out += next;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = src.length;

  while (i < len) {
    if (tokens.length >= MAX_TOKENS) throw new Error('Expression too complex');
    const ch = src[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    // Comments — reject or skip safely (never allow tricking token boundaries)
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) throw new Error('Unterminated comment');
      i = end + 2;
      continue;
    }

    // Strings ('...' or "...")
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      const start = i;
      while (i < len && src[i] !== quote) {
        if (src[i] === '\\') i += 2;
        else i++;
      }
      if (i >= len) throw new Error('Unterminated string');
      const raw = src.slice(start, i);
      i++;
      tokens.push({ type: 'str', value: unescapeString(raw) });
      continue;
    }

    // Template literals (`...${expr}...`)
    if (ch === '`') {
      i++;
      const parts: NonNullable<Token['parts']> = [];
      let textBuf = '';
      while (i < len && src[i] !== '`') {
        if (src[i] === '\\' && i + 1 < len) {
          textBuf += unescapeString(src.slice(i, i + 2));
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          if (textBuf) {
            parts.push({ kind: 'text', text: textBuf });
            textBuf = '';
          }
          i += 2;
          const exprStart = i;
          let depth = 1;
          while (i < len && depth > 0) {
            const c = src[i];
            if (c === '"' || c === "'" || c === '`') {
              const q = c;
              i++;
              while (i < len && src[i] !== q) {
                if (src[i] === '\\') i += 2;
                else i++;
              }
              i++;
              continue;
            }
            if (c === '{') depth++;
            else if (c === '}') depth--;
            if (depth > 0) i++;
          }
          if (depth !== 0) throw new Error('Unterminated template expression');
          parts.push({ kind: 'expr', expr: src.slice(exprStart, i) });
          i++; // consume closing }
          continue;
        }
        textBuf += src[i++];
      }
      if (i >= len) throw new Error('Unterminated template literal');
      i++;
      if (textBuf) parts.push({ kind: 'text', text: textBuf });
      tokens.push({ type: 'tpl', value: '', parts });
      continue;
    }

    // Numbers
    if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const start = i;
      if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        i += 2;
        while (i < len && /[0-9a-fA-F]/.test(src[i])) i++;
      } else {
        while (i < len && src[i] >= '0' && src[i] <= '9') i++;
        if (src[i] === '.' && src[i + 1] >= '0' && src[i + 1] <= '9') {
          i++;
          while (i < len && src[i] >= '0' && src[i] <= '9') i++;
        }
        if ((src[i] === 'e' || src[i] === 'E')) {
          i++;
          if (src[i] === '+' || src[i] === '-') i++;
          while (i < len && src[i] >= '0' && src[i] <= '9') i++;
        }
      }
      tokens.push({ type: 'num', value: src.slice(start, i) });
      continue;
    }

    // Identifiers (reject unicode escape sequences in identifiers)
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[a-zA-Z0-9_$]/.test(src[i])) i++;
      tokens.push({ type: 'ident', value: src.slice(start, i) });
      continue;
    }

    // Multi-char operators
    const three = src.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '...') {
      tokens.push({ type: three === '...' ? 'punct' : 'op', value: three });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (
      two === '==' || two === '!=' || two === '<=' || two === '>=' ||
      two === '&&' || two === '||' || two === '??' || two === '**' ||
      two === '?.'
    ) {
      tokens.push({ type: two === '?.' ? 'punct' : 'op', value: two });
      i += 2;
      continue;
    }

    // Single-char operators / punctuation (note: `=` alone is NOT allowed — no assignment)
    if ('+-*/%<>!'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if ('()[]{}:.,?'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch });
      i++;
      continue;
    }

    throw new Error(`Unexpected token: ${ch}`);
  }

  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

class SafeEvaluator {
  private pos = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[], private readonly scope: Record<string, any>) {}

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    return this.tokens[this.pos++];
  }

  private match(type: TokType, value?: string): boolean {
    const t = this.peek();
    if (t.type === type && (value === undefined || t.value === value)) {
      this.pos++;
      return true;
    }
    return false;
  }

  private expect(type: TokType, value?: string): Token {
    const t = this.peek();
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw new Error(`Expected ${value ?? type}, got ${t.value || t.type}`);
    }
    return this.consume();
  }

  private enter(): void {
    if (++this.depth > MAX_AST_DEPTH) throw new Error('Max expression depth exceeded');
  }

  private leave(): void {
    this.depth--;
  }

  evaluate(): any {
    const val = this.parseTernary();
    if (this.peek().type !== 'eof') {
      throw new Error(`Unexpected trailing token: ${this.peek().value}`);
    }
    return val;
  }

  private parseTernary(): any {
    this.enter();
    try {
      const cond = this.parseNullish();
      if (this.match('punct', '?')) {
        const truthy = this.parseTernary();
        this.expect('punct', ':');
        const falsy = this.parseTernary();
        return cond ? truthy : falsy;
      }
      return cond;
    } finally {
      this.leave();
    }
  }

  private parseNullish(): any {
    let left = this.parseOr();
    while (this.match('op', '??')) {
      const right = this.parseOr();
      left = left !== null && left !== undefined ? left : right;
    }
    return left;
  }

  private parseOr(): any {
    let left = this.parseAnd();
    while (this.match('op', '||')) {
      const right = this.parseAnd();
      left = left || right;
    }
    return left;
  }

  private parseAnd(): any {
    let left = this.parseEquality();
    while (this.match('op', '&&')) {
      const right = this.parseEquality();
      left = left && right;
    }
    return left;
  }

  private parseEquality(): any {
    let left = this.parseRelational();
    while (true) {
      if (this.match('op', '===')) left = left === this.parseRelational();
      else if (this.match('op', '!==')) left = left !== this.parseRelational();
      else if (this.match('op', '==')) left = left == this.parseRelational();
      else if (this.match('op', '!=')) left = left != this.parseRelational();
      else break;
    }
    return left;
  }

  private parseRelational(): any {
    let left = this.parseAdditive();
    while (true) {
      if (this.match('op', '<')) left = left < this.parseAdditive();
      else if (this.match('op', '<=')) left = left <= this.parseAdditive();
      else if (this.match('op', '>')) left = left > this.parseAdditive();
      else if (this.match('op', '>=')) left = left >= this.parseAdditive();
      else break;
    }
    return left;
  }

  private parseAdditive(): any {
    let left = this.parseMultiplicative();
    while (true) {
      if (this.match('op', '+')) left = left + this.parseMultiplicative();
      else if (this.match('op', '-')) left = left - this.parseMultiplicative();
      else break;
    }
    return left;
  }

  private parseMultiplicative(): any {
    let left = this.parseExponent();
    while (true) {
      if (this.match('op', '*')) left = left * this.parseExponent();
      else if (this.match('op', '/')) left = left / this.parseExponent();
      else if (this.match('op', '%')) left = left % this.parseExponent();
      else break;
    }
    return left;
  }

  private parseExponent(): any {
    const left = this.parseUnary();
    if (this.match('op', '**')) {
      return Math.pow(left, this.parseExponent());
    }
    return left;
  }

  private parseUnary(): any {
    if (this.match('op', '!')) return !this.parseUnary();
    if (this.match('op', '-')) return -this.parseUnary();
    if (this.match('op', '+')) return +this.parseUnary();
    if (this.peek().type === 'ident' && this.peek().value === 'typeof') {
      this.consume();
      // `typeof undeclared` safely evaluates to 'undefined' just like JS
      if (this.peek().type === 'ident') {
        const nextTok = this.tokens[this.pos + 1];
        if (!nextTok || (nextTok.type !== 'punct' || (nextTok.value !== '.' && nextTok.value !== '[' && nextTok.value !== '?.' && nextTok.value !== '('))) {
          const name = this.consume().value;
          if (DANGEROUS_PROPS.has(name)) return 'undefined';
          if (name === 'true' || name === 'false') return 'boolean';
          if (name === 'null') return 'object';
          if (name === 'undefined') return 'undefined';
          if (!Object.prototype.hasOwnProperty.call(this.scope, name)) return 'undefined';
          return typeof this.scope[name];
        }
      }
      return typeof this.parseUnary();
    }
    return this.parsePostfix();
  }

  private readSafeProp(obj: any, key: any, optional: boolean): any {
    if (obj === null || obj === undefined) {
      if (optional) return undefined;
      throw new Error('Cannot read property of null or undefined');
    }
    const prop = String(key);
    if (DANGEROUS_PROPS.has(prop)) {
      throw new Error(`Blocked property access: ${prop}`);
    }
    if (typeof obj === 'string') {
      if (prop === 'length') return obj.length;
      const idx = Number(prop);
      if (Number.isInteger(idx) && idx >= 0 && idx < obj.length) return obj[idx];
      return undefined;
    }
    if (Array.isArray(obj)) {
      if (prop === 'length') return obj.length;
      if (Object.prototype.hasOwnProperty.call(obj, prop)) return obj[prop as any];
      return undefined;
    }
    if (typeof obj === 'object') {
      if (!Object.prototype.hasOwnProperty.call(obj, prop)) return undefined;
      const val = obj[prop];
      if (typeof val === 'function') throw new Error('Function property access blocked');
      return val;
    }
    return undefined;
  }

  private callSafeMethod(obj: any, methodName: string, args: any[], optional: boolean): any {
    if (obj === null || obj === undefined) {
      if (optional) return undefined;
      throw new Error('Cannot call method on null or undefined');
    }
    if (DANGEROUS_PROPS.has(methodName)) {
      throw new Error(`Blocked method: ${methodName}`);
    }
    if (typeof obj === 'string' && SAFE_STRING_METHODS.has(methodName)) {
      return (obj as any)[methodName](...args);
    }
    if (Array.isArray(obj) && SAFE_ARRAY_METHODS.has(methodName)) {
      return (obj as any)[methodName](...args);
    }
    if (typeof obj === 'number' && SAFE_NUMBER_METHODS.has(methodName)) {
      return (obj as any)[methodName](...args);
    }
    throw new Error(`Method call not allowed: ${methodName}`);
  }

  private parseArgList(): any[] {
    const args: any[] = [];
    this.expect('punct', '(');
    if (!this.match('punct', ')')) {
      do {
        args.push(this.parseTernary());
      } while (this.match('punct', ','));
      this.expect('punct', ')');
    }
    return args;
  }

  private parsePostfix(): any {
    let val = this.parsePrimary();
    while (true) {
      const isOpt = this.match('punct', '?.');
      if (isOpt || this.match('punct', '.')) {
        const propTok = this.expect('ident');
        const propName = propTok.value;
        if (DANGEROUS_PROPS.has(propName)) {
          throw new Error(`Blocked property: ${propName}`);
        }
        if (this.peek().type === 'punct' && this.peek().value === '(') {
          const args = this.parseArgList();
          val = this.callSafeMethod(val, propName, args, isOpt);
        } else {
          val = this.readSafeProp(val, propName, isOpt);
        }
        continue;
      }
      if (this.match('punct', '[')) {
        const key = this.parseTernary();
        this.expect('punct', ']');
        // Never allow invoking a computed bracket property (`obj[expr](...)`)
        if (this.peek().type === 'punct' && this.peek().value === '(') {
          throw new Error('Computed method invocation is not allowed');
        }
        val = this.readSafeProp(val, key, false);
        continue;
      }
      // Reject direct function calls and tagged template literals
      if (this.peek().type === 'punct' && this.peek().value === '(') {
        throw new Error('Arbitrary function invocation is not allowed');
      }
      if (this.peek().type === 'tpl') {
        throw new Error('Tagged template literals are not allowed');
      }
      break;
    }
    return val;
  }

  private parsePrimary(): any {
    const tok = this.peek();

    if (tok.type === 'num') {
      this.consume();
      const num = Number(tok.value);
      if (Number.isNaN(num)) throw new Error('Invalid number');
      return num;
    }

    if (tok.type === 'str') {
      this.consume();
      return tok.value;
    }

    if (tok.type === 'tpl') {
      this.consume();
      let out = '';
      for (const part of tok.parts || []) {
        if (part.kind === 'text') {
          out += part.text;
        } else {
          const res = safeEvalResult(part.expr, this.scope);
          if (!res.success) throw new Error('Invalid template interpolation');
          out += String(res.value ?? '');
        }
      }
      return out;
    }

    if (tok.type === 'ident') {
      this.consume();
      if (tok.value === 'true') return true;
      if (tok.value === 'false') return false;
      if (tok.value === 'null') return null;
      if (tok.value === 'undefined') return undefined;
      if (DANGEROUS_PROPS.has(tok.value)) {
        throw new Error(`Blocked identifier: ${tok.value}`);
      }
      if (!Object.prototype.hasOwnProperty.call(this.scope, tok.value)) {
        throw new Error(`Unknown identifier: ${tok.value}`);
      }
      const val = this.scope[tok.value];
      if (typeof val === 'function') {
        throw new Error('Function values cannot be evaluated in MDX expressions');
      }
      return val;
    }

    if (this.match('punct', '(')) {
      const val = this.parseTernary();
      this.expect('punct', ')');
      return val;
    }

    if (this.match('punct', '[')) {
      const arr: any[] = [];
      if (!this.match('punct', ']')) {
        do {
          if (this.peek().type === 'punct' && this.peek().value === ']') break;
          if (this.match('punct', '...')) {
            const spread = this.parseTernary();
            if (!Array.isArray(spread)) throw new Error('Spread target must be an array');
            arr.push(...spread);
          } else {
            arr.push(this.parseTernary());
          }
        } while (this.match('punct', ','));
        this.expect('punct', ']');
      }
      return arr;
    }

    if (this.match('punct', '{')) {
      const obj: Record<string, any> = Object.create(null);
      const out: Record<string, any> = {};
      if (!this.match('punct', '}')) {
        do {
          if (this.peek().type === 'punct' && this.peek().value === '}') break;
          if (this.match('punct', '...')) {
            const spread = this.parseTernary();
            if (spread && typeof spread === 'object') {
              for (const [k, v] of Object.entries(spread)) {
                if (!DANGEROUS_PROPS.has(k)) {
                  obj[k] = v;
                  out[k] = v;
                }
              }
            }
          } else {
            const keyTok = this.peek();
            let key: string;
            if (keyTok.type === 'ident' || keyTok.type === 'str' || keyTok.type === 'num') {
              this.consume();
              key = keyTok.value;
            } else {
              throw new Error(`Invalid object key: ${keyTok.value}`);
            }
            if (DANGEROUS_PROPS.has(key)) {
              throw new Error(`Blocked object key: ${key}`);
            }
            let val: any;
            if (this.match('punct', ':')) {
              val = this.parseTernary();
            } else if (keyTok.type === 'ident') {
              if (!Object.prototype.hasOwnProperty.call(this.scope, key)) {
                throw new Error(`Unknown shorthand identifier: ${key}`);
              }
              val = this.scope[key];
            } else {
              throw new Error('Expected : in object literal');
            }
            obj[key] = val;
            out[key] = val;
          }
        } while (this.match('punct', ','));
        this.expect('punct', '}');
      }
      return out;
    }

    throw new Error(`Unexpected token: ${tok.value || tok.type}`);
  }
}

export interface SafeEvalResult {
  success: boolean;
  value?: any;
}

/**
 * Safely evaluates an inline expression string against an isolated scope
 * using a zero-eval recursive-descent evaluator (never calls `new Function`).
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

  // Exact single quoted string literal
  if (/^"([^"\\]|\\.)*"$/.test(trimmed)) {
    try {
      return { success: true, value: JSON.parse(trimmed) };
    } catch {
      return { success: true, value: unescapeString(trimmed.slice(1, -1)) };
    }
  }
  if (/^'([^'\\]|\\.)*'$/.test(trimmed)) {
    return { success: true, value: unescapeString(trimmed.slice(1, -1)) };
  }
  if (/^`([^`\\$]|\\.)*`$/.test(trimmed)) {
    return { success: true, value: unescapeString(trimmed.slice(1, -1)) };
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
    if (typeof curr === 'function') {
      return { success: false, value: undefined };
    }
    return { success: true, value: curr };
  }

  // 3. Zero-eval recursive-descent AST evaluation
  try {
    const safeScope = scope && typeof scope === 'object' ? scope : {};
    const tokens = tokenize(trimmed);
    const val = new SafeEvaluator(tokens, safeScope).evaluate();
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
