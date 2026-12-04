import assert from "node:assert/strict";
import { test } from "node:test";
import { Database } from "../src/db/index.js";
import type { Gateway } from "../src/gateway/index.js";
import { ReplyImageStore, SendImageService } from "../src/tools/send-image.js";
import type { MessageRecord } from "../src/types.js";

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
});
