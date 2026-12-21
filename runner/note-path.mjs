import { open, mkdir, chmod, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';

// A name is one path component. Besides the separators it may not carry a control character: NUL already, and now the
// rest of C0, DEL, the C1 range and the two line separators, which no reader of the catalog can show or round-trip.
const controlCharacter = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const FORBIDDEN_NOTE_BINARY_OR_LOG_EXT = /\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic|heif|mp4|webm|mov|avi|mkv|m4v|mp3|wav|ogg|m4a|flac|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|wasm|exe|dll|so|dylib|bin|dmg|deb|rpm|apk|log|out|err|patch|diff|tmp|temp|bak|orig|swp)$/i;
const FORBIDDEN_NOTE_SCRIPT_EXT = /\.(?:sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|tsx|jsx)$/i;
const EPHEMERAL_NOTE_DRAFT_NAME = new RegExp([
  '^(?:pr|pull[_-]?request|issue|review|comment)[_-](?:\\d+[_-])?(?:pr[_-])?(?:body|draft|patch|payload)(?:$|[._-])',
  '^(?:pr|pull[_-]?request|issue)[_-]\\d+[_-](?:comment|reply|description|review|summary)(?:$|[._-])',
  '(?:^|[_-])(?:pr|issue|review|comment)[_-](?:body|patch|payload)(?:$|[._-])',
  '^(?:api|github|graphql|webhook)[_-](?:patch|payload|body|request|response)(?:$|[._-])',
  '^evidence\\.json$',
].join('|'), 'i');

export function extractProjectNoteRelativePath(value) {
  if (typeof value !== 'string') return null;
  if (value.startsWith('../notes/')) return value.slice('../notes/'.length);
  if (value.startsWith('/workspace/project-notes/')) return value.slice('/workspace/project-notes/'.length);
  return null;
}

/**
 * Detects obvious ephemeral task artifacts (PR/Issue/review/comment drafts, API JSON payloads, raw logs/diffs,
 * temporary scripts, binary media/archives, or `.tmp/` scratch paths) that must NOT be written into `../notes/`.
 * Enforced ONLY on write/create/move-destination paths so pre-existing historical files remain readable and deletable.
 */
export function ephemeralNoteArtifact(value) {
  if (typeof value !== 'string' || !value) return null;
  const parts = value.split('/').filter(Boolean);
  if (!parts.length) return null;
  if (parts.some(part => part.toLowerCase() === '.tmp')) {
    return {
      code: 'ephemeral_note_artifact_forbidden',
      reason: 'tmp_directory',
      message: '../notes/ is reserved for durable project knowledge; do not place .tmp/ scratch files inside ../notes/. Put temporary task files in the worktree .tmp/ directory or /tmp/ instead.',
    };
  }
  const base = parts.at(-1);
  if (FORBIDDEN_NOTE_BINARY_OR_LOG_EXT.test(base)) {
    return {
      code: 'ephemeral_note_artifact_forbidden',
      reason: 'forbidden_extension',
      message: '../notes/ is reserved for durable UTF-8 text/Markdown project knowledge; do not write binary images/media, archives, raw logs, diffs, or temp files into ../notes/. Put ephemeral task artifacts in the worktree .tmp/ directory or /tmp/ instead.',
    };
  }
  if (FORBIDDEN_NOTE_SCRIPT_EXT.test(base)) {
    return {
      code: 'ephemeral_note_artifact_forbidden',
      reason: 'script_artifact',
      message: '../notes/ is reserved for durable text/Markdown project notes, not temporary or executable scripts (such as screenshot or verification scripts). Put temporary scripts in the worktree .tmp/ directory or /tmp/ instead.',
    };
  }
  if (EPHEMERAL_NOTE_DRAFT_NAME.test(base)) {
    return {
      code: 'ephemeral_note_artifact_forbidden',
      reason: 'ephemeral_draft',
      message: '../notes/ is reserved for durable, verified project knowledge; do not write one-off PR/Issue/review/comment drafts or JSON payloads (such as pr-*-body.md, issue-*-pr-body*.md, or comment-patch.json) into ../notes/. Put temporary drafts and payloads in the worktree .tmp/ directory or /tmp/ instead.',
    };
  }
  return null;
}

export function assertDurableNoteWritePath(value) {
  const blocked = ephemeralNoteArtifact(value);
  if (blocked) {
    throw Object.assign(new Error(blocked.code), { status: 400, code: blocked.code, detail: blocked.message, reason: blocked.reason });
  }
}
export function noteComponent(value) {
  if (typeof value !== 'string' || !value || value.includes('/') || value.includes('\\') || controlCharacter.test(value) || ['.', '..', '.git'].includes(value.toLowerCase()) || value.startsWith('.write-') || value.startsWith('.expired-') || value.startsWith('.sync-')) throw new Error('invalid_note_name');
  return value;
}
// Paths are relative and already canonical. Do not normalize away traversal or decode names a second time.
export function notePath(value, { root = false, internal = false } = {}) {
  if (root && value === '') return '';
  if (typeof value !== 'string' || !value || value.startsWith('/') || /^[a-z]:\//i.test(value) || value.includes('\\') || controlCharacter.test(value) || Buffer.byteLength(value) > 4096) throw new Error('invalid_note_path');
  const parts = value.split('/');
  if (parts.length > 32) throw new Error('invalid_note_path');
  for (const part of parts) {
    if (Buffer.byteLength(part) > 255) throw new Error('invalid_note_path');
    try {
      if (internal && (part.startsWith('.write-') || part.startsWith('.expired-') || part.startsWith('.sync-'))) {
        if (!part || ['.', '..', '.git'].includes(part.toLowerCase())) throw new Error('invalid_note_path');
      } else noteComponent(part);
    } catch { throw new Error('invalid_note_path'); }
  }
  return value;
}
// Linux project computers and the manager use the same mounted volume. Keep every ancestor open so replacing a
// checked directory with a symlink cannot redirect later operations through the returned descriptor path.
export async function withNoteDirectory(root, relative, run, { create = false, internal = false, canonicalRoot = root } = {}) {
  notePath(relative, { root: true, internal });
  const parts = relative ? relative.split('/') : [], handles = [];
  const directory = async path => {
    try { return await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
    catch (error) {
      if (['ELOOP', 'ENOTDIR'].includes(error.code)) throw new Error('invalid_note_path');
      throw error;
    }
  };
  try {
    const first = await directory(root); handles.push(first);
    if (await realpath('/proc/self/fd/' + first.fd) !== canonicalRoot) throw new Error('invalid_notes_directory');
    let expected = canonicalRoot;
    for (const component of parts) {
      const parent = handles.at(-1), path = '/proc/self/fd/' + parent.fd + '/' + component;
      if (create) {
        try { await mkdir(path, { mode: 0o770 }); await chmod(path, 0o770); await parent.sync(); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      const child = await directory(path); handles.push(child); expected += '/' + component;
      if (await realpath('/proc/self/fd/' + child.fd) !== expected) throw new Error('invalid_note_path');
      if (create) {
        const info = await child.stat();
        if ((info.mode & 0o770) !== 0o770) await child.chmod(0o770).catch(() => {});
      }
    }
    return await run('/proc/self/fd/' + handles.at(-1).fd, handles.at(-1));
  } finally { for (const handle of handles.reverse()) await handle.close(); }
}
// The final file is not opened here: readers also use O_NOFOLLOW, while rename/unlink act on the entry itself.
export async function withNoteParent(root, relative, run, options = {}) {
  notePath(relative, options);
  const parts = relative.split('/'), name = parts.pop();
  return withNoteDirectory(root, parts.join('/'), (path, handle) => run(path + '/' + name, handle), options);
}
