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
const ALL_LETTERS_PATTERN = /\p{L}/gu;
const HAN_PATTERN = /\p{Script=Han}/gu;
const KANA_PATTERN = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HANGUL_PATTERN = /\p{Script=Hangul}/gu;
const CYRILLIC_PATTERN = /\p{Script=Cyrillic}/gu;
const ARABIC_PATTERN = /\p{Script=Arabic}/gu;
const THAI_PATTERN = /\p{Script=Thai}/gu;
const DEVANAGARI_PATTERN = /\p{Script=Devanagari}/gu;

/**
 * Conservative check for script-distinct target languages so text that is
 * already in the target language is not sent to the model unnecessarily.
 * Latin-script targets (en/fr/de/...) are intentionally excluded to avoid
 * false positives across European languages.
 */
export function isLikelyTargetLanguage(text: string, targetLanguage?: string): boolean {
  if (!targetLanguage) return false;
  const letters = text.match(ALL_LETTERS_PATTERN);
  if (!letters || letters.length === 0) return false;
  const total = letters.length;

  if (targetLanguage === 'zh-CN' || targetLanguage === 'zh-TW') {
    const han = text.match(HAN_PATTERN)?.length ?? 0;
    if (han === 0) return false;
    const kana = text.match(KANA_PATTERN)?.length ?? 0;
    if (kana > 0) return false; // Japanese text with Kanji + Kana still needs translation.
    const nonHan = total - han;
    return nonHan === 0 || (han / total >= 0.85 && nonHan < 4);
  }
  if (targetLanguage === 'ja') {
    const kana = text.match(KANA_PATTERN)?.length ?? 0;
    if (kana === 0) return false;
    const han = text.match(HAN_PATTERN)?.length ?? 0;
    return (kana + han) / total >= 0.85;
  }
  if (targetLanguage === 'ko') {
    const hangul = text.match(HANGUL_PATTERN)?.length ?? 0;
    return hangul > 0 && hangul / total >= 0.85;
  }
  if (targetLanguage === 'ru') {
    const cyr = text.match(CYRILLIC_PATTERN)?.length ?? 0;
    return cyr > 0 && cyr / total >= 0.85;
  }
  if (targetLanguage === 'ar') {
    const ar = text.match(ARABIC_PATTERN)?.length ?? 0;
    return ar > 0 && ar / total >= 0.85;
  }
  if (targetLanguage === 'th') {
    const th = text.match(THAI_PATTERN)?.length ?? 0;
    return th > 0 && th / total >= 0.85;
  }
  if (targetLanguage === 'hi') {
    const dev = text.match(DEVANAGARI_PATTERN)?.length ?? 0;
    return dev > 0 && dev / total >= 0.85;
  }
  return false;
}

function isHiddenElement(element: Element): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.style.display === 'none' || element.style.visibility === 'hidden') return true;
  if (typeof element.checkVisibility === 'function') {
    try {
      if (!element.checkVisibility({ checkVisibilityCSS: true })) return true;
    } catch {
      // Fall back safely if checkVisibility is unavailable or throws.
    }
  }
  return false;
}

export function isElementDirectlySkipped(element: Element): boolean {
  if (SKIP_TAGS.has(element.tagName.toUpperCase())) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  if (isHiddenElement(element)) return true;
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
  if (isHiddenElement(element)) return true;
  try {
    if (element.closest(SKIP_SELECTOR)) return true;
  } catch {
    return true;
  }
  return false;
}

function makeTextUnitUnchecked(node: Text, targetLanguage?: string): PageTextUnit | null {
  const original = node.nodeValue ?? '';
  const core = original.trim();
  if (!core || !LETTER_PATTERN.test(core)) return null;
  if (/^[\d\s.,:;!?%/\\|()[\]{}<>+=*&^$#@~`_-]+$/.test(core)) return null;
  if (targetLanguage && isLikelyTargetLanguage(core, targetLanguage)) return null;
  const leading = original.match(/^\s*/)?.[0] ?? '';
  const trailing = original.match(/\s*$/)?.[0] ?? '';
  return { node, original, core, leading, trailing };
}

export function isTranslatableTextNode(node: Text, targetLanguage?: string): boolean {
  if (!node.isConnected) return false;
  const parent = node.parentElement;
  if (!parent) return false;
  if (isElementSkipped(parent)) return false;
  const original = node.nodeValue ?? '';
  const core = original.trim();
  if (!core || core.length < 1 || !LETTER_PATTERN.test(core)) return false;
  // Pure URL/email labels or fragments without a single letter are not useful.
  if (/^[\d\s.,:;!?%/\\|()[\]{}<>+=*&^$#@~`_-]+$/.test(core)) return false;
  if (targetLanguage && isLikelyTargetLanguage(core, targetLanguage)) return false;
  return true;
}

export function makePageTextUnit(node: Text, targetLanguage?: string): PageTextUnit | null {
  if (!isTranslatableTextNode(node, targetLanguage)) return null;
  return makeTextUnitUnchecked(node, targetLanguage);
}

function walk(
  root: Node,
  units: PageTextUnit[],
  maxUnits: number,
  exclude?: Set<Text>,
  targetLanguage?: string,
): void {
  if (units.length >= maxUnits) return;
  if (root.nodeType === Node.TEXT_NODE) {
    const textNode = root as Text;
    if (exclude?.has(textNode)) return;
    const unit = makePageTextUnit(textNode, targetLanguage);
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
    const unit = makeTextUnitUnchecked(current as Text, targetLanguage);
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
  options: { maxUnits?: number; exclude?: Set<Text>; targetLanguage?: string } = {},
): PageTextUnit[] {
  if (!root || !root.isConnected) return [];
  const units: PageTextUnit[] = [];
  const maxUnits = options.maxUnits ?? 10_000;
  walk(root, units, maxUnits, options.exclude, options.targetLanguage);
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