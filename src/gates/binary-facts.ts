import { extname } from "node:path/posix";
import { shGit } from "../run/git.js";
import type { BlobChange } from "./operation-facts.js";

/** Queue row 627: what tickmarkr measured of a file whose content a diff does not show. The judge can cite it, and nothing else about the file. */
export interface BinaryFact { path: string; change: "added" | "changed"; type: string; bytes: number; width?: number; height?: number; blob: string }

type Size = { width: number; height: number };
const HEAD_BYTES = 1 << 18;

const starts = (b: Buffer, text: string, at = 0) => b.length >= at + text.length && b.toString("latin1", at, at + text.length) === text;
const size = (width: number, height: number): Size | undefined => width > 0 && height > 0 ? { width, height } : undefined;

function jpegSize(b: Buffer): Size | undefined {
  for (let at = 2; at + 9 <= b.length && b[at] === 0xff; ) {
    const marker = b[at + 1]!;
    if (marker === 0xff) { at++; continue; }
    // A frame header (SOF). C4, C8 and CC are other tables.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return size(b.readUInt16BE(at + 7), b.readUInt16BE(at + 5));
    at += 2 + b.readUInt16BE(at + 2);
  }
  return undefined;
}

function webpSize(b: Buffer): Size | undefined {
  if (b.length < 30) return undefined;
  if (starts(b, "VP8X", 12)) return size(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
  if (starts(b, "VP8L", 12)) { const bits = b.readUInt32LE(21); return size(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)); }
  return starts(b, "VP8 ", 12) ? size(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff) : undefined;
}

/** The largest picture of an icon file; 0 stands for 256. */
function iconSize(b: Buffer): Size | undefined {
  let largest: Size | undefined;
  for (let i = 0; i < b.readUInt16LE(4) && 22 + i * 16 <= b.length; i++) {
    const [width, height] = [b[6 + i * 16]! || 256, b[7 + i * 16]! || 256];
    if (!largest || width > largest.width) largest = { width, height };
  }
  return largest;
}

const brand = (b: Buffer, ...names: string[]) => starts(b, "ftyp", 4) && (names.length === 0 || names.some((name) => starts(b, name, 8)));
const AVIF = ["avif", "avis"], HEIC = ["heic", "heix", "mif1", "msf1"];
/** Pictures use the same container. */
const film = (b: Buffer) => brand(b) && !brand(b, ...AVIF, ...HEIC, "qt  ");

/** A name and the first bytes have to agree: a file that only calls itself a picture is none, and nor is code that begins like one. */
const FORMATS: Array<{ type: string; names: string[]; is: (b: Buffer) => boolean; size?: (b: Buffer) => Size | undefined }> = [
  { type: "image/png", names: ["png", "apng"], is: (b) => starts(b, "\x89PNG\r\n\x1a\n\0\0\0\rIHDR") && b.length >= 33, size: (b) => size(b.readUInt32BE(16), b.readUInt32BE(20)) },
  { type: "image/jpeg", names: ["jpg", "jpeg"], is: (b) => starts(b, "\xff\xd8\xff"), size: jpegSize },
  { type: "image/gif", names: ["gif"], is: (b) => (starts(b, "GIF87a") || starts(b, "GIF89a")) && b.length >= 10, size: (b) => size(b.readUInt16LE(6), b.readUInt16LE(8)) },
  { type: "image/webp", names: ["webp"], is: (b) => starts(b, "RIFF") && starts(b, "WEBP", 8), size: webpSize },
  { type: "image/avif", names: ["avif"], is: (b) => brand(b, ...AVIF) },
  { type: "image/heic", names: ["heic", "heif"], is: (b) => brand(b, ...HEIC) },
  { type: "image/x-icon", names: ["ico"], is: (b) => starts(b, "\0\0\x01\0") && b.length >= 22 && b.readUInt16LE(4) > 0, size: iconSize },
  { type: "image/icns", names: ["icns"], is: (b) => starts(b, "icns") },
  { type: "font/woff", names: ["woff"], is: (b) => starts(b, "wOFF") },
  { type: "font/woff2", names: ["woff2"], is: (b) => starts(b, "wOF2") },
  { type: "font/ttf", names: ["ttf"], is: (b) => starts(b, "\0\x01\0\0") || starts(b, "true") },
  { type: "font/otf", names: ["otf"], is: (b) => starts(b, "OTTO") },
  { type: "audio/mpeg", names: ["mp3"], is: (b) => starts(b, "ID3") || (b.length > 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) },
  { type: "audio/wav", names: ["wav"], is: (b) => starts(b, "RIFF") && starts(b, "WAVE", 8) },
  { type: "audio/ogg", names: ["ogg", "oga", "opus"], is: (b) => starts(b, "OggS") },
  { type: "audio/flac", names: ["flac"], is: (b) => starts(b, "fLaC") },
  { type: "audio/mp4", names: ["m4a"], is: film },
  { type: "video/mp4", names: ["mp4", "m4v"], is: film },
  { type: "video/quicktime", names: ["mov"], is: (b) => film(b) || brand(b, "qt  ") },
  { type: "video/webm", names: ["webm"], is: (b) => starts(b, "\x1a\x45\xdf\xa3") },
  { type: "application/pdf", names: ["pdf"], is: (b) => starts(b, "%PDF-") },
];

/** The format of a file by its name and its first bytes, with the size of a picture; undefined for every other file. */
export function binaryFormat(path: string, head: Buffer): { type: string; width?: number; height?: number } | undefined {
  const name = extname(path).slice(1).toLowerCase();
  const format = FORMATS.find((f) => f.names.includes(name) && f.is(head));
  return format && { type: format.type, ...format.size?.(head) };
}

async function measured(worktree: string, { path, change, id }: BlobChange): Promise<BinaryFact[]> {
  if (!FORMATS.some((f) => f.names.includes(extname(path).slice(1).toLowerCase()))) return [];
  const [bytes, head] = await Promise.all([
    shGit(`git cat-file -s ${id}`, worktree),
    shGit(`git cat-file blob ${id} | head -c ${HEAD_BYTES}`, worktree, undefined, {}, { bytes: true }),
  ]);
  const count = Number(bytes.stdout.trim());
  if (bytes.code !== 0 || head.code !== 0 || !head.stdoutBytes || !Number.isSafeInteger(count) || head.stdoutBytes.length !== Math.min(count, HEAD_BYTES)) return [];
  const format = binaryFormat(path, head.stdoutBytes);
  return format ? [{ path, change, ...format, bytes: count, blob: id }] : [];
}

/** The facts of these files, in their order. A file that cannot be read gives none. */
export async function binaryFacts(worktree: string, blobs: readonly BlobChange[]): Promise<BinaryFact[]> {
  const facts: BinaryFact[] = [];
  for (let i = 0; i < blobs.length; i += 8) {
    const some = await Promise.all(blobs.slice(i, i + 8).map((blob) => measured(worktree, blob).catch(() => [])));
    facts.push(...some.flat());
  }
  return facts;
}
