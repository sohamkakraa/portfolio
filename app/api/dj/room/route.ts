import { NextResponse } from "next/server";
import { isHost } from "@/lib/dj/host";
import { createRoom, publicView } from "@/lib/dj/room";

export async function POST(request: Request) {
  if (!(await isHost(request))) return NextResponse.json({ error: "Sign in as the host first." }, { status: 401 });
  const body = (await request.json().catch(() => ({}))) as { name?: string };
  const room = await createRoom(typeof body.name === "string" ? body.name : "");
  return NextResponse.json({ room: publicView(room), hostKey: room.hostKey });
}
