import DOMSafeTypes from './validators';
void DOMSafeTypes;

const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'h1',
  'h2',
  'h3',
  'h4',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'code',
  'hr',
  'a',
  'div',
  'span',
]);

const URL_ATTR_TAGS = new Set(['a']);

function isSafeHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#')) return true;
  try {
    const parsed = new URL(trimmed, 'https://mail.sunmedx.sbs');
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

export function sanitizeEmailHtml(rawHtml: string, maxLen = 100000): string {
  if (!rawHtml || typeof rawHtml !== 'string') return '';
  const bounded = rawHtml.slice(0, maxLen);

  if (typeof DOMParser === 'undefined') {
    return escapeHtml(htmlToPlainText(bounded));
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(bounded, 'text/html');

  const cleanNode = (node: Node): Node | null => {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent || '');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }

    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (tag === 'script' || tag === 'style' || tag === 'iframe' || tag === 'object' || tag === 'embed' || tag === 'svg' || tag === 'img' || tag === 'form') {
      return null;
    }

    const childrenFragment = document.createDocumentFragment();
    for (const child of Array.from(el.childNodes)) {
      const cleanedChild = cleanNode(child);
      if (cleanedChild) childrenFragment.appendChild(cleanedChild);
    }

    if (!ALLOWED_TAGS.has(tag)) {
      return childrenFragment;
    }

    const safeEl = document.createElement(tag);
    if (URL_ATTR_TAGS.has(tag)) {
      const href = el.getAttribute('href') || '';
      if (isSafeHref(href)) {
        safeEl.setAttribute('href', href.trim());
        safeEl.setAttribute('rel', 'noopener noreferrer nofollow');
        safeEl.setAttribute('target', '_blank');
      }
    }
    safeEl.appendChild(childrenFragment);
    return safeEl;
  };

  const container = document.createElement('div');
  for (const child of Array.from(doc.body.childNodes)) {
    const cleaned = cleanNode(child);
    if (cleaned) container.appendChild(cleaned);
  }
  return container.innerHTML.slice(0, maxLen);
}

export function htmlToPlainText(html: string): string {
  if (!html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\s*(br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function plainTextToSafeHtml(text: string): string {
  if (!text.trim()) return '';
  return text
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br />')}</p>`)
    .join('');
}
