<div align="center">

  <h1>lite-mdx</h1>

  <p>
    <b>Zero-dependency static MDX and JSX compiler for Markdown engines and browsers.</b><br/>
    Parses JSX components and evaluates inline expressions without Babel, Unified, or heavy AST runtimes.
  </p>

  <p>
    <a href="https://www.npmjs.com/package/lite-mdx"><img src="https://img.shields.io/npm/v/lite-mdx.svg?style=flat-square&color=CB3837" alt="npm version"></a>
    <a href="https://www.npmjs.com/package/lite-mdx?activeTab=versions"><img src="https://img.shields.io/npm/dm/lite-mdx.svg?style=flat-square&color=38bd24" alt="monthly downloads"></a>
    <a href="https://github.com/docmd-io/lite-mdx"><img src="https://img.shields.io/github/stars/docmd-io/lite-mdx?style=flat-square&logo=github" alt="GitHub stars"></a>
    <a href="https://github.com/docmd-io/lite-mdx/blob/main/LICENSE"><img src="https://img.shields.io/github/license/docmd-io/lite-mdx.svg?style=flat-square&color=A31F34" alt="MIT licence"></a>
  </p>

  <p><b>
    <a href="https://docs.docmd.io/lite-mdx/">Documentation</a> &nbsp;•&nbsp;
    <a href="https://www.npmjs.com/package/lite-mdx">npm</a> &nbsp;•&nbsp;
    <a href="https://github.com/docmd-io/lite-mdx/issues">Issues</a>
  </b></p>

</div>

## Install

```bash
npm install lite-mdx
```

## Quick Start

```ts
import { compile } from 'lite-mdx';

const result = compile('<Callout type="tip">Version {version}</Callout>', {
  scope: { version: '1.0' },
  components: {
    Callout: (props, children) => `<div class="callout ${props.type}">${children}</div>`
  }
});

console.log(result.content);
```

## Capabilities

* **Zero dependencies:** Compiles JSX tags, `{expressions}`, and `{...spread}` props into static Markdown or HTML without Babel.
* **Custom component mapping:** Pass render functions or template strings while preserving unknown HTML or Web Components by default.
* **Import and export extraction:** Extracts `import` statements and `export const` declarations cleanly alongside compiled output.
* **Universal runtime:** Works in Node.js build pipelines, browsers, and edge workers.

**[Read the full lite-mdx documentation →](https://docs.docmd.io/lite-mdx/)**

## Ecosystem

`lite-mdx` is an independent library maintained within the [docmd](https://github.com/docmd-io/docmd) ecosystem.

## Licence

MIT Licence. See [LICENSE](https://github.com/docmd-io/lite-mdx/blob/main/LICENSE) for details.