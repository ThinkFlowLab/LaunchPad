export interface EphemeralNoteArtifactRejection {
  code: 'ephemeral_note_artifact_forbidden';
  reason: 'tmp_directory' | 'forbidden_extension' | 'script_artifact' | 'ephemeral_draft';
  message: string;
}
export function extractProjectNoteRelativePath(value: unknown): string | null;
export function ephemeralNoteArtifact(value: unknown): EphemeralNoteArtifactRejection | null;
export function assertDurableNoteWritePath(value: unknown): void;
export function noteComponent(value: string): string;
export function notePath(value: string, options?: { root?: boolean; internal?: boolean }): string;
export function withNoteDirectory<T>(
  root: string,
  relative: string,
  run: (path: string, handle: any) => Promise<T> | T,
  options?: { create?: boolean; internal?: boolean; canonicalRoot?: string },
): Promise<T>;
export function withNoteParent<T>(
  root: string,
  relative: string,
  run: (path: string, handle: any) => Promise<T> | T,
  options?: { create?: boolean; internal?: boolean; canonicalRoot?: string },
): Promise<T>;
