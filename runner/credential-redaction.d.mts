export const githubTokenSource: string;
export class Redactor {
  readonly values: Set<string>;
  readonly revision: number;
  readonly publicationPattern: RegExp | undefined;
  add(value: unknown): void;
  addExact(value: unknown): void;
  text(value: string): string;
  clean<T>(value: T): T;
  contains(bytes: Buffer): boolean;
  hasPublicMatch(text: string): boolean;
  collectPublicSpans(
    text: string,
    mapSpan: (from: number, to: number) => [number, number],
    spans: Array<[number, number]>,
  ): void;
}
export function fastDecodePercent(value: string): string;
export function percentChunkOverlap(values?: Iterable<string>): number;
export function forEachPercentDecodedChunk(
  value: string,
  overlap: number,
  visitor: (decoded: string, slice: string, sliceStart: number) => boolean | void,
): void;
export function decodePercentWithMap(value: string): { decoded: string; starts: number[] | null; ends: number[] | null };
export function publicText(
  value: string,
  redactor: Pick<Redactor, 'publicationPattern'> & Partial<Pick<Redactor, 'values' | 'hasPublicMatch' | 'collectPublicSpans'>>,
): string;
export function publicContent<T>(
  value: T,
  redactor: Pick<Redactor, 'publicationPattern'> & Partial<Pick<Redactor, 'values' | 'hasPublicMatch' | 'collectPublicSpans'>>,
): T;
