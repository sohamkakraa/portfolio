import { getRedis, isRedisConfigured } from "@/lib/redis";
import type { GuestRequest, RoomState } from "./types";

/**
 * Party rooms: the shared state between the host's console and guests' phones.
 * Redis when configured, otherwise process memory, which is enough for one machine in development
 * and wrong for serverless, where each request may land on a different instance.
 */

const TTL_SECONDS = 12 * 60 * 60;
const MAX_REQUESTS = 150;

interface StoredRoom extends RoomState {
  hostKey: string;
}

const memory: Map<string, { room: StoredRoom; expires: number }> =
  ((globalThis as Record<string, unknown>).__djRooms as Map<string, { room: StoredRoom; expires: number }>) ?? new Map();
(globalThis as Record<string, unknown>).__djRooms = memory;
const memoryLocks: Map<string, number> =
  ((globalThis as Record<string, unknown>).__djLocks as Map<string, number>) ?? new Map();
(globalThis as Record<string, unknown>).__djLocks = memoryLocks;

const key = (code: string) => `dj:room:${code}`;

async function read(code: string): Promise<StoredRoom | null> {
  if (isRedisConfigured()) return (await getRedis().get<StoredRoom>(key(code))) ?? null;
  const hit = memory.get(code);
  if (!hit || hit.expires < Date.now()) return null;
  return hit.room;
}

async function write(room: StoredRoom): Promise<void> {
  room.updatedAt = Date.now();
  if (isRedisConfigured()) await getRedis().set(key(room.code), room, { ex: TTL_SECONDS });
  else memory.set(room.code, { room, expires: Date.now() + TTL_SECONDS * 1000 });
}

/** True the first time it is called for a key within the window. Used to slow guests down. */
export async function once(lock: string, seconds: number): Promise<boolean> {
  if (isRedisConfigured()) {
    const ok = await getRedis().set(`dj:lock:${lock}`, 1, { nx: true, ex: seconds });
    return ok === "OK";
  }
  const now = Date.now();
  if ((memoryLocks.get(lock) ?? 0) > now) return false;
  memoryLocks.set(lock, now + seconds * 1000);
  return true;
}

function randomCode(): string {
  // No vowels and no look-alikes, so codes are easy to read out and never spell anything.
  const alphabet = "BCDFGHJKMNPQRSTVWXZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

export function publicView(room: StoredRoom): RoomState {
  const { hostKey: _hostKey, ...rest } = room;
  void _hostKey;
  return rest;
}

export async function createRoom(name: string): Promise<StoredRoom> {
  let code = randomCode();
  for (let i = 0; i < 5 && (await read(code)); i++) code = randomCode();
  const room: StoredRoom = {
    code,
    hostKey: crypto.randomUUID(),
    name: name.slice(0, 60) || "The party",
    nowPlaying: null,
    upNext: [],
    requests: [],
    votes: { fire: 0, skip: 0 },
    updatedAt: Date.now(),
  };
  await write(room);
  return room;
}

export async function getRoom(code: string): Promise<StoredRoom | null> {
  return read(code.toUpperCase());
}

export async function addRequest(code: string, req: Omit<GuestRequest, "id" | "status" | "at">): Promise<GuestRequest | "full" | null> {
  const room = await read(code.toUpperCase());
  if (!room) return null;
  if (room.requests.length >= MAX_REQUESTS) return "full";
  const entry: GuestRequest = { ...req, id: crypto.randomUUID().slice(0, 8), status: "pending", at: Date.now() };
  room.requests.push(entry);
  await write(room);
  return entry;
}

export async function addVote(code: string, kind: "fire" | "skip"): Promise<RoomState | null> {
  const room = await read(code.toUpperCase());
  if (!room) return null;
  room.votes[kind] += 1;
  await write(room);
  return publicView(room);
}

export interface HostUpdate {
  nowPlaying?: RoomState["nowPlaying"];
  upNext?: RoomState["upNext"];
  decisions?: { id: string; status: GuestRequest["status"]; reply?: string }[];
}

export async function hostUpdate(code: string, hostKey: string, update: HostUpdate): Promise<RoomState | null> {
  const room = await read(code.toUpperCase());
  if (!room || room.hostKey !== hostKey) return null;
  if (update.nowPlaying !== undefined) {
    const changed = update.nowPlaying?.title !== room.nowPlaying?.title;
    room.nowPlaying = update.nowPlaying;
    if (changed) room.votes = { fire: 0, skip: 0 };
  }
  if (update.upNext) room.upNext = update.upNext.slice(0, 5);
  for (const d of update.decisions ?? []) {
    const r = room.requests.find((x) => x.id === d.id);
    if (r) {
      r.status = d.status;
      if (d.reply !== undefined) r.reply = d.reply.slice(0, 240);
    }
  }
  await write(room);
  return publicView(room);
}
