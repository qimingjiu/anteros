import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Database } from "../src/db/index.js";
import { Gateway, QQ_STICKER_COOLDOWN_MESSAGE } from "../src/gateway/index.js";
import { ReplyImageStore, SendImageService } from "../src/tools/send-image.js";
import type { MessageRecord, MessageSegment, Provider, SendResult } from "../src/types.js";

test("QQ 表情使用原始图片字节，并与普通图片分别去重", async t => {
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
  const message: MessageRecord = {
    accountId: "bot", providerId: "onebot", eventKey: "bot:1", messageId: "1",
    groupId: "999", conversationId: "group_999", senderId: "123", displayNameAtTime: "主人",
    sentAt: new Date().toISOString(), receivedAt: new Date().toISOString(),
    origin: "live", status: "active", segments: [], textContent: "",
  };
  const service = new SendImageService({ db, gateway, accountId: "bot", ownerIds: ["123"] });
  const store = new ReplyImageStore();
  const data = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  const [image] = store.add([{ mimeType: "image/gif", data }]);
  const args = { image_ids: [image!.id] };
  assert.ok(service.toolsFor(message, store)[0]?.inputSchema.properties?.as_sticker);
  assert.equal((await service.createAndSend(args, message, store)).status, "confirmed");
  assert.equal((await service.createAndSend({ ...args, as_sticker: true }, message, store)).status, "confirmed");
  assert.equal((await service.createAndSend({ ...args, as_sticker: false }, message, store)).reused, true);
  assert.equal((await service.createAndSend({ ...args, as_sticker: true }, message, store)).reused, true);
  const file = `base64://${data}`;
  assert.deepEqual(sent.map(task => task.payload.kind === "segments" && task.payload.segments), [
    [{ type: "image", data: { file } }],
    [{ type: "image", data: { file, sub_type: 1 } }],
  ]);
  assert.equal((await service.createAndSend({ ...args, as_sticker: "true" }, message, store)).reason, "invalid_input");
  const discord = { ...message, providerId: "discord" };
  assert.equal(service.toolsFor(discord, store)[0]?.inputSchema.properties?.as_sticker, undefined);
  assert.equal((await service.createAndSend({ ...args, as_sticker: true }, discord, store)).reason, "invalid_input");
  assert.equal(sent.length, 2);
  assert.equal((await service.createAndSend({ as_sticker: true, image_ids: [image!.id, image!.id] }, message, store)).reason, "invalid_input");
  assert.equal((await service.createAndSend({ sticker_id: 5, ...args }, message, store)).reason, "invalid_input");
  for (const id of [0, 75, 1.5, "../file"]) {
    assert.equal((await service.createAndSend({ sticker_id: id }, message, store)).reason, "invalid_input");
  }
  for (const id of [5, 74]) {
    const result = await service.createAndSend({ sticker_id: id }, message, store);
    assert.equal(result.status, "confirmed");
    const payload = sent.at(-1)!.payload;
    assert.ok(payload.kind === "segments" && payload.segments[0]?.type === "image");
    const segment = payload.segments[0];
    assert.equal(segment.data.sub_type, 1);
    assert.ok(segment.data.file!.startsWith(id === 5 ? "base64://R0lG" : "base64://iVBOR"));
  }
});

test("QQ 表情按会话各自限频，跨重启和并发仍生效", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const dir = mkdtempSync(join(tmpdir(), "anteros-sticker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, "queue.db");
  let db = new Database(filename);
  t.after(() => db.close());
  const sticker: MessageSegment = { type: "image", data: { file: "base64://AA==", sub_type: 1 } };
  const photo: MessageSegment = { type: "image", data: { file: "base64://AA==" } };
  let status: SendResult["status"] = "confirmed";
  let calls = 0;
  const send = async () => { calls++; return { status }; };
  const provider = { providerId: "onebot", sendGroupMsg: send, sendPrivateMsg: send } as unknown as Provider;
  function gateway(accountId: string) {
    return new Gateway(db, provider, { accountId, backfillMaxPages: 0, backfillPageLimit: 10 });
  }
  async function dispatch(g: Gateway, room: "group" | "private", target: string, ...segments: MessageSegment[]) {
    const task = g.enqueueSend({ kind: "tool_image", conversationType: room, targetId: target, payload: { kind: "segments", segments } });
    await (g as unknown as { executeSendTask(id: number): Promise<void> }).executeSendTask(task.id);
    return db.sendTaskById(task.id)!;
  }
  let a = gateway("A");
  // 一次只能一张
  assert.equal((await dispatch(a, "group", "1", sticker, sticker)).last_error, QQ_STICKER_COOLDOWN_MESSAGE);
  // 同一会话并发两张：只发出一张
  const same = await Promise.all([dispatch(a, "group", "1", sticker), dispatch(a, "group", "1", sticker)]);
  assert.deepEqual(same.map(row => row.status).sort(), ["confirmed", "failed"]);
  assert.equal(calls, 1);
  // 其他群、私聊、同号私聊与同号群互不影响
  assert.equal((await dispatch(a, "group", "2", sticker)).status, "confirmed");
  assert.equal((await dispatch(a, "private", "1", sticker)).status, "confirmed");
  assert.equal((await dispatch(a, "private", "1", photo)).status, "confirmed");
  assert.equal((await dispatch(gateway("B"), "group", "1", sticker)).status, "confirmed");
  assert.equal(calls, 5);
  // 重启后冷却仍在
  db.close();
  db = new Database(filename);
  a = gateway("A");
  t.mock.timers.tick(179_999);
  assert.equal((await dispatch(a, "group", "1", sticker)).last_error, QQ_STICKER_COOLDOWN_MESSAGE);
  t.mock.timers.tick(1);
  status = "failed";
  assert.equal((await dispatch(a, "group", "1", sticker)).status, "failed");
  status = "unknown";
  assert.equal((await dispatch(a, "group", "1", sticker)).status, "unknown");
  assert.equal((await dispatch(a, "group", "1", sticker)).last_error, QQ_STICKER_COOLDOWN_MESSAGE);
  assert.equal(calls, 7);
});
