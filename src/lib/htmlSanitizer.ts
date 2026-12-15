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
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'dl',
  'dt',
  'dd',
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
    if (tag === 'td' || tag === 'th') {
      const colspan = el.getAttribute('colspan');
      const rowspan = el.getAttribute('rowspan');
      if (colspan && /^\d{1,2}$/.test(colspan.trim())) safeEl.setAttribute('colspan', colspan.trim());
      if (rowspan && /^\d{1,2}$/.test(rowspan.trim())) safeEl.setAttribute('rowspan', rowspan.trim());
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
    .replace(/<\s*\/(td|th)\b[^>]*>/gi, '  ')
    .replace(/<\s*(br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/dd|\/dt)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{3,}/g, '  ')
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

export interface TextLinkSegment {
  type: 'text' | 'url' | 'email';
  value: string;
  href?: string;
}

const TOKEN_LINK_RE = /(https?:\/\/[^\s<>"'`]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi;

function trimTrailingPunctuation(raw: string): { clean: string; trailing: string } {
  let clean = raw;
  let trailing = '';
  while (clean.length > 0 && /[.,;:!?'"\])]/.test(clean[clean.length - 1])) {
    const last = clean[clean.length - 1];
    if (last === ')' && (clean.match(/\(/g)?.length || 0) >= (clean.match(/\)/g)?.length || 0)) {
      break;
    }
    trailing = last + trailing;
    clean = clean.slice(0, -1);
  }
  return { clean, trailing };
}

export function parseTextWithLinks(text: string): TextLinkSegment[] {
  if (!text) return [];
  const segments: TextLinkSegment[] = [];
  let lastIndex = 0;
  TOKEN_LINK_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = TOKEN_LINK_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    const rawToken = match[0];
    const { clean, trailing } = trimTrailingPunctuation(rawToken);
    if (/^https?:\/\//i.test(clean) && isSafeHref(clean)) {
      segments.push({ type: 'url', value: clean, href: clean });
    } else if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(clean)) {
      segments.push({ type: 'email', value: clean, href: `mailto:${clean}` });
    } else {
      segments.push({ type: 'text', value: clean });
    }
    if (trailing) {
      segments.push({ type: 'text', value: trailing });
    }
    lastIndex = match.index + rawToken.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

export function extractSafeActionLinks(
  bodyText: string,
  bodyHtml?: string
): Array<{ label: string; url: string }> {
  const seen = new Set<string>();
  const results: Array<{ label: string; url: string }> = [];

  const pushUrl = (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!/^https?:\/\//i.test(trimmed) || !isSafeHref(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    try {
      const parsed = new URL(trimmed);
      const pathPreview =
        parsed.pathname && parsed.pathname !== '/'
          ? `${parsed.pathname.slice(0, 28)}${parsed.pathname.length > 28 ? '...' : ''}`
          : '';
      results.push({
        label: `${parsed.hostname}${pathPreview}`,
        url: trimmed,
      });
    } catch {
      // Ignore malformed URL
    }
  };

  if (bodyHtml && typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(bodyHtml, 'text/html');
      for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
        pushUrl(anchor.getAttribute('href') || '');
        if (results.length >= 4) return results;
      }
    } catch {
      // Ignore HTML parse errors
    }
  }

  for (const seg of parseTextWithLinks(bodyText || '')) {
    if (seg.type === 'url' && seg.href) {
      pushUrl(seg.href);
      if (results.length >= 4) break;
    }
  }

  return results;
}

export function plainTextToSafeHtml(
  text: string,
  options: { linkifyUrls?: boolean; linkifyEmails?: boolean } = {}
): string {
  const { linkifyUrls = false, linkifyEmails = false } = options;
  if (!text.trim()) return '';
  return text
    .split(/\n{2,}/)
    .filter((para) => para.trim().length > 0)
    .map((para) => {
      if (!linkifyUrls && !linkifyEmails) {
        return `<p>${escapeHtml(para).replace(/\n/g, '<br />')}</p>`;
      }
      const htmlPara = parseTextWithLinks(para)
        .map((seg) => {
          if (linkifyUrls && seg.type === 'url' && seg.href) {
            return `<a href="${escapeHtml(seg.href)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(seg.value)}</a>`;
          }
          if (linkifyEmails && seg.type === 'email' && seg.href) {
            return `<a href="${escapeHtml(seg.href)}">${escapeHtml(seg.value)}</a>`;
          }
          return escapeHtml(seg.value);
        })
        .join('')
        .replace(/\n/g, '<br />');
      return `<p>${htmlPara}</p>`;
    })
    .join('');
}
