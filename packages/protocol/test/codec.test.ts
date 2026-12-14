import { describe, expect, it } from "vitest";
import { JsonCodec, ProtocolError, assertEnvelope } from "../src/codec.js";
import { MsgType, newMsgId } from "../src/types.js";

describe("JsonCodec", () => {
  const codec = new JsonCodec();

  it("编码后再解码得到等价信封", () => {
    const env = {
      msgId: "m1",
      msgType: MsgType.PC_PLAY_CARDS_REQ,
      timestampMs: 1700000000000,
      seqNo: 3,
      epoch: 1,
      roomId: "RM_1",
      matchId: "MT_1",
      senderId: "u1",
      seatNo: 0,
      payload: { isPass: false, cardIds: [1, 2], turnSeq: 5 },
    };
    const decoded = codec.decode(codec.encode(env));
    expect(decoded).toEqual(env);
  });

  it("拒绝未知消息类型", () => {
    const raw = JSON.stringify({ msgId: "x", msgType: "NOT_A_TYPE", timestampMs: 1, payload: {} });
    expect(() => codec.decode(raw)).toThrow(ProtocolError);
  });

  it("拒绝缺少 msgId 的信封", () => {
    expect(() => assertEnvelope({ msgType: "SYS_ERROR_NOTIFY", timestampMs: 1, payload: {} })).toThrow(/msgId/);
  });

  it("拒绝缺少 payload 的信封", () => {
    expect(() => assertEnvelope({ msgId: "a", msgType: "SYS_ERROR_NOTIFY", timestampMs: 1 })).toThrow(/payload/);
  });

  it("拒绝非法 timestampMs", () => {
    expect(() =>
      assertEnvelope({ msgId: "a", msgType: "SYS_ERROR_NOTIFY", timestampMs: "now", payload: {} }),
    ).toThrow(/timestampMs/);
  });

  it("接受 Uint8Array 输入", () => {
    const raw = codec.encode({ msgId: "b", msgType: MsgType.SYS_HEARTBEAT_PING, timestampMs: 1, payload: null });
    const decoded = codec.decode(new TextEncoder().encode(raw));
    expect(decoded.msgType).toBe(MsgType.SYS_HEARTBEAT_PING);
  });

  it("非法 JSON 抛出异常", () => {
    expect(() => codec.decode("{not json")).toThrow();
  });
});

describe("newMsgId", () => {
  it("生成 1000 个不重复的 id", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newMsgId()));
    expect(ids.size).toBe(1000);
  });

  it("格式为 UUID v4", () => {
    expect(newMsgId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-[0-9a-f]{8}$/);
  });
});
