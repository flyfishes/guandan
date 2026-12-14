/**
 * 消息编解码器。本阶段使用 JSON；接口设计与 Protobuf 无关，便于后续替换。
 */
import type { Envelope, MsgType } from "./types.js";
import { MsgType as MsgTypeEnum } from "./types.js";

export const PROTOCOL_VERSION = 1;

export interface Codec {
  encode<T>(envelope: Envelope<T>): string;
  decode(raw: string | Uint8Array): Envelope;
}

function toText(raw: string | Uint8Array): string {
  if (typeof raw === "string") return raw;
  return new TextDecoder().decode(raw);
}

export class JsonCodec implements Codec {
  public encode<T>(envelope: Envelope<T>): string {
    return JSON.stringify(envelope);
  }

  public decode(raw: string | Uint8Array): Envelope {
    const text = toText(raw);
    const parsed = JSON.parse(text) as Envelope;
    assertEnvelope(parsed);
    return parsed;
  }
}

/** 校验解码后的信封基本结构，非法时抛出 ProtocolError */
export function assertEnvelope(value: unknown): asserts value is Envelope {
  if (typeof value !== "object" || value === null) {
    throw new ProtocolError("信封必须是对象");
  }
  const env = value as Record<string, unknown>;
  if (typeof env.msgId !== "string" || env.msgId.length === 0) {
    throw new ProtocolError("缺少 msgId");
  }
  if (typeof env.msgType !== "string") {
    throw new ProtocolError("msgType 必须为字符串");
  }
  if (!Object.prototype.hasOwnProperty.call(MsgTypeEnum, env.msgType)) {
    throw new ProtocolError(`未知消息类型: ${env.msgType}`);
  }
  if (typeof env.timestampMs !== "number" || !Number.isFinite(env.timestampMs)) {
    throw new ProtocolError("timestampMs 必须为有限数值");
  }
  if (env.payload === undefined) {
    throw new ProtocolError("缺少 payload");
  }
}

export class ProtocolError extends Error {
  public readonly code = "PROTOCOL_ERROR";
  public constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

export function isMsgType(value: string): value is MsgType {
  return Object.prototype.hasOwnProperty.call(MsgTypeEnum, value);
}

/** 创建信封的便捷函数 */
export function makeEnvelope<T>(
  msgType: MsgType,
  payload: T,
  extra: Partial<Omit<Envelope<T>, "msgType" | "payload">> = {},
): Envelope<T> {
  return {
    msgId: extra.msgId ?? "",
    msgType,
    timestampMs: extra.timestampMs ?? Date.now(),
    ...extra,
    payload,
  };
}
