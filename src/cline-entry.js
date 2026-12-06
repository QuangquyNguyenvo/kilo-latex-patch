// Bundled into dist/cline-math.js and prepended to Cline's Streamdown chunk.
// Cline renders chat with Streamdown, which already has a `plugins.math` slot
// ({ remarkPlugin, rehypePlugin }); this file fills it. Cline's frontend is
// embedded in cline-app.exe and new files cannot be added there, so the KaTeX
// CSS (with fonts as data: URIs) is inlined too. __KLP_CSS__ is set at build.
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { preprocessMath } from './preprocess.js';

function injectCss() {
  try {
    if (typeof document === 'undefined' || document.getElementById('kilo-latex-patch-css')) return;
    const style = document.createElement('style');
    style.id = 'kilo-latex-patch-css';
    style.textContent = [
      __KLP_CSS__,
      '.cline-markdown .katex-display{overflow-x:auto;overflow-y:hidden;padding:2px 0;margin:.6em 0}',
      '.cline-markdown .katex{font-size:1.1em}',
      '.cline-markdown .katex-error{color:inherit!important;opacity:.75;font-family:ui-monospace,monospace;font-size:.9em}',
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  } catch {
    /* never break the app */
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectCss, { once: true });
  else injectCss();
}

const remarkMathPlugin = function () {
  return remarkMath.call(this, { singleDollarTextMath: false });
};

const rehypeKatexPlugin = function () {
  const transform = rehypeKatex.call(this, { throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' });
  return function (tree, file) {
    try {
      return transform(tree, file);
    } catch {
      return tree;
    }
  };
};

function safePreprocess(text) {
  try {
    return preprocessMath(text);
  } catch {
    return text;
  }
}

const math = { remarkPlugin: remarkMathPlugin, rehypePlugin: rehypeKatexPlugin };
// Same input object -> same output object, so Streamdown's memo checks
// (prev.plugins === next.plugins) keep working.
const withMath = new WeakMap();
function addMath(plugins) {
  try {
    if (!plugins || typeof plugins !== 'object') return { math };
    if (plugins.math) return plugins;
    let out = withMath.get(plugins);
    if (!out) withMath.set(plugins, (out = { ...plugins, math }));
    return out;
  } catch {
    return plugins;
  }
}

globalThis.__klpPlugins = addMath;
globalThis.__klpPre = safePreprocess;
