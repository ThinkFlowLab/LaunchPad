// Only these self-identifying formats are recognized without a registered value.
// An installation token can wrap a JWT. gh auth status replaces its final component with stars.
// Consume the wrapper and the components together, leaving adjacent punctuation in the comment.
const installationToken = String.raw`(?:gh[pousr]_|github_pat_)\d+_(?=[\w.*-]{20})[\w-]+(?:\.[\w-]+\.[\w-]+|(?:\.[\w-]+)?(?=\*))`;
const githubBoundary = String.raw`(?:\b|(?<=\\[nrt]|\x1b\[[0-9;]{0,32}m))`;
export const githubTokenSource = githubBoundary + '(?:' + installationToken + String.raw`|gh[pousr]_(?=[\w*]{30})\w+|github_pat_(?=[\w*]{22})\w+)\**`;
const providerTokenSource = String.raw`\b(?:sk-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,}|rrt_(?:[\w-]{12}\.[\w-]{43}|[\w-]{16,})|rsg_[\w-]{16,}|rsec_[\w-]{16,}|bsync_(?:[a-f0-9]{12}\.[a-f0-9]{48}|[\w-]{16,})|bnode_(?:[a-f0-9]{12}\.[a-f0-9]{48}|[\w-]{16,})|bnsess_(?:[a-f0-9]{12}\.[a-f0-9]{48}|[\w-]{16,})|bpat_(?:[a-f0-9]{12}\.[a-f0-9]{48}|[\w-]{16,}))`;
const tokens = new RegExp(githubTokenSource + '|' + providerTokenSource, 'g');
const pemDelimiter = /-----(BEGIN|END) ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/g;
const marker = '[REDACTED]';

function mapStrings(value, clean, keys = false) {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) {
    let next;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const mapped = mapStrings(item, clean, keys);
      if (mapped !== item) {
        if (!next) next = value.slice();
        next[i] = mapped;
      }
    }
    return next ?? value;
  }
  if (value && typeof value === 'object') {
    const objKeys = Object.keys(value);
    let next;
    for (let i = 0; i < objKeys.length; i++) {
      const key = objKeys[i];
      const nextKey = keys ? clean(key) : key;
      const item = value[key];
      const mapped = mapStrings(item, clean, keys);
      if (nextKey !== key || mapped !== item) {
        if (!next) {
          next = {};
          for (let j = 0; j < i; j++) {
            const prevKey = objKeys[j];
            next[prevKey] = value[prevKey];
          }
        }
        next[nextKey] = mapped;
      } else if (next) {
        next[nextKey] = mapped;
      }
    }
    return next ?? value;
  }
  return value;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function percentCaseInsensitivePattern(encoded) {
  return escapeRegex(encoded).replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => {
    const ci = ch => (/[A-Fa-f]/.test(ch) ? `[${ch.toUpperCase()}${ch.toLowerCase()}]` : ch);
    return `%${ci(hex[0])}${ci(hex[1])}`;
  });
}

const MAX_REGEX_BRANCH_CHARS = 256;
const MAX_REGEX_BRANCH_SRC = 512;
const MAX_REGEX_SOURCE_LEN = 16384;
const upperPercentHexRe = /%(?:[A-F][0-9A-Fa-f]|[0-9a-f][A-F])/g;

function normalizePercentHexLower(value) {
  upperPercentHexRe.lastIndex = 0;
  const hasUpper = upperPercentHexRe.test(value);
  upperPercentHexRe.lastIndex = 0;
  if (!hasUpper) return value;
  return value.replace(upperPercentHexRe, match => match.toLowerCase());
}

function compileChunkedRegexes(sortedBranches) {
  const regexes = [];
  let batch = [];
  let batchLen = 0;
  for (const [src] of sortedBranches) {
    const addLen = batch.length ? src.length + 1 : src.length;
    if (batch.length && batchLen + addLen > MAX_REGEX_SOURCE_LEN) {
      regexes.push(new RegExp(batch.join('|'), 'g'));
      batch = [src];
      batchLen = src.length;
    } else {
      batch.push(src);
      batchLen += addLen;
    }
  }
  if (batch.length) regexes.push(new RegExp(batch.join('|'), 'g'));
  return regexes;
}

function collectIndexOfSpans(haystack, needle, mapSpan, spans) {
  const len = needle.length;
  if (!len || haystack.length < len) return;
  let idx = haystack.indexOf(needle, 0);
  while (idx !== -1) {
    spans.push(mapSpan(idx, idx + len));
    idx = haystack.indexOf(needle, idx + len);
  }
}

function replaceSpans(value, spans) {
  if (!spans.length) return value;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let result = '', end = 0;
  for (const [from, to] of spans) {
    if (from >= end) { result += value.slice(end, from) + marker; end = to; }
    else if (to > end) { end = to; }
  }
  return result + value.slice(end);
}

const percentEscapeRe = /%[0-9A-Fa-f]{2}/;
const percentRunRe = /(?:%[0-9A-Fa-f]{2})+/g;
const hexNib = c => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

function fastDecodePercentRun(run) {
  if (run.length === 3) {
    const b = (hexNib(run.charCodeAt(1)) << 4) | hexNib(run.charCodeAt(2));
    return b < 0x80 ? String.fromCharCode(b) : run;
  }
  const count = run.length / 3;
  const bytes = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    bytes[i] = (hexNib(run.charCodeAt(i * 3 + 1)) << 4) | hexNib(run.charCodeAt(i * 3 + 2));
  }
  let out = '';
  let bi = 0;
  while (bi < count) {
    const first = bytes[bi];
    if (first < 0x80) {
      out += String.fromCharCode(first);
      bi++;
      continue;
    }
    let seqLen = 0;
    if ((first & 0xe0) === 0xc0 && bi + 1 < count && (bytes[bi + 1] & 0xc0) === 0x80) seqLen = 2;
    else if ((first & 0xf0) === 0xe0 && bi + 2 < count && (bytes[bi + 1] & 0xc0) === 0x80 && (bytes[bi + 2] & 0xc0) === 0x80) seqLen = 3;
    else if ((first & 0xf8) === 0xf0 && bi + 3 < count && (bytes[bi + 1] & 0xc0) === 0x80 && (bytes[bi + 2] & 0xc0) === 0x80 && (bytes[bi + 3] & 0xc0) === 0x80) seqLen = 4;
    if (seqLen > 0) {
      const ch = Buffer.from(bytes.subarray(bi, bi + seqLen)).toString('utf8');
      const isReplacement = ch === '\ufffd' && !(seqLen === 3 && bytes[bi] === 0xef && bytes[bi + 1] === 0xbf && bytes[bi + 2] === 0xbd);
      if (!isReplacement) {
        out += ch;
        bi += seqLen;
        continue;
      }
    }
    out += run.slice(bi * 3, bi * 3 + 3);
    bi++;
  }
  return out;
}

/** Fast percent-UTF-8 decode without per-code-unit offset arrays; returns `value` unchanged when no valid escape is decoded. */
export function fastDecodePercent(value) {
  if (!percentEscapeRe.test(value)) return value;
  return value.replace(percentRunRe, fastDecodePercentRun);
}

/**
 * Computes the worst-case percent-encoded character length across all registered credential values:
 * `encodeURIComponent(value)` expands up to 3x UTF-8 byte length (raw or base64 <= 4/3x), and one layer
 * of percent-encoding over that variant expands up to 3x again (9x UTF-8 bytes total). Sizing chunk
 * overlap to `utf8Bytes * 9 + 256` guarantees no match of `publicationPattern` over percent-decoded text
 * can ever be split across chunk boundaries.
 */
export function percentChunkOverlap(values) {
  let maxEncoded = 0;
  if (values) {
    for (const v of values) {
      if (typeof v !== 'string' || !v.length) continue;
      const utf8Bytes = Buffer.byteLength(v.toWellFormed(), 'utf8');
      const worstCase = utf8Bytes * 9 + 256;
      if (worstCase > maxEncoded) maxEncoded = worstCase;
    }
  }
  return Math.max(4096, maxEncoded);
}

/**
 * Iterates percent-decoded fixed-size chunks with overlap so scanning multi-megabyte text containing `%XX`
 * never allocates whole-file index maps or multi-hundred-MB transient buffers. Stops early if `visitor` returns true.
 */
export function forEachPercentDecodedChunk(value, overlap, visitor) {
  if (!percentEscapeRe.test(value)) return;
  const safeOverlap = Math.max(512, Math.floor(overlap || 4096));
  const chunkSize = Math.max(65536, safeOverlap * 2);
  if (value.length <= chunkSize + safeOverlap) {
    const decoded = fastDecodePercent(value);
    if (decoded !== value) visitor(decoded, value, 0);
    return;
  }
  for (let offset = 0; offset < value.length; offset += chunkSize) {
    const sliceStart = offset === 0 ? 0 : Math.max(0, offset - 12);
    const sliceEnd = Math.min(value.length, offset + chunkSize + safeOverlap);
    const slice = value.slice(sliceStart, sliceEnd);
    if (!percentEscapeRe.test(slice)) continue;
    const decoded = fastDecodePercent(slice);
    if (decoded === slice) continue;
    if (visitor(decoded, slice, sliceStart) === true) return;
  }
}

/**
 * Decodes valid percent-encoded UTF-8 sequences while tracking each output UTF-16 code unit's
 * source span `[starts[i], ends[i])` in `value`, so matches on decoded text map back to the exact
 * original substring (regardless of lowercase, mixed-case, or over-encoded `%xx` hex escapes).
 */
export function decodePercentWithMap(value) {
  if (!percentEscapeRe.test(value)) return { decoded: value, starts: null, ends: null };
  let decoded = '';
  const starts = [];
  const ends = [];
  const hexByteAt = idx => {
    if (idx + 2 >= value.length || value.charCodeAt(idx) !== 37) return -1;
    const a = hexNib(value.charCodeAt(idx + 1)), b = hexNib(value.charCodeAt(idx + 2));
    return a >= 0 && b >= 0 ? (a << 4) | b : -1;
  };
  let i = 0;
  while (i < value.length) {
    if (value.charCodeAt(i) === 37 && hexByteAt(i) >= 0) {
      const runStart = i;
      const bytes = [];
      while (i < value.length) {
        const b = hexByteAt(i);
        if (b < 0) break;
        bytes.push(b);
        i += 3;
      }
      let bi = 0;
      while (bi < bytes.length) {
        const first = bytes[bi];
        const byteStart = runStart + bi * 3;
        let seqLen = 0;
        if (first < 0x80) seqLen = 1;
        else if ((first & 0xe0) === 0xc0 && bi + 1 < bytes.length && (bytes[bi + 1] & 0xc0) === 0x80) seqLen = 2;
        else if ((first & 0xf0) === 0xe0 && bi + 2 < bytes.length && (bytes[bi + 1] & 0xc0) === 0x80 && (bytes[bi + 2] & 0xc0) === 0x80) seqLen = 3;
        else if ((first & 0xf8) === 0xf0 && bi + 3 < bytes.length && (bytes[bi + 1] & 0xc0) === 0x80 && (bytes[bi + 2] & 0xc0) === 0x80 && (bytes[bi + 3] & 0xc0) === 0x80) seqLen = 4;
        if (seqLen > 0) {
          const ch = Buffer.from(bytes.slice(bi, bi + seqLen)).toString('utf8');
          const isReplacement = ch === '\ufffd' && !(seqLen === 3 && bytes[bi] === 0xef && bytes[bi + 1] === 0xbf && bytes[bi + 2] === 0xbd);
          if (!isReplacement) {
            const byteEnd = byteStart + seqLen * 3;
            for (let k = 0; k < ch.length; k++) {
              decoded += ch[k];
              starts.push(byteStart);
              ends.push(byteEnd);
            }
            bi += seqLen;
            continue;
          }
        }
        for (let k = 0; k < 3; k++) {
          decoded += value[byteStart + k];
          starts.push(byteStart + k);
          ends.push(byteStart + k + 1);
        }
        bi++;
      }
      continue;
    }
    decoded += value[i];
    starts.push(i);
    ends.push(i + 1);
    i++;
  }
  return { decoded, starts, ends };
}

export class Redactor {
  values = new Set();
  #revision = 0;
  #raw;
  #public;
  get revision() {
    return this.#revision;
  }
  add(value) {
    if (typeof value === 'string' && value.length >= 8) this.addExact(value);
  }
  // Explicit credentials have no minimum length. Empty strings must never be patterns.
  addExact(value) {
    if (typeof value !== 'string' || !value.length || this.values.has(value)) return;
    this.values.add(value);
    this.#revision++;
    this.#raw = this.#public = undefined;
  }
  #getRawMatcher() {
    if (!this.#raw && this.values.size) {
      const smallBranches = [];
      const largeLiterals = [];
      for (const value of this.values) {
        if (value.length <= MAX_REGEX_BRANCH_CHARS) {
          const src = escapeRegex(value);
          if (src.length <= MAX_REGEX_BRANCH_SRC) {
            smallBranches.push([src, value.length]);
            continue;
          }
        }
        largeLiterals.push(value);
      }
      smallBranches.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      largeLiterals.sort((a, b) => b.length - a.length);
      this.#raw = {
        regexes: compileChunkedRegexes(smallBranches),
        largeLiterals,
        minLargeLen: largeLiterals.length ? largeLiterals[largeLiterals.length - 1].length : Infinity,
      };
    }
    return this.#raw;
  }
  #getPublicMatcher() {
    if (!this.#public && this.values.size) {
      // Short variants stay in bounded (<= 16 KiB source) chunked RegExps sorted strictly longest-first;
      // long variants (> 256 chars or > 512 regex source chars) are matched via O(n) indexOf / percent-normalized
      // indexOf so legal credentials up to 64 KiB (ASCII or multi-byte UTF-8) never hit V8's RegExp size limit.
      const smallBranches = new Map();
      const largeLiteralSet = new Set();
      const largePercentSet = new Set();
      const addLiteral = str => {
        if (!str.length) return;
        if (str.length <= MAX_REGEX_BRANCH_CHARS) {
          const src = escapeRegex(str);
          if (src.length <= MAX_REGEX_BRANCH_SRC) {
            const prev = smallBranches.get(src);
            if (prev === undefined || str.length > prev) smallBranches.set(src, str.length);
            return;
          }
        }
        largeLiteralSet.add(str);
      };
      const addPercent = encoded => {
        if (!encoded.length) return;
        if (encoded.length <= MAX_REGEX_BRANCH_CHARS) {
          const src = percentCaseInsensitivePattern(encoded);
          if (src.length <= MAX_REGEX_BRANCH_SRC) {
            const prev = smallBranches.get(src);
            if (prev === undefined || encoded.length > prev) smallBranches.set(src, encoded.length);
            return;
          }
        }
        largePercentSet.add(normalizePercentHexLower(encoded));
      };
      const addVariants = raw => {
        const text = raw.toWellFormed(), base64 = Buffer.from(text).toString('base64');
        if (percentEscapeRe.test(text)) addPercent(text);
        else addLiteral(text);
        for (const pct of [
          encodeURIComponent(text),
          text.split('/').map(encodeURIComponent).join('/'),
          new URLSearchParams([['', text]]).toString().slice(1),
        ]) {
          if (percentEscapeRe.test(pct)) addPercent(pct);
          else addLiteral(pct);
        }
        for (const encoded of [base64, base64.replace(/\+/g, '-').replace(/\//g, '_')]) {
          addLiteral(encoded);
          addLiteral(encoded.replace(/=+$/, ''));
        }
      };
      for (const value of this.values) {
        addVariants(value);
        if (percentEscapeRe.test(value)) {
          const decoded = fastDecodePercent(value);
          if (decoded !== value && decoded.length >= 6) {
            addVariants(decoded);
          }
        }
      }
      const sortedSmall = [...smallBranches.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const largeLiterals = [...largeLiteralSet].sort((a, b) => b.length - a.length);
      const largePercents = [...largePercentSet].sort((a, b) => b.length - a.length);
      this.#public = {
        regexes: compileChunkedRegexes(sortedSmall),
        largeLiterals,
        minLargeLiteralLen: largeLiterals.length ? largeLiterals[largeLiterals.length - 1].length : Infinity,
        largePercents,
        minLargePercentLen: largePercents.length ? largePercents[largePercents.length - 1].length : Infinity,
      };
    }
    return this.#public;
  }
  // Internal tools exchange Base64 protocol frames. Only publication examines encoded representations.
  text(value) {
    if (!this.values.size) return value;
    const matcher = this.#getRawMatcher();
    if (!matcher) return value;
    if (matcher.largeLiterals.length === 0 && matcher.regexes.length === 1) {
      matcher.regexes[0].lastIndex = 0;
      const out = value.replace(matcher.regexes[0], marker);
      matcher.regexes[0].lastIndex = 0;
      return out;
    }
    const spans = [];
    for (const pattern of matcher.regexes) {
      pattern.lastIndex = 0;
      for (const m of value.matchAll(pattern)) {
        if (!m[0].length) continue;
        spans.push([m.index, m.index + m[0].length]);
      }
      pattern.lastIndex = 0;
    }
    if (matcher.largeLiterals.length && value.length >= matcher.minLargeLen) {
      for (const needle of matcher.largeLiterals) {
        collectIndexOfSpans(value, needle, (from, to) => [from, to], spans);
      }
    }
    return replaceSpans(value, spans);
  }
  clean(value) {
    if (!this.values.size) return value;
    return mapStrings(value, text => this.text(text));
  }
  contains(bytes) { return [...this.values].some(value => bytes.includes(Buffer.from(value))); }
  hasPublicMatch(text) {
    const matcher = this.#getPublicMatcher();
    if (!matcher) return false;
    for (const pattern of matcher.regexes) {
      pattern.lastIndex = 0;
      const hit = pattern.test(text);
      pattern.lastIndex = 0;
      if (hit) return true;
    }
    if (matcher.largeLiterals.length && text.length >= matcher.minLargeLiteralLen) {
      for (const needle of matcher.largeLiterals) {
        if (text.length >= needle.length && text.indexOf(needle) !== -1) return true;
      }
    }
    if (matcher.largePercents.length && text.length >= matcher.minLargePercentLen && percentEscapeRe.test(text)) {
      const normalized = normalizePercentHexLower(text);
      for (const needle of matcher.largePercents) {
        if (normalized.length >= needle.length && normalized.indexOf(needle) !== -1) return true;
      }
    }
    return false;
  }
  collectPublicSpans(text, mapSpan, spans) {
    const matcher = this.#getPublicMatcher();
    if (!matcher) return;
    for (const pattern of matcher.regexes) {
      pattern.lastIndex = 0;
      for (const m of text.matchAll(pattern)) {
        if (!m[0].length) continue;
        spans.push(mapSpan(m.index, m.index + m[0].length));
      }
      pattern.lastIndex = 0;
    }
    if (matcher.largeLiterals.length && text.length >= matcher.minLargeLiteralLen) {
      for (const needle of matcher.largeLiterals) {
        collectIndexOfSpans(text, needle, mapSpan, spans);
      }
    }
    if (matcher.largePercents.length && text.length >= matcher.minLargePercentLen && percentEscapeRe.test(text)) {
      const normalized = normalizePercentHexLower(text);
      for (const needle of matcher.largePercents) {
        collectIndexOfSpans(normalized, needle, mapSpan, spans);
      }
    }
  }
  get publicationPattern() {
    return this.#getPublicMatcher()?.regexes[0];
  }
}

function redactorOverlap(redactor) {
  return percentChunkOverlap(redactor?.values);
}

function collectPatternMatches(text, redactor, mapSpan, spans, pemMarkers) {
  tokens.lastIndex = 0;
  for (const m of text.matchAll(tokens)) {
    if (!m[0].length) continue;
    spans.push(mapSpan(m.index, m.index + m[0].length));
  }
  tokens.lastIndex = 0;
  if (typeof redactor?.collectPublicSpans === 'function') {
    redactor.collectPublicSpans(text, mapSpan, spans);
  } else if (redactor?.publicationPattern) {
    redactor.publicationPattern.lastIndex = 0;
    for (const m of text.matchAll(redactor.publicationPattern)) {
      if (!m[0].length) continue;
      spans.push(mapSpan(m.index, m.index + m[0].length));
    }
    redactor.publicationPattern.lastIndex = 0;
  }
  pemDelimiter.lastIndex = 0;
  for (const m of text.matchAll(pemDelimiter)) {
    const [start, end] = mapSpan(m.index, m.index + m[0].length);
    pemMarkers.push({ kind: m[1], label: m[2], start, end });
  }
  pemDelimiter.lastIndex = 0;
}

function testAnyPublicPattern(text, redactor) {
  tokens.lastIndex = 0;
  const tokHit = tokens.test(text);
  tokens.lastIndex = 0;
  if (tokHit) return true;
  if (typeof redactor?.hasPublicMatch === 'function') {
    if (redactor.hasPublicMatch(text)) return true;
  } else if (redactor?.publicationPattern) {
    redactor.publicationPattern.lastIndex = 0;
    const pubHit = redactor.publicationPattern.test(text);
    redactor.publicationPattern.lastIndex = 0;
    if (pubHit) return true;
  }
  pemDelimiter.lastIndex = 0;
  const pemHit = pemDelimiter.test(text);
  pemDelimiter.lastIndex = 0;
  return pemHit;
}

// Coalesce overlapping matches so a registered value inside a token (or vice versa) cannot leave a suffix visible.
export function publicText(value, redactor) {
  const spans = [];
  const pemMarkers = [];
  collectPatternMatches(value, redactor, (from, to) => [from, to], spans, pemMarkers);
  if (percentEscapeRe.test(value)) {
    forEachPercentDecodedChunk(value, redactorOverlap(redactor), (decoded, slice, sliceStart) => {
      if (!testAnyPublicPattern(decoded, redactor)) return;
      const mapped = decodePercentWithMap(slice);
      if (mapped.decoded !== slice && mapped.starts && mapped.ends) {
        collectPatternMatches(
          mapped.decoded,
          redactor,
          (from, to) => [sliceStart + mapped.starts[from], sliceStart + mapped.ends[to - 1]],
          spans,
          pemMarkers,
        );
      }
    });
  }
  if (pemMarkers.length >= 2) {
    pemMarkers.sort((a, b) => a.start - b.start || a.end - b.end);
    const seen = new Set();
    let startMarker;
    for (const m of pemMarkers) {
      const key = `${m.kind}:${m.start}:${m.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (m.kind === 'BEGIN') startMarker = m;
      else if (startMarker?.label === m.label && m.end >= startMarker.start) {
        spans.push([startMarker.start, m.end]);
        startMarker = undefined;
      }
    }
  }
  return replaceSpans(value, spans);
}

export function publicContent(value, redactor) { return mapStrings(value, text => publicText(text, redactor), true); }
