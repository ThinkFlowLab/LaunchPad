// HTML attachments of the management assistant (#56, section 3.4). A document a person or a model wrote is never
// trusted to be a page: the preview is a derived document this module rebuilds from the source's own bytes — only
// the elements and attributes an allowlist names, serialized from the values it parsed and never from the source's
// own text — while the original stays sealed for download alone. The endpoint's Content-Security-Policy and the
// browser's iframe sandbox are the second and third layers; this parser is the first, and it fails closed: a
// document whose shape it cannot keep is one the preview refuses, leaving the download.

import { detectedImageMime, imageDimensions, imagePixelLimit, imageSideLimit } from './image.js';
import { modelResponseLimit } from '../agent/model-stream.js';

/** One HTML document, whatever the request says it is: 5 MiB of bytes. */
export const htmlResourceBytes = 5 * 1024 * 1024;
/** What the assistant may write as one artifact. Bounded by the model response limit, because the document travels
 * as a single tool-call argument inside a response the gateway caps — but not equal to it: the argument is a JSON
 * string (escaping expands it) wrapped in the tool-call envelope, so a document exactly at the response limit would
 * break the stream before the tool ever ran. This raw-byte cap advertises one number; the binding check is the
 * serialized-argument check in `createHtmlArtifact`, which also refuses documents whose escaping would push the
 * argument past the response limit (#56). */
export const htmlArtifactBytes = modelResponseLimit - 64 * 1024;
/** Framing around the JSON-escaped argument — the tool-call envelope and response framing — the cap keeps free. */
export const htmlArtifactEnvelopeBytes = 4 * 1024;
/** One message: at most two HTML documents, within the eight attachments and 30 MiB a message may carry. */
export const messageHtmlLimit = 2;
/** What the model may read of a document's original text in one call: one page, sixteen kilobytes. */
export const htmlReadLimit = 16 * 1024;

// The sanitizer's own limits. The source is capped at upload, but a pathological shape inside that cap still gets its
// answer bounded: so deep, so many nodes, so much text, so much style, so much image data.
const depthLimit = 64;
const nodeLimit = 20_000;
const outputLimit = 6 * 1024 * 1024;
const styleDeclarationsLimit = 32;
const styleValueLimit = 300;
const styleLengthLimit = 2_000;
const altLengthLimit = 1_000;
const dataImageBytesLimit = 2 * 1024 * 1024;
const dataImageTotalLimit = 8 * 1024 * 1024;

/** The extra attributes a few elements carry, validated each by its own rule; `style` is every kept element's one
 * shared attribute, sanitized itself. Everything not named here — and every other attribute, on* before all — is
 * dropped before anything is written. */
const keptAttributes: Readonly<Record<string, ReadonlySet<string>>> = {
  img: new Set(['src', 'alt', 'width', 'height']),
  td: new Set(['colspan', 'rowspan']),
  th: new Set(['colspan', 'rowspan']),
  col: new Set(['span']),
  ol: new Set(['start']),
};
/** The elements of structure, tables, headings and text the preview keeps. */
const structuralElements = new Set(['a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote',
  'br', 'caption', 'cite', 'code', 'colgroup', 'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption',
  'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'ins', 'kbd', 'li', 'main', 'mark',
  'nav', 'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'section', 'small', 'span', 'strong', 'sub', 'sup',
  'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr']);
/** Elements the serializer never closes, because they hold no children at all. */
const voidElements = new Set(['br', 'hr', 'img', 'col', 'wbr']);
const keptElements = new Set([...structuralElements, ...Object.keys(keptAttributes)]);
/** Elements whose content is raw text to their own close tag — the way a real tokenizer reads script, style, title,
 * textarea, iframe and their kin — so nothing inside them can become markup in the preview, and none of it is kept. */
const rawTextElements = new Set(['script', 'style', 'template', 'title', 'textarea', 'iframe', 'noembed',
  'noframes', 'noscript', 'xmp']);
/** Elements dropped with everything inside them: SVG and MathML are parsing worlds of their own with active content
 * of their own, an object's fallback is a page inside a page, and a frameset is nothing but pages inside a page. */
const subtreeElements = new Set(['svg', 'math', 'object', 'frameset']);

/** Strict UTF-8, as the design demands: a document that is not UTF-8, or that carries a NUL byte where text must be,
 * is not accepted at all. A UTF-8 BOM is the encoding's own mark and not part of the document; a UTF-16 BOM is a
 * different encoding announcing itself, and a NUL is either that or something nobody wrote by hand. */
export function decodeHtmlSource(data: Buffer): string | null {
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) return null;
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return null;
  const body = data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? data.subarray(3) : data;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    return text.includes('\0') ? null : text;
  } catch { return null; }
}

/** The bytes of the one image address the preview keeps — a data: URL of PNG, JPEG or WebP — checked as a picture
 * of its own: the magic must name one of the three formats, the header must say dimensions within the limits a
 * picture of its own is bound by, and the URL may not carry more bytes than the design lets a preview hold. */
function decodeDataImage(url: string): Buffer | null {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]*)$/.exec(url);
  if (!match) return null;
  const data = Buffer.from(match[2]!, 'base64');
  const mime = detectedImageMime(data);
  if (!mime || data.length > dataImageBytesLimit) return null;
  const size = imageDimensions(data, mime);
  if (!size || size.width > imageSideLimit || size.height > imageSideLimit || size.width * size.height > imagePixelLimit) return null;
  return data;
}

/** One declaration of an inline style, kept only when it cannot carry anything active. The value's own characters
 * decide: no backslash (a CSS escape can spell `url` as anything), no `@` (an import or a font face), none of the
 * function names that fetch, and no character outside the plain ones a static style is written with. A property name
 * is letters and hyphens alone — every property that matters to a static document is spelled that way. */
function sanitizeStyleDeclaration(declaration: string): string | null {
  const colon = declaration.indexOf(':');
  if (colon <= 0) return null;
  const property = declaration.slice(0, colon).trim();
  const value = declaration.slice(colon + 1).trim();
  if (!/^[a-zA-Z-]{1,40}$/.test(property) || !value || value.length > styleValueLimit) return null;
  if (!/^[a-zA-Z0-9 #%.,()'"!+-]*$/.test(value)) return null;
  const lower = value.toLowerCase();
  if (lower.includes('url(') || lower.includes('expression(') || lower.includes('javascript:') || lower.includes('@')
    || lower.includes('\\') || lower.includes('<') || lower.includes('>')) return null;
  return property + ':' + value;
}

/** An inline style attribute: its declarations one by one, or nothing when none of it may be kept. */
function sanitizeStyleAttribute(value: string): string | null {
  const kept: string[] = [];
  for (const declaration of value.split(';')) {
    if (kept.length >= styleDeclarationsLimit) break;
    const clean = sanitizeStyleDeclaration(declaration);
    if (clean) kept.push(clean);
  }
  const joined = kept.join(';');
  return joined && joined.length <= styleLengthLimit ? joined : null;
}

/** Text as the preview writes it: the three characters that open markup become the references that print them. */
function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
/** What a text node costs the output once escaped: `&`, `<` and `>` each print as five or four characters. The
 * output limit counts what the preview really serves, not the raw text behind it. */
function escapedLength(text: string): number {
  let total = 0;
  for (const character of text) total += character === '&' || character === '<' ? 5 : character === '>' ? 4 : 1;
  return total;
}
/** An attribute's value as the preview writes it: text's three, plus the one that would close the quotes. */
function escapeAttribute(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;');
}

/** The named references a document may write for a single character; anything else names nothing and stays as text. */
const namedReferences = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', '\''], ['nbsp', '\u00a0']]);
/**
 * The character references the parser reads: the names above and numeric forms, decoded once so the serializer's own
 * escaping is the only one. A reference that names nothing, a bare `&`, or a malformed number stays the text it was —
 * the serializer escapes it, and it prints as it was written.
 */
function decodeCharacterReferences(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&([a-zA-Z][a-zA-Z0-9]{0,30});?|&#([0-9]{1,7});?|&#x([0-9a-fA-F]{1,6});?/g, (whole, name: string, decimal: string, hex: string) => {
    if (name) return namedReferences.get(name) ?? whole;
    const code = Number(decimal ?? (hex !== undefined ? '0x' + hex : NaN));
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
    try { return String.fromCodePoint(code); } catch { return whole; }
  });
}

function isLetter(code: number): boolean { return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a); }
function isTagChar(code: number): boolean { return code > 0x20 && code !== 0x2f && code !== 0x3e; }
function isWhitespace(code: number): boolean { return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d; }
/** A tag's name ends here: whitespace, `>` or `/`, the three that follow a name in real markup. */
function endsName(code: number): boolean { return isWhitespace(code) || code === 0x3e || code === 0x2f; }

/**
 * The document a preview may show, rebuilt from the source: only allowlisted elements and attributes, serialized
 * from parsed values alone, balanced whatever the source's own nesting was, and bounded by every limit above. The
 * answer is the whole document — doctype, head, charset and body included — or a reason the preview refuses; the
 * original is what a refusal leaves for download.
 */
export function sanitizeManagementHtml(source: string): { html: string } | { reason: string } {
  // One lowered copy for every case-insensitive search below: the source is capped, and searching it must not copy
  // it again for each element that names itself.
  const lowered = source.toLowerCase();
  const out: string[] = [];
  // The elements the serializer has opened and not closed: each remembers whether its tag was written, so an open
  // the depth limit refused is closed by nothing when its own end tag comes.
  const open: { name: string; emitted: boolean }[] = [];
  let output = 0, nodes = 0, dataImageTotal = 0;
  let title: string | null = null;
  let at = 0;
  const length = source.length;

  // Where the source's next close tag of `name` is, or -1: only one spelled exactly as a tag ends — followed by the
  // whitespace, `>` or `/` a real close tag has — counts, so `</scriptx>` is not `</script>`.
  const closeTagAt = (name: string, from: number): number => {
    for (let scan = from; ;) {
      const close = lowered.indexOf('</' + name, scan);
      if (close < 0) return -1;
      if (endsName(lowered.charCodeAt(close + 2 + name.length))) return close;
      scan = close + 2 + name.length;
    }
  };

  while (at < length) {
    if (nodes > nodeLimit || output > outputLimit) return { reason: 'too_large' };
    const openMark = source.indexOf('<', at);
    if (openMark < 0) {
      const text = decodeCharacterReferences(source.slice(at));
      if (++nodes > nodeLimit || (output += escapedLength(text)) > outputLimit) return { reason: 'too_large' };
      out.push(escapeText(text));
      break;
    }
    if (openMark > at) {
      const text = decodeCharacterReferences(source.slice(at, openMark));
      nodes++; output += escapedLength(text);
      out.push(escapeText(text));
    }
    at = openMark;
    // Comments, doctypes and bogus declarations are not content: dropped whole, to whatever ends them.
    if (source.startsWith('<!--', at)) {
      const end = source.indexOf('-->', at + 4);
      at = end < 0 ? length : end + 3;
      continue;
    }
    if (source.startsWith('<!', at) || source.startsWith('<?', at)) {
      const end = source.indexOf('>', at);
      at = end < 0 ? length : end + 1;
      continue;
    }
    // A close tag: its name, then whatever its own `>` ends. An end tag closes the element it names and everything
    // opened after it, so what the preview writes is balanced whatever the source's nesting was; an end tag for
    // nothing open is nothing at all.
    if (source.startsWith('</', at)) {
      let cursor = at + 2;
      if (!isLetter(source.charCodeAt(cursor))) {
        const end = source.indexOf('>', at);
        at = end < 0 ? length : end + 1;
        continue;
      }
      while (cursor < length && isTagChar(source.charCodeAt(cursor))) cursor++;
      const name = source.slice(at + 2, cursor).toLowerCase();
      const end = source.indexOf('>', cursor);
      at = end < 0 ? length : end + 1;
      for (let position = open.length - 1; position >= 0; position--) {
        if (open[position]!.name !== name) continue;
        for (let close = open.length - 1; close >= position; close--) {
          if (open[close]!.emitted) { out.push('</' + open[close]!.name + '>'); output += open[close]!.name.length + 3; }
        }
        open.length = position;
        break;
      }
      continue;
    }
    if (!isLetter(source.charCodeAt(at + 1))) { out.push('&lt;'); output += 4; at++; continue; }
    // A start tag: its name, then its attributes — each a name and a value, quoted or not — until the tag's own `>`.
    let cursor = at + 1;
    while (cursor < length && isTagChar(source.charCodeAt(cursor))) cursor++;
    const name = source.slice(at + 1, cursor).toLowerCase();
    const attributes: Record<string, string> = {};
    let selfClosed = false;
    for (;;) {
      while (cursor < length && isWhitespace(source.charCodeAt(cursor))) cursor++;
      if (cursor >= length) break;
      if (source[cursor] === '>') { cursor++; break; }
      if (source[cursor] === '/') {
        cursor++;
        // `<svg/>` opens and closes in one tag: the source's own shorthand for an element with nothing inside.
        if (source[cursor] === '>') selfClosed = true;
        continue;
      }
      const nameStart = cursor;
      while (cursor < length && !isWhitespace(source.charCodeAt(cursor)) && source[cursor] !== '='
        && source[cursor] !== '>' && source[cursor] !== '/') cursor++;
      if (cursor === nameStart) { cursor++; continue; }
      const attributeName = source.slice(nameStart, cursor).toLowerCase();
      let value = '';
      while (cursor < length && isWhitespace(source.charCodeAt(cursor))) cursor++;
      if (source[cursor] === '=') {
        cursor++;
        while (cursor < length && isWhitespace(source.charCodeAt(cursor))) cursor++;
        const quote = source[cursor];
        if (quote === '"' || quote === '\'') {
          cursor++;
          const close = source.indexOf(quote, cursor);
          if (close < 0) cursor = length;
          else { value = source.slice(cursor, close); cursor = close + 1; }
        } else {
          const valueStart = cursor;
          while (cursor < length && !isWhitespace(source.charCodeAt(cursor)) && source[cursor] !== '>') cursor++;
          value = source.slice(valueStart, cursor);
        }
      }
      if (!(attributeName in attributes)) attributes[attributeName] = decodeCharacterReferences(value);
    }
    at = cursor;

    // Raw text to the element's own close tag: nothing inside can become markup, and none of it is kept. The
    // document's title is the one thing read out of its own element — a name the preview may carry for the document.
    if (rawTextElements.has(name)) {
      const close = closeTagAt(name, at);
      const end = close < 0 ? length : close;
      if (name === 'title' && title === null) title = decodeCharacterReferences(source.slice(at, end)).slice(0, 200);
      at = end;
      continue;
    }
    // The document's own structure is built by the preview: the html, head and body tags go and their children read
    // on. A head's children are dropped one by one below — a meta refresh and a base target are elements the
    // allowlist does not name — and its title is read where it lives, by the raw-text rule above.
    if (name === 'html' || name === 'head' || name === 'body') continue;
    // A dropped subtree: the element and everything the source placed inside it, counted by the nesting of its own
    // name, so an `<svg>` inside a dropped `<svg>` does not close the outer one. Unclosed, it takes the rest — a
    // real parser would read everything after as content of that world, and the preview keeps none of it either.
    // A self-closing `<svg/>` or `<math/>` is empty by its own syntax: the rest of the document is not its content.
    if (subtreeElements.has(name)) {
      if (selfClosed) continue;
      let depth = 1, scan = at;
      for (;;) {
        const close = closeTagAt(name, scan);
        const reopen = lowered.indexOf('<' + name, scan);
        let reopenAt = -1;
        if (reopen >= 0) {
          // Only a name that really ends there reopens — `<svg ` or `<svg>`, never `<svgfoo`.
          for (let probe = reopen; probe >= 0;) {
            if (endsName(lowered.charCodeAt(probe + 1 + name.length))) { reopenAt = probe; break; }
            probe = lowered.indexOf('<' + name, probe + 1);
            if (probe < 0 || close >= 0 && probe >= close) break;
          }
        }
        if (reopenAt >= 0 && (close < 0 || reopenAt < close)) {
          // A nested `<svg/>` is an empty element, not a level the close tag has to climb back through.
          const reopenEnd = lowered.indexOf('>', reopenAt);
          if (reopenEnd < 0) { at = length; break; }
          if (lowered[reopenEnd - 1] !== '/') depth++;
          scan = reopenEnd + 1;
          continue;
        }
        if (close < 0) { at = length; break; }
        depth--;
        const after = source.indexOf('>', close);
        at = after < 0 ? length : after + 1;
        scan = at;
        if (depth <= 0) break;
      }
      continue;
    }
    // Structure the preview builds itself, and a frame a page made of other pages: the tag goes, the children stay.
    if (name === 'frame' || name === 'embed') continue;
    // A name the allowlist does not use: the element alone is dropped, its children read on.
    if (!keptElements.has(name) && !keptAttributes[name]) continue;

    // The attributes this element may carry, each validated by its own rule and written by the serializer alone.
    const allowed = keptAttributes[name];
    const written: Record<string, string> = {};
    if (allowed) for (const attributeName of allowed) {
      const value = attributes[attributeName];
      if (value === undefined) continue;
      if (attributeName === 'src') {
        const data = decodeDataImage(value);
        if (!data || dataImageTotal + data.length > dataImageTotalLimit) continue;
        dataImageTotal += data.length;
        written.src = value;
      } else if (attributeName === 'alt') {
        written.alt = value.slice(0, altLengthLimit);
      } else if (/^\d{1,7}$/.test(value)) {
        written[attributeName] = value;
      }
    }
    const style = sanitizeStyleAttribute(attributes.style ?? '');
    if (style) written.style = style;
    if (++nodes > nodeLimit) return { reason: 'too_many_nodes' };

    let tag = '<' + name;
    for (const [attributeName, value] of Object.entries(written)) tag += ' ' + attributeName + '="' + escapeAttribute(value) + '"';
    tag += '>';
    // A void element holds no children at all: its tag is written and never closed, and no end tag may close it.
    if (voidElements.has(name)) {
      out.push(tag);
      if ((output += tag.length) > outputLimit) return { reason: 'too_large' };
      continue;
    }
    // Past the depth limit the element's own content is kept, but its nesting is not: the tag is not written, and
    // the end tag of an element never written is nothing either.
    const emit = open.length < depthLimit;
    open.push({ name, emitted: emit });
    if (emit) {
      out.push(tag);
      if ((output += tag.length) > outputLimit) return { reason: 'too_large' };
    }
  }
  for (let position = open.length - 1; position >= 0; position--) if (open[position]!.emitted) {
    out.push('</' + open[position]!.name + '>');
    output += open[position]!.name.length + 3;
  }
  const titleTag = title === null ? '' : '<title>' + escapeText(title) + '</title>';
  if (output + titleTag.length + 96 > outputLimit) return { reason: 'too_large' };
  out.unshift('<!DOCTYPE html>\n<html><head><meta charset="utf-8">' + titleTag + '</head><body>');
  out.push('</body></html>');
  return { html: out.join('') };
}
