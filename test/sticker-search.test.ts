import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Database } from "../src/db/index.js";
import { Gateway, QQ_JIEZHU_COOLDOWN_MESSAGE, QQ_STICKER_COOLDOWN_MESSAGE } from "../src/gateway/index.js";
import { ReplyImageStore, SendImageService } from "../src/tools/send-image.js";
import { queryTerms, StickerLibrary } from "../src/tools/sticker-library.js";
import type { MessageRecord, MessageSegment, Provider, SendResult } from "../src/types.js";

const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(8)]);

function row(id: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ id, desc: "一张图", text: "", emotions: ["其它"], tags: [], use_when: "", nsfw: false, ...extra });
}

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "anteros-stickers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bundled = join(root, "bundled");
  const extra = join(root, "extra");
  mkdirSync(bundled); mkdirSync(join(extra, "wx"), { recursive: true }); mkdirSync(join(extra, "special"));
  writeFileSync(join(bundled, "index.jsonl"), [
    row("cat-08", { desc: "小橘猫哇哇大哭，眼泪喷出来", emotions: ["大哭", "委屈"], tags: ["哭", "眼泪"], use_when: "委屈想哭时" }),
    row("cat-21", { desc: "戴墨镜的小猫", emotions: ["得意"], tags: ["墨镜", "酷"], use_when: "得意耍帅时" }),
    row("wx-0001", { desc: "混进内置索引的条目应被忽略", emotions: ["委屈"] }),
  ].join("\n"));
  writeFileSync(join(bundled, "cat-08.gif"), GIF);
  writeFileSync(join(bundled, "cat-21.gif"), GIF);
  writeFileSync(join(extra, "index.jsonl"), [
    row("wx-0001", { desc: "熊猫头流泪", text: "我好委屈", emotions: ["委屈", "难过"], tags: ["熊猫头"], use_when: "被欺负委屈时" }),
    row("wx-0002", { desc: "成人内容", emotions: ["委屈"], tags: ["委屈"], nsfw: true }),
    row("wx-0003", { desc: "无法识别", emotions: ["委屈"], tags: ["委屈"] }),
    row("wx-0004", { desc: "文件不存在的委屈图", emotions: ["委屈"], tags: ["委屈"] }),
    row("wx-0005", { desc: "超大的委屈图", emotions: ["委屈"], tags: ["委屈"] }),
    row("wx-0006", { desc: "狗狗端着饭碗", text: "好饿", emotions: ["饿"], tags: ["干饭"], use_when: "肚子饿想吃饭时" }),
    row("cat-21", { desc: "外部目录里的 cat 条目应被忽略", emotions: ["委屈"] }),
    "不是 JSON",
  ].join("\n"));
  writeFileSync(join(extra, "wx", "0001.png"), PNG);
  writeFileSync(join(extra, "wx", "0002.gif"), GIF);
  writeFileSync(join(extra, "wx", "0003.gif"), GIF);
  writeFileSync(join(extra, "wx", "0005.gif"), Buffer.alloc(4 * 1024 * 1024 + 1));
  writeFileSync(join(extra, "wx", "0006.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
  writeFileSync(join(extra, "special", "jiezhu.webp"), WEBP);
  return { root, bundled, extra };
}

function onebotMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    accountId: "bot", providerId: "onebot", eventKey: "bot:1", messageId: "1",
    groupId: "999", conversationId: "group_999", senderId: "123", displayNameAtTime: "主人",
    sentAt: new Date().toISOString(), receivedAt: new Date().toISOString(),
    origin: "live", status: "active", segments: [], textContent: "", ...overrides,
  };
}

test("中文查询拆成二元组，单字和英文词也保留", () => {
  assert.deepEqual(queryTerms("委屈想哭"), ["委屈想哭", "委屈", "屈想", "想哭"]);
  assert.deepEqual(queryTerms("饿 OK!"), ["饿", "ok"]);
});

test("表情搜索按情绪、标签、图上文字打分，并排除 NSFW、无法识别、缺文件和超大图", t => {
  const { bundled, extra } = fixture(t);
  const library = new StickerLibrary({ bundledDir: bundled, extraDir: extra });
  const keys = (query: string, options?: { emotion?: string; limit?: number }) => library.search(query, options).map(hit => hit.sticker_key);
  assert.deepEqual(keys("委屈"), ["wx-0001", "cat-08"]);
  assert.deepEqual(keys("哭"), ["cat-08"]);
  assert.deepEqual(keys("好饿"), ["wx-0006"]);
  assert.deepEqual(keys("墨镜 耍帅"), ["cat-21"]);
  assert.deepEqual(keys("委屈", { emotion: "大哭" }), ["cat-08"]);
  assert.deepEqual(keys("委屈", { limit: 1 }), ["wx-0001"]);
  assert.deepEqual(keys("完全无关的查询词"), []);
  const [top] = library.search("委屈");
  assert.deepEqual(top, { sticker_key: "wx-0001", desc: "熊猫头流泪", emotions: ["委屈", "难过"], text: "我好委屈" });
  // 没有私人目录时只剩猫图
  assert.deepEqual(new StickerLibrary({ bundledDir: bundled }).search("委屈").map(hit => hit.sticker_key), ["cat-08"]);
});

test("sticker_key 发送：读取外部图片，缺文件和格式错误优雅失败", async t => {
  const { bundled, extra } = fixture(t);
  const db = new Database(":memory:");
  t.after(() => db.close());
  type Task = Parameters<Gateway["enqueueSend"]>[0];
  const sent: Task[] = [];
  const gateway = { enqueueSend(task: Task) {
    sent.push(task);
    const queued = db.enqueueSendTask(task);
    db.claimSendTask(queued.id);
    db.finishSendTask(queued.id, "confirmed");
    return queued;
  } } as Gateway;
  const stickers = new StickerLibrary({ bundledDir: bundled, extraDir: extra });
  const service = new SendImageService({ db, gateway, accountId: "bot", ownerIds: ["123"], stickers });
  const store = new ReplyImageStore();
  const message = onebotMessage();
  const tools = service.toolsFor(message, store);
  assert.deepEqual(tools.map(tool => tool.name), ["send_image", "sticker_search"]);
  assert.ok(tools[0]!.inputSchema.properties?.sticker_key);
  assert.match(tools[1]!.description, /先用它/);
  const search = JSON.parse(await tools[1]!.execute({ query: "委屈", limit: 2 })) as { results: { sticker_key: string }[] };
  assert.deepEqual(search.results.map(hit => hit.sticker_key), ["wx-0001", "cat-08"]);
  assert.equal(JSON.parse(await tools[1]!.execute({ query: "" })).reason, "invalid_input");

  const ok = await service.createAndSend({ sticker_key: "wx-0001" }, message, store);
  assert.equal(ok.status, "confirmed");
  const payload = sent.at(-1)!.payload;
  assert.ok(payload.kind === "segments" && payload.segments[0]?.type === "image");
  assert.equal(payload.segments[0].data.sub_type, 1);
  assert.ok(payload.segments[0].data.file!.startsWith("base64://iVBOR"));
  assert.equal((await service.createAndSend({ sticker_key: "cat-08" }, message, store)).status, "confirmed");
  assert.equal(sent.length, 2);

  for (const key of ["wx-0004", "wx-0002", "wx-0003", "wx-0005", "wx-9999"]) {
    const result = await service.createAndSend({ sticker_key: key }, message, store);
    assert.equal(result.reason, "image_unavailable", key);
  }
  for (const args of [{ sticker_key: "../etc/passwd" }, { sticker_key: "wx-0001", sticker_id: 5 },
    { sticker_key: "wx-0001", as_sticker: false }, { sticker_key: 5 }]) {
    assert.equal((await service.createAndSend(args, message, store)).reason, "invalid_input");
  }
  assert.equal(sent.length, 2);

  // 没配私人目录：wx 表情报错但猫图照常
  const plain = new SendImageService({ db, gateway, accountId: "bot", ownerIds: ["123"], stickers: new StickerLibrary({ bundledDir: bundled }) });
  const missing = await plain.createAndSend({ sticker_key: "wx-0001" }, onebotMessage({ eventKey: "bot:2" }), store);
  assert.equal(missing.reason, "image_unavailable");
  assert.match(missing.detail, /STICKER_EXTRA_DIR/);
  // Discord 和非主人看不到搜索工具
  assert.deepEqual(service.toolsFor(onebotMessage({ providerId: "discord" }), store).map(tool => tool.name), ["send_image"]);
  assert.deepEqual(service.toolsFor(onebotMessage({ senderId: "456" }), store), []);
  // 不注入表情库时保持旧行为
  const legacy = new SendImageService({ db, gateway, accountId: "bot", ownerIds: ["123"] });
  assert.deepEqual(legacy.toolsFor(message, store).map(tool => tool.name), ["send_image"]);
  assert.equal((await legacy.createAndSend({ sticker_key: "cat-08" }, message, store)).reason, "invalid_input");
});

test("回复含「接住」时附发专属图：不占 3 分钟表情冷却，每会话 1 分钟内只发一次", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const { bundled, extra } = fixture(t);
  const db = new Database(":memory:");
  t.after(() => db.close());
  const delivered: MessageSegment[][] = [];
  const send = async (_target: string, segments: MessageSegment[]): Promise<SendResult> => { delivered.push(segments); return { status: "confirmed" }; };
  const provider = { providerId: "onebot", sendGroupMsg: send, sendPrivateMsg: send } as unknown as Provider;
  const gateway = new Gateway(db, provider, { accountId: "bot", backfillMaxPages: 0, backfillPageLimit: 10 });
  const run = async () => {
    const rows = db.db.prepare("SELECT id FROM send_tasks WHERE status = 'queued' ORDER BY id").all() as { id: number }[];
    for (const { id } of rows) await (gateway as unknown as { executeSendTask(id: number): Promise<void> }).executeSendTask(id);
    return rows.map(({ id }) => db.sendTaskById(id)!);
  };
  // 模拟时钟不走，工具不等回执，直接看发送队列结果
  const service = new SendImageService({ db, gateway, accountId: "bot", ownerIds: ["123"], waitTimeoutMs: 0,
    stickers: new StickerLibrary({ bundledDir: bundled, extraDir: extra }) });
  const store = new ReplyImageStore();

  // 先用掉普通表情的 3 分钟冷却，接住图仍能发
  await service.createAndSend({ sticker_key: "cat-21" }, onebotMessage({ eventKey: "bot:0" }), store);
  assert.deepEqual((await run()).map(row => row.status), ["confirmed"]);
  assert.equal(await service.sendJiezhu(onebotMessage({ eventKey: "bot:1" }), "好好好，接住接住"), "queued");
  assert.deepEqual((await run()).map(row => row.status), ["confirmed"]);
  const last = delivered.at(-1)!;
  assert.equal(last.length, 1);
  assert.ok(last[0]!.type === "image" && last[0].data.sub_type === 1 && last[0].data.file!.startsWith("base64://UklGR"));
  // 接住图也没占掉普通冷却之外的额度：普通表情仍在冷却中
  await service.createAndSend({ sticker_key: "cat-08" }, onebotMessage({ eventKey: "bot:9" }), store);
  assert.deepEqual((await run()).map(row => row.last_error), [QQ_STICKER_COOLDOWN_MESSAGE]);

  // 同一会话 1 分钟内第二次跳过，别的会话不受影响
  assert.equal(await service.sendJiezhu(onebotMessage({ eventKey: "bot:2" }), "接住"), "queued");
  assert.equal(await service.sendJiezhu(onebotMessage({ eventKey: "bot:3", groupId: "888", conversationId: "group_888" }), "接住"), "queued");
  const second = await run();
  assert.deepEqual(second.map(row => row.last_error ?? row.status), [QQ_JIEZHU_COOLDOWN_MESSAGE, "confirmed"]);
  t.mock.timers.tick(60_000);
  assert.equal(await service.sendJiezhu(onebotMessage({ eventKey: "bot:4" }), "接住！"), "queued");
  assert.deepEqual((await run()).map(row => row.status), ["confirmed"]);

  // 不触发的情况：没有关键词、非 QQ、没有图片目录
  assert.equal(await service.sendJiezhu(onebotMessage({ eventKey: "bot:5" }), "收到"), "skipped");
  assert.equal(await service.sendJiezhu(onebotMessage({ eventKey: "bot:6", providerId: "discord" }), "接住"), "skipped");
  const bare = new SendImageService({ db, gateway, accountId: "bot", ownerIds: ["123"], stickers: new StickerLibrary({ bundledDir: bundled }) });
  assert.equal(await bare.sendJiezhu(onebotMessage({ eventKey: "bot:7" }), "接住"), "skipped");
  assert.equal(await service.sendJiezhu(onebotMessage({ eventKey: "bot:4" }), "接住！"), "queued");
  rmSync(join(extra, "special", "jiezhu.webp"));
  assert.equal(await service.sendJiezhu(onebotMessage({ eventKey: "bot:8" }), "接住"), "skipped");
  // 同一条消息重复触发只入队一次
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM send_tasks WHERE task_key LIKE 'jiezhu:%'").get()!.n, 4);
});
