import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { acceptanceGate, type EvidenceCitation } from "../../src/gates/acceptance.js";
import { binaryFacts, binaryFormat } from "../../src/gates/binary-facts.js";
import * as llm from "../../src/gates/llm.js";
import { readOperationFacts } from "../../src/gates/operation-facts.js";
import { validateGraph } from "../../src/graph/schema.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// Queue row 627: a diff says of an image, a font or a sound only that it differs. The acceptance judge had nothing to cite for it, so no
// verdict on such a task was ever valid. tickmarkr measures these files now, and the judge can cite what it measured.
afterEach(() => { vi.restoreAllMocks(); });

const bytes = (...parts: Array<string | number[]>) => Buffer.concat(parts.map((p) => typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p)));
const png = (width: number, height: number) => {
  const size = Buffer.alloc(8);
  size.writeUInt32BE(width, 0); size.writeUInt32BE(height, 4);
  return Buffer.concat([bytes("\x89PNG\r\n\x1a\n", [0, 0, 0, 13], "IHDR"), size, bytes([8, 6, 0, 0, 0], [1, 2, 3, 4])]);
};
const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

function changed(base: Record<string, string | Buffer>, change: Record<string, string | Buffer>) {
  const repo = makeRepo({ "README.md": "x\n" });
  const put = (files: Record<string, string | Buffer>, message: string) => {
    for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); }
    git(repo, "add", "-A"); git(repo, "commit", "-qm", message, "--no-gpg-sign", "--allow-empty");
    return git(repo, "rev-parse", "HEAD").trim();
  };
  return { base: put(base, "base"), head: put(change, "change"), repo };
}

test("a format needs a name and bytes that agree, and a picture says its size", () => {
  const jpeg = bytes([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc4, 0, 3, 9, 0xff, 0xc0, 0, 17, 8, 1, 0x2c, 2, 0x58, 3]);
  for (const [path, head, want] of [
    ["a/icon.PNG", png(512, 256), { type: "image/png", width: 512, height: 256 }],
    ["photo.jpg", jpeg, { type: "image/jpeg", width: 600, height: 300 }],
    ["photo.jpeg", bytes([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 1]), { type: "image/jpeg" }],
    ["a.gif", bytes("GIF89a", [16, 0, 32, 1, 0]), { type: "image/gif", width: 16, height: 288 }],
    ["a.webp", bytes("RIFF", [0, 0, 0, 0], "WEBPVP8X", [10, 0, 0, 0, 0, 0, 0, 0, 0xff, 1, 0, 0x3f, 0, 0]), { type: "image/webp", width: 512, height: 64 }],
    ["a.webp", bytes("RIFF", [0, 0, 0, 0], "WEBPVP8L", [10, 0, 0, 0, 0x2f, 0x0f, 0xc0, 0x07, 0, 0, 0, 0, 0, 0]), { type: "image/webp", width: 16, height: 32 }],
    ["favicon.ico", bytes([0, 0, 1, 0, 2, 0, 16, 16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), { type: "image/x-icon", width: 256, height: 256 }],
    ["a.woff2", bytes("wOF2", [0, 1, 0, 0]), { type: "font/woff2" }],
    ["a.ttf", bytes([0, 1, 0, 0, 0, 9]), { type: "font/ttf" }],
    ["a.mp3", bytes("ID3", [3, 0]), { type: "audio/mpeg" }],
    ["a.mp4", bytes([0, 0, 0, 24], "ftypisom"), { type: "video/mp4" }],
    ["a.pdf", bytes("%PDF-1.7\n"), { type: "application/pdf" }],
    // The name says one thing and the bytes another, or nobody knows the format, or there is not enough of it.
    ["a.png", bytes("GIF89a", [16, 0, 16, 0]), undefined],
    ["a.js", bytes("GIF89a", [16, 0, 16, 0]), undefined],
    ["a.png", png(1, 1).subarray(0, 20), undefined],
    ["a.png", bytes("\x89PNG\r\n\x1a\n", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 2, 0], "0123456789"), undefined],
    ["a.mp4", bytes([0, 0, 0, 24], "ftypavif", [0, 0, 0, 0]), undefined],
    ["a.jar", bytes("PK\x03\x04"), undefined],
    ["a.bin", bytes([0, 1, 2]), undefined],
    ["png", png(1, 1), undefined],
    ["a.webp", bytes("RIFF", [0, 0, 0, 0], "WEBP"), { type: "image/webp" }],
    ["a.ico", bytes([0, 0, 1, 0, 9, 0, 16, 16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), { type: "image/x-icon", width: 16, height: 16 }],
    ["a.ico", bytes([0, 0, 1, 0, 1, 0, 0, 0]), undefined],
    ["a.mp4", bytes([0, 0, 0, 20], "ftypqt  ", [0, 0, 0, 0]), undefined],
    ["a.mov", bytes([0, 0, 0, 20], "ftypqt  ", [0, 0, 0, 0]), { type: "video/quicktime" }],
  ] as Array<[string, Buffer, object | undefined]>) expect({ path, format: binaryFormat(path, head) }).toEqual({ path, format: want });
});

test("each new or changed file of a known format is measured from its committed bytes, whatever its name and the attributes say", async () => {
  const big = Buffer.concat([png(2, 2), Buffer.alloc(600_000)]);
  const { repo, base } = changed({ "logo.png": png(16, 16), "same.png": png(1, 1), "src.js": "let a = 1;\n" },
    { "logo.png": png(32, 32), "a b/ü.png": big, "font.woff2": bytes("wOF2", [0]), "data.bin": bytes([0, 1]), "src.js": "let a = 2;\n", ".gitattributes": "*.js binary\n" });
  const read = await readOperationFacts(repo, base);
  if (!read.ok) throw new Error(read.error);
  const facts = await binaryFacts(repo, read.blobs);
  const blob = (path: string) => git(repo, "rev-parse", `HEAD:${path}`).trim();
  expect(facts).toEqual(expect.arrayContaining([
    { path: "a b/ü.png", change: "added", type: "image/png", width: 2, height: 2, bytes: big.length, blob: blob("a b/ü.png") },
    { path: "font.woff2", change: "added", type: "font/woff2", bytes: 5, blob: blob("font.woff2") },
    { path: "logo.png", change: "changed", type: "image/png", width: 32, height: 32, bytes: 33, blob: blob("logo.png") },
  ]));
  expect(facts).toHaveLength(3);
  expect(await binaryFacts(repo, [{ path: "gone.png", change: "added", id: "0".repeat(40) }])).toEqual([]);
});

test("the judge can cite an image that a task adds, is told what was measured, and cannot cite code that an attribute hides", async () => {
  const { repo, base } = changed({ "src.js": "let a = 1;\n" }, { "public/icon.png": png(512, 512), "src.js": "let a = 2;\n", ".gitattributes": "*.js binary\n", "blob.bin": bytes([0, 1]) });
  const task = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 3, acceptance: ["public/icon.png is a PNG of 512 by 512 pixels"] }] }).tasks[0]!;
  const prompts: string[] = [];
  const real = llm.runLlmDetailed;
  vi.spyOn(llm, "runLlmDetailed").mockImplementation((...args) => { prompts.push(args.map(String).join("\n")); return real(...args); });
  const judged = (evidence: EvidenceCitation, at = { repo, base }) => {
    const script = join(makeTestTempDir("binary-judge-"), "s.json");
    writeFileSync(script, JSON.stringify({ tasks: {}, judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "measured", evidence }] } }));
    return acceptanceGate(task, at.repo, at.base, { adapter: new FakeAdapter(script), model: "fake-1" });
  };
  expect(await judged({ path: "public/icon.png", line: 0 })).toMatchObject({ pass: true });
  const prompt = prompts.find((p) => p.includes("CITABLE_LINES_BEGIN"))!;
  const blob = git(repo, "rev-parse", "HEAD:public/icon.png").trim();
  expect(prompt).toContain(`{"path":"public/icon.png","lines":[0],"binary":{"change":"added","type":"image/png","width":512,"height":512,"bytes":33,"blob":"${blob}"}}`);
  expect(prompt).toContain("So it says nothing about what the file shows");
  for (const path of ["src.js", "blob.bin"]) expect(await judged({ path, line: 0 })).toMatchObject({ pass: false, meta: { unparseable: true } });

  const text = changed({ "a.txt": "a\n" }, { "a.txt": "b\n" });
  prompts.length = 0;
  expect(await judged({ path: "a.txt", line: 1 }, text)).toMatchObject({ pass: true });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toContain("tickmarkr measured what stands there");
}, 120_000);
