"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Flame, Search, SkipForward } from "lucide-react";
import type { RoomState } from "@/lib/dj/types";

interface Hit {
  uri: string;
  title: string;
  artist: string;
  art?: string;
}

const STATUS: Record<string, string> = {
  pending: "The DJ is thinking",
  accepted: "In the mix",
  later: "Coming up later",
  declined: "Not tonight",
  played: "Played",
};

/** What a guest sees after scanning the code: what is playing, a way to react, a way to ask. */
export default function Guest({ code }: { code: string }) {
  const [room, setRoom] = useState<RoomState | null>(null);
  const [gone, setGone] = useState(false);
  const [canSearch, setCanSearch] = useState(false);
  const [name, setName] = useState("");
  const [q, setQ] = useState("");
  const [artist, setArtist] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [mine, setMine] = useState<string[]>([]);
  const [voted, setVoted] = useState("");
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/dj/room/${code}`);
      if (res.status === 404) return setGone(true);
      const data = await res.json();
      setRoom(data.room);
      setCanSearch(Boolean(data.search));
    } catch {
      /* try again on the next poll */
    }
  }, [code]);

  useEffect(() => {
    // Read after mount: the server render has no access to this phone's storage.
    const first = setTimeout(() => {
      setName(localStorage.getItem("dj:name") ?? "");
      try {
        setMine(JSON.parse(localStorage.getItem(`dj:mine:${code}`) ?? "[]"));
      } catch {
        setMine([]);
      }
      void load();
    }, 0);
    const t = setInterval(load, 5000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [code, load]);

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch(`/api/dj/room/${code}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? "Something went wrong.");
    return data;
  };

  const onType = (value: string) => {
    setQ(value);
    if (!canSearch) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      if (value.trim().length < 2) return setHits([]);
      try {
        setHits((await post({ kind: "search", q: value })).tracks ?? []);
      } catch {
        /* keep the last results */
      }
    }, 450);
  };

  const request = async (song: { title: string; artist: string; uri?: string; art?: string }) => {
    try {
      localStorage.setItem("dj:name", name);
      const data = await post({ kind: "request", title: song.title, artist: song.artist, spotifyUri: song.uri, art: song.art, by: name });
      const next = [...mine, data.request.id];
      setMine(next);
      localStorage.setItem(`dj:mine:${code}`, JSON.stringify(next));
      setQ("");
      setArtist("");
      setHits([]);
      setMessage(`Sent "${song.title}" to the DJ.`);
      void load();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not send that.");
    }
  };

  const vote = async (kind: "fire" | "skip") => {
    const track = room?.nowPlaying?.title ?? "";
    try {
      const data = await post({ kind: "vote", vote: kind, track });
      setRoom(data.room);
      setVoted(track);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not send that.");
      setVoted(track);
    }
  };

  if (gone) {
    return (
      <main className="dj-guest">
        <h1>This party has ended</h1>
        <p className="dj-dim">Or the code is not right. Ask the host for a fresh one.</p>
      </main>
    );
  }

  const myRequests = (room?.requests ?? []).filter((r) => mine.includes(r.id)).reverse();
  const now = room?.nowPlaying;

  return (
    <main className="dj-guest">
      <header>
        <span className="dj-eyebrow">Party {code}</span>
        <h1>{now ? now.title : "The DJ is setting up"}</h1>
        {now && <p className="dj-dim">{now.artist}</p>}
        {now && (
          <div className="dj-react">
            <button onClick={() => vote("fire")} disabled={voted === now.title}><Flame size={18} /> Love it <b>{room?.votes.fire ?? 0}</b></button>
            <button onClick={() => vote("skip")} disabled={voted === now.title}><SkipForward size={18} /> Not feeling it</button>
          </div>
        )}
        {room && room.upNext.length > 0 && <p className="dj-dim">Up next: {room.upNext.map((t) => t.title).join(", ")}</p>}
      </header>

      <section>
        <h2>Request a song</h2>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" maxLength={30} autoComplete="given-name" />
        <div className="dj-search">
          <Search size={16} />
          <input value={q} onChange={(e) => onType(e.target.value)} placeholder={canSearch ? "Search for a song" : "Song title"} maxLength={100} />
        </div>
        {!canSearch && (
          <>
            <input value={artist} onChange={(e) => setArtist(e.target.value)} placeholder="Artist" maxLength={100} />
            <button className="dj-btn primary" disabled={!q.trim()} onClick={() => request({ title: q.trim(), artist: artist.trim() })}>Send to the DJ</button>
          </>
        )}
        <ul className="dj-hits">
          {hits.map((h) => (
            <li key={h.uri}>
              <button onClick={() => request(h)}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {h.art && <img src={h.art} alt="" width={44} height={44} />}
                <span><strong>{h.title}</strong><em>{h.artist}</em></span>
              </button>
            </li>
          ))}
        </ul>
        {message && <p className="dj-notice" role="status">{message}</p>}
      </section>

      {myRequests.length > 0 && (
        <section>
          <h2>Your requests</h2>
          <ul className="dj-mine">
            {myRequests.map((r) => (
              <li key={r.id}>
                <strong>{r.title}</strong>
                <span className={`dj-status ${r.status}`}>{STATUS[r.status]}</span>
                {r.reply && <p>{r.reply}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
