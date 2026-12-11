export interface PageTextUnit {
  node: Text;
  original: string;
  core: string;
  leading: string;
  trailing: string;
}

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'VAR',
  'TEXTAREA',
  'INPUT',
  'SELECT',
  'OPTION',
  'SVG',
  'MATH',
  'CANVAS',
  'IFRAME',
  'OBJECT',
  'EMBED',
]);

const SKIP_SELECTOR = [
  '[data-ihou-tsukou]',
  '[data-ihou-ignore]',
  '[translate="no"]',
  '.notranslate',
  '.ihou-tsukou-ui',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[aria-hidden="true"]',
  '[hidden]',
  '.monaco-editor',
  '.CodeMirror',
  '.cm-editor',
  '.ace_editor',
].join(',');

const LETTER_PATTERN = /\p{L}/u;

export function isElementDirectlySkipped(element: Element): boolean {
  if (SKIP_TAGS.has(element.tagName.toUpperCase())) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  try {
    if (element.matches(SKIP_SELECTOR)) return true;
  } catch {
    return true;
  }
  return false;
}

export function isElementSkipped(element: Element): boolean {
  if (SKIP_TAGS.has(element.tagName.toUpperCase())) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  try {
    if (element.closest(SKIP_SELECTOR)) return true;
  } catch {
    return true;
  }
  return false;
}

function makeTextUnitUnchecked(node: Text): PageTextUnit | null {
  const original = node.nodeValue ?? '';
  const core = original.trim();
  if (!core || !LETTER_PATTERN.test(core)) return null;
  if (/^[\d\s.,:;!?%/\\|()[\]{}<>+=*&^$#@~`_-]+$/.test(core)) return null;
  const leading = original.match(/^\s*/)?.[0] ?? '';
  const trailing = original.match(/\s*$/)?.[0] ?? '';
  return { node, original, core, leading, trailing };
}

export function isTranslatableTextNode(node: Text): boolean {
  if (!node.isConnected) return false;
  const parent = node.parentElement;
  if (!parent) return false;
  if (isElementSkipped(parent)) return false;
  const original = node.nodeValue ?? '';
  const core = original.trim();
  if (!core || core.length < 1 || !LETTER_PATTERN.test(core)) return false;
  // Pure URL/email labels or fragments without a single letter are not useful.
  if (/^[\d\s.,:;!?%/\\|()[\]{}<>+=*&^$#@~`_-]+$/.test(core)) return false;
  return true;
}

export function makePageTextUnit(node: Text): PageTextUnit | null {
  if (!isTranslatableTextNode(node)) return null;
  return makeTextUnitUnchecked(node);
}

function walk(
  root: Node,
  units: PageTextUnit[],
  maxUnits: number,
  exclude?: Set<Text>,
): void {
  if (units.length >= maxUnits) return;
  if (root.nodeType === Node.TEXT_NODE) {
    const textNode = root as Text;
    if (exclude?.has(textNode)) return;
    const unit = makePageTextUnit(textNode);
    if (unit) units.push(unit);
    return;
  }
  const rootElement =
    root.nodeType === Node.ELEMENT_NODE ? (root as Element) : root.parentElement;
  if (rootElement && isElementSkipped(rootElement)) return;
  const doc = root.ownerDocument ?? document;
  const walker = doc.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          return isElementDirectlySkipped(node as Element)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP;
        }
        const textNode = node as Text;
        if (exclude?.has(textNode)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    },
  );
  let current = walker.nextNode();
  while (current && units.length < maxUnits) {
    const unit = makeTextUnitUnchecked(current as Text);
    if (unit) units.push(unit);
    current = walker.nextNode();
  }
}

/**
 * Extract eligible text nodes with a TreeWalker. No innerHTML is read/written
 * and no element is replaced, so links, event handlers and layout survive.
 */
export function collectTextUnits(
  root: Node = document.body,
  options: { maxUnits?: number; exclude?: Set<Text> } = {},
): PageTextUnit[] {
  if (!root || !root.isConnected) return [];
  const units: PageTextUnit[] = [];
  const maxUnits = options.maxUnits ?? 10_000;
  walk(root, units, maxUnits, options.exclude);
  return units;
}

export function removeTranslationSpans(root: ParentNode = document): number {
  const spans = Array.from(root.querySelectorAll('[data-ihou-tsukou="translation"]'));
  for (const span of spans) span.remove();
  return spans.length;
}

export function injectPageStyles(doc: Document = document): void {
  if (doc.getElementById('ihou-tsukou-page-styles')) return;
  const style = doc.createElement('style');
  style.id = 'ihou-tsukou-page-styles';
  style.textContent = `
    span[data-ihou-tsukou="translation"] {
      display: inline !important;
      box-decoration-break: clone;
      -webkit-box-decoration-break: clone;
      color: inherit !important;
      background: rgba(16, 185, 129, 0.15) !important;
      border-bottom: 1px dotted rgba(13, 148, 136, 0.75) !important;
      border-radius: 2px !important;
      padding: 0 2px !important;
      margin-inline-start: 0.25em !important;
      font: inherit !important;
      line-height: inherit !important;
      text-align: inherit !important;
      white-space: pre-wrap !important;
    }
  `;
  (doc.head ?? doc.documentElement).appendChild(style);
}

export function removePageStyles(doc: Document = document): void {
  doc.getElementById('ihou-tsukou-page-styles')?.remove();
}