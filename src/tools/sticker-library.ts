import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolImage } from "../types.js";
import { detectSendImageMime } from "./send-image.js";

/**
 * 表情库：仓库内置的猫好奇（cat-01..cat-74，索引在 assets 里随仓库发布），
 * 以及部署时放在 STICKER_EXTRA_DIR 的私人收藏（wx-0001..，索引和图片都不进仓库）。
 *
 * STICKER_EXTRA_DIR 目录结构：
 *   index.jsonl          每行 {id, desc, text, emotions[], tags[], use_when, nsfw}，只读取 wx- 开头的条目
 *   wx/0001.gif|png|jpg|webp
 *   special/jiezhu.webp  「接住」自动附图
 */

export const STICKER_MAX_BYTES = 4 * 1024 * 1024;
export const STICKER_KEY_PATTERN = "^(?:cat-\\d{2}|wx-\\d{4})$";
const STICKER_KEY_RE = new RegExp(STICKER_KEY_PATTERN);
const EXTENSIONS = ["gif", "png", "jpg", "jpeg", "webp"];
const DEFAULT_BUNDLED_DIR = fileURLToPath(new URL("../../assets/stickers/meow-haoqi/", import.meta.url));

export interface StickerEntry {
  id: string;
  desc: string;
  text: string;
  emotions: string[];
  tags: string[];
  use_when: string;
  nsfw: boolean;
}

export interface StickerHit {
  sticker_key: string;
  desc: string;
  emotions: string[];
  text?: string;
}

export interface StickerLibraryOptions {
  /** 私人收藏目录；未设置时只有内置猫图。 */
  extraDir?: string;
  /** 内置猫图目录，测试可覆盖。 */
  bundledDir?: string;
}

interface Indexed {
  entry: StickerEntry;
  file: string;
  fields: { tags: string[]; emotions: string[]; text: string; useWhen: string; desc: string };
}

export class StickerLibrary {
  private cache?: { stamp: string; entries: Indexed[]; byKey: Map<string, Indexed> };
  readonly extraDir?: string;
  readonly bundledDir: string;

  constructor(options: StickerLibraryOptions = {}) {
    this.extraDir = options.extraDir?.trim() ? path.resolve(options.extraDir.trim()) : undefined;
    this.bundledDir = options.bundledDir ?? DEFAULT_BUNDLED_DIR;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): StickerLibrary {
    return new StickerLibrary({ extraDir: env.STICKER_EXTRA_DIR });
  }

  /** 「接住」专属图的路径；目录没配或文件不在时返回 undefined。 */
  jiezhuPath(): string | undefined {
    if (!this.extraDir) return undefined;
    const file = path.join(this.extraDir, "special", "jiezhu.webp");
    return isUsableFile(file) ? file : undefined;
  }

  search(query: string, options: { emotion?: string; limit?: number } = {}): StickerHit[] {
    const limit = Math.max(1, Math.min(10, Math.trunc(options.limit ?? 5) || 5));
    const emotion = options.emotion?.trim();
    const terms = queryTerms(query);
    const whole = normalize(query);
    const scored: { item: Indexed; score: number }[] = [];
    for (const item of this.load().entries) {
      if (emotion && !item.entry.emotions.includes(emotion)) continue;
      const score = scoreEntry(item, terms, whole) + (emotion ? 1 : 0);
      if (score > 0) scored.push({ item, score });
    }
    scored.sort((a, b) => b.score - a.score || a.item.entry.id.localeCompare(b.item.entry.id));
    return scored.slice(0, limit).map(({ item: { entry } }) => ({
      sticker_key: entry.id, desc: entry.desc, emotions: entry.emotions,
      ...(entry.text.trim() ? { text: entry.text.trim().slice(0, 80) } : {}),
    }));
  }

  /** 读出一张表情的字节；编号格式不对、条目被过滤或文件缺失都会抛出可读的中文错误。 */
  async read(key: string): Promise<ToolImage> {
    if (!STICKER_KEY_RE.test(key)) throw new Error("sticker_key 格式不对，应为 cat-05 或 wx-0123，请先用 sticker_search 搜索");
    if (key.startsWith("wx-") && !this.extraDir) throw new Error("没有配置私人表情目录（STICKER_EXTRA_DIR），wx- 表情暂时不可用");
    const item = this.load().byKey.get(key);
    if (!item) throw new Error(`表情 ${key} 不存在、图片缺失或不可用，请先用 sticker_search 搜索`);
    return readImageFile(item.file);
  }

  private load(): { entries: Indexed[]; byKey: Map<string, Indexed> } {
    const sources = [
      { index: path.join(this.bundledDir, "index.jsonl"), prefix: "cat-", files: this.bundledDir },
      ...(this.extraDir ? [{ index: path.join(this.extraDir, "index.jsonl"), prefix: "wx-", files: path.join(this.extraDir, "wx") }] : []),
    ];
    const stamp = sources.map(source => `${source.index}:${mtime(source.index)}:${mtime(source.files)}`).join("|");
    if (this.cache?.stamp === stamp) return this.cache;
    const entries: Indexed[] = [];
    for (const source of sources) {
      let lines: string[];
      try { lines = readFileSync(source.index, "utf8").split(/\r?\n/); } catch { continue; }
      const files = listFiles(source.files);
      for (const line of lines) {
        const entry = parseEntry(line);
        if (!entry || !entry.id.startsWith(source.prefix) || !STICKER_KEY_RE.test(entry.id)) continue;
        if (entry.nsfw || entry.desc.trim() === "无法识别") continue;
        const stem = source.prefix === "cat-" ? entry.id : entry.id.slice(3);
        const name = EXTENSIONS.map(ext => `${stem}.${ext}`).find(candidate => files.has(candidate));
        if (!name) continue;
        const file = path.join(source.files, name);
        if (!isUsableFile(file)) continue;
        entries.push({ entry, file, fields: {
          tags: entry.tags.map(normalize), emotions: entry.emotions.map(normalize),
          text: normalize(entry.text), useWhen: normalize(entry.use_when), desc: normalize(entry.desc),
        } });
      }
    }
    this.cache = { stamp, entries, byKey: new Map(entries.map(item => [item.entry.id, item])) };
    return this.cache;
  }
}

export async function readImageFile(file: string): Promise<ToolImage> {
  let bytes: Buffer;
  try { bytes = await readFile(file); } catch { throw new Error(`表情图片 ${path.basename(file)} 读取失败`); }
  if (!bytes.length || bytes.length > STICKER_MAX_BYTES) throw new Error(`表情图片 ${path.basename(file)} 为空或超过 4MB`);
  const mimeType = detectSendImageMime(bytes);
  if (!mimeType) throw new Error(`表情图片 ${path.basename(file)} 格式不受支持`);
  return { data: bytes.toString("base64"), mimeType };
}

function parseEntry(line: string): StickerEntry | undefined {
  if (!line.trim()) return undefined;
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
    if (typeof raw.id !== "string") return undefined;
    return {
      id: raw.id, desc: typeof raw.desc === "string" ? raw.desc : "", text: typeof raw.text === "string" ? raw.text : "",
      emotions: strings(raw.emotions), tags: strings(raw.tags),
      use_when: typeof raw.use_when === "string" ? raw.use_when : "", nsfw: raw.nsfw !== false,
    };
  } catch { return undefined; }
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** 查询切成词：空白和标点分段；中文段再拆成二元组，单字段保留原字。 */
export function queryTerms(query: string): string[] {
  const out = new Set<string>();
  for (const segment of normalize(query).split(/[^\p{L}\p{N}]+/u)) {
    if (!segment) continue;
    const runs = segment.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? [];
    for (const run of runs) {
      if (!CJK.test(run)) { if (run.length >= 2 || /\d/.test(run)) out.add(run); continue; }
      const chars = [...run];
      if (chars.length === 1) { out.add(run); continue; }
      if (chars.length <= 4) out.add(run);
      for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i]! + chars[i + 1]!);
    }
  }
  return [...out];
}

function scoreEntry({ fields }: Indexed, terms: string[], whole: string): number {
  let score = 0;
  for (const term of terms) {
    const long = [...term].length >= 3 ? 1.5 : 1;
    let best = 0;
    if (fields.emotions.includes(term)) best = Math.max(best, 6);
    else if (fields.emotions.some(e => e.includes(term) || (term.length >= 2 && term.includes(e)))) best = Math.max(best, 4);
    if (fields.tags.includes(term)) best = Math.max(best, 5);
    else if (fields.tags.some(tag => tag.includes(term))) best = Math.max(best, 3);
    if (fields.text.includes(term)) best = Math.max(best, 3);
    if (fields.useWhen.includes(term)) best = Math.max(best, 2);
    if (fields.desc.includes(term)) best = Math.max(best, 1.5);
    score += best * long;
  }
  if (whole.length >= 2 && (fields.text.includes(whole) || fields.tags.includes(whole))) score += 4;
  return score;
}

function listFiles(dir: string): Set<string> {
  try { return new Set(readdirSync(dir)); } catch { return new Set(); }
}

function mtime(file: string): number {
  try { return statSync(file).mtimeMs; } catch { return 0; }
}

function isUsableFile(file: string): boolean {
  try {
    if (!existsSync(file)) return false;
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0 && stat.size <= STICKER_MAX_BYTES;
  } catch { return false; }
}
