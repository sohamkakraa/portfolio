"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { ArrowDown, ArrowUp, Circle, Flame, Play, SkipForward, Sparkles, Square, Upload, X } from "lucide-react";
import { Engine, type EngineSnapshot } from "@/lib/dj/engine";
import { analyseFile, decodeFile, parseFileName, sameSong } from "@/lib/dj/library";
import { orderTracks, planTransition, planTransitions, trackFacts, type PlanHints } from "@/lib/dj/planner";
import { keyName } from "@/lib/dj/theory";
import type { GuestRequest, PartyBrief, RoomState, Track, TrackMeta, Transition, TransitionType } from "@/lib/dj/types";
import Waveform from "./Waveform";

const PHASES: PartyBrief["phase"][] = ["warmup", "build", "peak", "cooldown"];
const LABEL: Record<TransitionType, string> = {
  blend: "long blend",
  bass_swap: "bass swap",
  filter_fade: "filter fade",
  echo_out: "echo out",
  cut: "cut",
  drop_swap: "drop swap",
  mashup: "mashup",
  drum_bridge: "drum bridge",
};

interface BrainPlan {
  order: string[];
  shortPlay: string[];
  transitions: { from: string; to: string; type: TransitionType }[];
  commentary: string;
  meta: (TrackMeta & { id: string })[];
}
interface SpotifyTrack {
  uri: string;
  title: string;
  artist: string;
  art?: string;
}

const clock = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, "0")}`;
const newId = () => Math.random().toString(36).slice(2, 10);

async function postJson<T>(url: string, body: unknown, method = "POST"): Promise<T> {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  return data as T;
}

export default function Console() {
  const [tracks, setTracks] = useState<Track[]>([]);
  const [order, setOrder] = useState<string[]>([]);
  const [transitions, setTransitions] = useState<Transition[]>([]);
  const [played, setPlayed] = useState<string[]>([]);
  const [brief, setBrief] = useState<PartyBrief>({ description: "", phase: "build" });
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [commentary, setCommentary] = useState("");
  const [analysing, setAnalysing] = useState(0);
  const [thinking, setThinking] = useState(false);
  const [brain, setBrain] = useState<{ configured: boolean; host: boolean } | null>(null);
  const [spotify, setSpotify] = useState<{ configured: boolean; connected: boolean } | null>(null);
  const [playlists, setPlaylists] = useState<{ id: string; name: string; count: number }[] | null>(null);
  const [room, setRoom] = useState<RoomState | null>(null);
  const [qr, setQr] = useState("");
  const [suggestions, setSuggestions] = useState<{ title: string; artist: string; why: string }[]>([]);
  const [recording, setRecording] = useState(false);
  const [notice, setNotice] = useState("");

  const engineRef = useRef<Engine | null>(null);
  const files = useRef(new Map<string, File>());
  const hints = useRef<PlanHints>({ transitions: {}, shortPlay: [] });
  const hostKey = useRef("");
  const handled = useRef(new Set<string>());
  const skipAlerted = useRef("");
  const live = useRef({ tracks, order, transitions, played, brief, room });
  live.current = { tracks, order, transitions, played, brief, room };

  const say = useCallback((line: string) => setLog((l) => [`${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}  ${line}`, ...l].slice(0, 60)), []);
  const byId = useCallback((id: string) => live.current.tracks.find((t) => t.id === id), []);
  const currentId = snap?.current?.id ?? null;

  /* ── Planning ─────────────────────────────────────────────────────── */

  /** Recompute transitions for an order, or build a fresh order when none is given. */
  const applyOrder = useCallback((allTracks: Track[], wanted: string[] | null, phase: PartyBrief["phase"], headId: string | null) => {
    const gone = new Set(live.current.played);
    const mixable = allTracks.filter((t) => t.hasAudio && t.analysis && !gone.has(t.id));
    const head = headId ? mixable.find((t) => t.id === headId) : undefined;
    let seq: Track[];
    if (wanted) {
      const ids = new Set(mixable.map((t) => t.id));
      const kept = wanted.filter((id, i) => ids.has(id) && wanted.indexOf(id) === i);
      const missing = mixable.filter((t) => !kept.includes(t.id));
      seq = [...kept.map((id) => mixable.find((t) => t.id === id)!), ...missing];
      if (head) seq = [head, ...seq.filter((t) => t.id !== head.id)];
    } else {
      seq = orderTracks(mixable, phase, head);
    }
    setOrder(seq.map((t) => t.id));
    setTransitions(planTransitions(seq, hints.current));
  }, []);

  const headNow = () => engineRef.current?.snapshot().current?.id ?? null;

  const think = useCallback(async () => {
    const { tracks: all, brief: b, played: done, room: r } = live.current;
    if (!brain?.configured || !brain.host) return;
    const gone = new Set(done);
    const facts = all.filter((t) => !gone.has(t.id)).map(trackFacts);
    if (facts.filter((f) => f.hasAudio && "bpm" in f).length < 2) return;
    setThinking(true);
    try {
      const head = headNow();
      const plan = await postJson<BrainPlan>("/api/dj/brain", {
        action: "plan",
        brief: b,
        crowd: { fire: r?.votes.fire ?? 0, skip: r?.votes.skip ?? 0, recentRequests: (r?.requests ?? []).slice(-6).map((q) => `${q.title} by ${q.artist}`) },
        nowPlaying: head ? `${byId(head)?.title} (id ${head})` : null,
        played: done.map((id) => byId(id)?.title ?? id),
        tracks: facts,
      });
      const metaById = new Map(plan.meta.map((m) => [m.id, m]));
      const next = live.current.tracks.map((t) => {
        const m = metaById.get(t.id);
        if (!m) return t;
        const { id: _id, ...meta } = m;
        void _id;
        return { ...t, meta };
      });
      hints.current = {
        shortPlay: plan.shortPlay,
        transitions: Object.fromEntries(plan.transitions.map((t) => [`${t.from}>${t.to}`, t.type])),
      };
      setTracks(next);
      applyOrder(next, plan.order, b.phase, headNow());
      setCommentary(plan.commentary);
      say(`DJ: ${plan.commentary}`);
    } catch (e) {
      say(`Brain unavailable (${e instanceof Error ? e.message : "error"}). Using the built-in planner.`);
    } finally {
      setThinking(false);
    }
  }, [applyOrder, brain, byId, say]);

  /* ── Engine ───────────────────────────────────────────────────────── */

  const ensureEngine = useCallback(async () => {
    if (engineRef.current) return engineRef.current;
    const engine = await Engine.create({
      loadAudio: async (track) => {
        const file = files.current.get(track.id);
        if (!file) throw new Error("no audio file loaded for it");
        return decodeFile(engine.ctx, file);
      },
      next: (cur) => {
        const { order: o, transitions: trs, tracks: all } = live.current;
        const i = o.indexOf(cur.id);
        const nextId = i >= 0 ? o[i + 1] : o.find((id) => id !== cur.id);
        const nextTrack = all.find((t) => t.id === nextId);
        if (!nextTrack?.analysis) return null;
        const planned = trs.find((t) => t.fromId === cur.id && t.toId === nextTrack.id);
        return { track: nextTrack, transition: planned ?? planTransition(cur, nextTrack) };
      },
      onAdvance: (now) => {
        const { order: o } = live.current;
        const i = o.indexOf(now.id);
        const before = i > 0 ? o.slice(0, i) : [];
        if (before.length) setPlayed((p) => [...p, ...before.filter((id) => !p.includes(id))]);
        setOrder((cur) => [now.id, ...cur.filter((id) => id !== now.id && !before.includes(id))]);
        say(`Now playing: ${now.title}${now.artist ? ` by ${now.artist}` : ""}.`);
      },
      onLog: say,
    });
    engineRef.current = engine;
    return engine;
  }, [say]);

  useEffect(() => {
    const t = setInterval(() => {
      if (engineRef.current) setSnap(engineRef.current.snapshot());
    }, 250);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    fetch("/api/dj/brain").then((r) => r.json()).then(setBrain).catch(() => setBrain({ configured: false, host: false }));
    fetch("/api/dj/spotify/status").then((r) => r.json()).then(setSpotify).catch(() => setSpotify({ configured: false, connected: false }));
    const flag = new URLSearchParams(window.location.search).get("spotify");
    if (flag === "failed") setNotice("Spotify sign-in did not complete.");
  }, []);

  /* ── Crate ────────────────────────────────────────────────────────── */

  const addFiles = useCallback(
    async (list: FileList | File[]) => {
      const audio = Array.from(list).filter((f) => f.type.startsWith("audio/") || /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(f.name));
      if (!audio.length) return;
      setAnalysing((n) => n + audio.length);
      for (const file of audio) {
        const name = parseFileName(file.name);
        const existing = live.current.tracks.find((t) => sameSong(t, name));
        const id = existing?.id ?? newId();
        if (existing?.hasAudio) {
          setAnalysing((n) => n - 1);
          continue;
        }
        files.current.set(id, file);
        try {
          const analysis = await analyseFile(file);
          setTracks((cur) => {
            const next = existing
              ? cur.map((t) => (t.id === id ? { ...t, hasAudio: true, analysis } : t))
              : [...cur, { id, title: name.title, artist: name.artist, hasAudio: true, analysis }];
            live.current.tracks = next;
            applyOrder(next, null, live.current.brief.phase, headNow());
            return next;
          });
        } catch (e) {
          say(`Could not read ${file.name}: ${e instanceof Error ? e.message : "unsupported file"}.`);
        }
        setAnalysing((n) => n - 1);
      }
      void think();
    },
    [applyOrder, say, think]
  );

  const addWanted = useCallback((items: { title: string; artist: string; spotifyUri?: string; art?: string; requestedBy?: string; meta?: TrackMeta }[]) => {
    setTracks((cur) => {
      const next = [...cur];
      for (const it of items) {
        const hit = next.findIndex((t) => (it.spotifyUri && t.spotifyUri === it.spotifyUri) || sameSong(t, it));
        if (hit >= 0) next[hit] = { ...next[hit], spotifyUri: next[hit].spotifyUri ?? it.spotifyUri, art: next[hit].art ?? it.art, requestedBy: next[hit].requestedBy ?? it.requestedBy };
        else next.push({ id: newId(), hasAudio: false, ...it });
      }
      live.current.tracks = next;
      return next;
    });
  }, []);

  const move = (id: string, delta: number) => {
    const o = [...order];
    const i = o.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < (currentId ? 1 : 0) || j >= o.length) return;
    [o[i], o[j]] = [o[j], o[i]];
    applyOrder(tracks, o, brief.phase, currentId);
  };
  const remove = (id: string) => {
    files.current.delete(id);
    const next = tracks.filter((t) => t.id !== id);
    setTracks(next);
    applyOrder(next, order.filter((x) => x !== id), brief.phase, currentId);
  };
  const toggleShort = (id: string) => {
    const s = new Set(hints.current.shortPlay ?? []);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    hints.current = { ...hints.current, shortPlay: [...s] };
    applyOrder(tracks, order, brief.phase, currentId);
  };

  /* ── Transport ────────────────────────────────────────────────────── */

  const start = async () => {
    const first = byId(order[0]);
    if (!first) return;
    try {
      const engine = await ensureEngine();
      await engine.start(first);
    } catch (e) {
      setNotice(`Could not start playback: ${e instanceof Error ? e.message : "unknown error"}`);
    }
  };
  const stop = () => engineRef.current?.stopAll();
  const toggleRecord = async () => {
    const engine = await ensureEngine();
    if (!engine.recording) {
      engine.startRecording();
      setRecording(true);
      return;
    }
    const blob = await engine.stopRecording();
    setRecording(false);
    if (!blob) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `dj-set-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.webm`;
    a.click();
  };

  /* ── Party room ───────────────────────────────────────────────────── */

  const openRoom = async () => {
    try {
      const made = await postJson<{ room: RoomState; hostKey: string }>("/api/dj/room", { name: brief.description.slice(0, 40) });
      hostKey.current = made.hostKey;
      setRoom(made.room);
      setQr(await QRCode.toDataURL(`${window.location.origin}/dj/join/${made.room.code}`, { margin: 1, width: 360, color: { dark: "#0b0b0d", light: "#f4f1ea" } }));
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not open the room.");
    }
  };

  const roomCode = room?.code;
  useEffect(() => {
    if (!roomCode) return;
    const t = setInterval(async () => {
      try {
        const res = await fetch(`/api/dj/room/${roomCode}`);
        if (res.ok) setRoom((await res.json()).room);
      } catch {
        /* next poll */
      }
    }, 4000);
    return () => clearInterval(t);
  }, [roomCode]);

  // Publish what is playing and what is coming, so phones can show it.
  const upNextKey = order.slice(0, 4).join(",");
  useEffect(() => {
    if (!roomCode || !hostKey.current) return;
    const cur = currentId ? byId(currentId) : null;
    const upcoming = order.filter((id) => id !== currentId).slice(0, 3).map((id) => byId(id)).filter((t): t is Track => Boolean(t));
    void postJson(`/api/dj/room/${roomCode}`, {
      hostKey: hostKey.current,
      nowPlaying: cur ? { title: cur.title, artist: cur.artist, art: cur.art } : null,
      upNext: upcoming.map((t) => ({ title: t.title, artist: t.artist })),
    }, "PATCH").catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomCode, currentId, upNextKey]);

  const answer = useCallback(
    async (req: GuestRequest) => {
      const { tracks: all, played: done, brief: b, room: r, order: o } = live.current;
      const match = all.find((t) => (req.spotifyUri && t.spotifyUri === req.spotifyUri) || sameSong(t, req));
      const mixable = Boolean(match?.hasAudio && match.analysis);
      let status: GuestRequest["status"] = mixable ? "accepted" : "later";
      let reply = mixable ? "Good shout. Working it in." : "Nice pick. Lining it up, give me a few songs.";
      let meta: TrackMeta | undefined;
      if (match && done.includes(match.id)) {
        status = "declined";
        reply = "Already played that one tonight!";
      } else if (brain?.configured && brain.host) {
        try {
          const v = await postJson<{ decision: GuestRequest["status"]; reply: string; meta: TrackMeta & { id: string } }>("/api/dj/brain", {
            action: "request",
            brief: b,
            crowd: { fire: r?.votes.fire ?? 0, skip: r?.votes.skip ?? 0, recentRequests: [] },
            request: { id: match?.id ?? req.id, title: req.title, artist: req.artist, by: req.by, hasAudio: mixable },
            nowPlaying: byId(o[0])?.title ?? null,
            upNext: o.slice(1, 9).map((id) => byId(id)).filter((t): t is Track => Boolean(t)).map(trackFacts),
            played: done.map((id) => byId(id)?.title ?? id),
          });
          status = v.decision === "accepted" && !mixable ? "later" : v.decision;
          reply = v.reply;
          const { id: _id, ...m } = v.meta;
          void _id;
          meta = m;
        } catch {
          /* keep the local answer */
        }
      }
      if (status !== "declined") {
        addWanted([{ title: match?.title ?? req.title, artist: match?.artist ?? req.artist, spotifyUri: req.spotifyUri, art: req.art, requestedBy: req.by || "a guest", meta }]);
        if (mixable && match && !o.includes(match.id)) applyOrder(live.current.tracks, [...o, match.id], b.phase, headNow());
      }
      say(`Request from ${req.by || "a guest"}: ${req.title}. ${status === "accepted" ? "In." : status === "later" ? (mixable ? "Later." : "Needs its audio file.") : "Declined."}`);
      if (hostKey.current && r) {
        void postJson(`/api/dj/room/${r.code}`, { hostKey: hostKey.current, decisions: [{ id: req.id, status, reply }] }, "PATCH").catch(() => undefined);
      }
      if (status === "accepted") void think();
    },
    [addWanted, applyOrder, brain, byId, say, think]
  );

  useEffect(() => {
    for (const req of room?.requests ?? []) {
      if (req.status !== "pending" || handled.current.has(req.id)) continue;
      handled.current.add(req.id);
      void answer(req);
    }
    // The room is not enjoying this one: rethink what comes next, once per track.
    if (room && currentId && room.votes.skip >= 3 && room.votes.skip > room.votes.fire && skipAlerted.current !== currentId) {
      skipAlerted.current = currentId;
      say("The room is skipping this one. Rethinking what comes next.");
      void think();
    }
  }, [room, currentId, answer, say, think]);

  /* ── Spotify ──────────────────────────────────────────────────────── */

  const loadPlaylists = async () => {
    try {
      const res = await fetch("/api/dj/spotify/playlists");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setPlaylists(data.playlists);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not load playlists.");
    }
  };
  const importPlaylist = async (id: string) => {
    try {
      const res = await fetch(`/api/dj/spotify/playlist?id=${id}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      addWanted((data.tracks as SpotifyTrack[]).map((t) => ({ title: t.title, artist: t.artist, spotifyUri: t.uri, art: t.art })));
      setPlaylists(null);
      say(`Imported ${data.tracks.length} songs from Spotify. Drop their audio files to make them mixable.`);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not import the playlist.");
    }
  };
  const exportPlaylist = async () => {
    try {
      const seq = [...played, ...order].map((id) => byId(id)).filter((t): t is Track => Boolean(t));
      const uris: string[] = [];
      for (const t of seq) {
        if (t.spotifyUri) {
          uris.push(t.spotifyUri);
          continue;
        }
        const res = await fetch(`/api/dj/spotify/search?q=${encodeURIComponent(`${t.title} ${t.artist}`)}`);
        const hit = res.ok ? ((await res.json()).tracks as SpotifyTrack[])[0] : undefined;
        if (hit) uris.push(hit.uri);
      }
      const made = await postJson<{ url: string }>("/api/dj/spotify/export", { name: `AI DJ: ${brief.description.slice(0, 60) || "tonight's set"}`, description: commentary, uris });
      setNotice(`Saved to Spotify: ${made.url}`);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Could not save the playlist.");
    }
  };

  const suggest = async () => {
    setThinking(true);
    try {
      const res = await postJson<{ suggestions: { title: string; artist: string; why: string }[] }>("/api/dj/brain", { action: "suggest", brief, tracks: tracks.map(trackFacts) });
      setSuggestions(res.suggestions);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "No suggestions right now.");
    } finally {
      setThinking(false);
    }
  };

  /* ── View ─────────────────────────────────────────────────────────── */

  const current = currentId ? tracks.find((t) => t.id === currentId) : undefined;
  const incoming = snap?.incoming ? tracks.find((t) => t.id === snap.incoming!.id) : undefined;
  const upcoming = useMemo(() => order.filter((id) => id !== currentId).map((id) => tracks.find((t) => t.id === id)).filter((t): t is Track => Boolean(t)), [order, tracks, currentId]);
  const wanted = tracks.filter((t) => !t.hasAudio);
  const nextTr = current ? transitions.find((t) => t.fromId === current.id) : undefined;
  const untilMix = current?.analysis && nextTr && snap?.current ? (nextTr.outAt - snap.current.position) / snap.current.rate : null;
  const trFor = (fromId: string | null, toId: string) => transitions.find((t) => t.fromId === fromId && t.toId === toId);

  return (
    <main
      className="dj"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        void addFiles(e.dataTransfer.files);
      }}
    >
      <header className="dj-top">
        <div>
          <h1>AI DJ</h1>
          <p className="dj-dim">Drop songs in. It plans the set, mixes it live and takes requests from the room.</p>
        </div>
        <div className="dj-pills">
          <span className={`dj-pill ${brain?.configured && brain.host ? "on" : ""}`}>{brain?.configured && brain.host ? "AI brain on" : brain && !brain.host ? "Host sign-in needed for AI" : "Built-in planner"}</span>
          {spotify?.configured &&
            (spotify.connected ? (
              <>
                <button className="dj-btn" onClick={loadPlaylists}>Import Spotify playlist</button>
                <button className="dj-btn" onClick={exportPlaylist} disabled={!order.length}>Save set to Spotify</button>
              </>
            ) : (
              // A full navigation on purpose: this endpoint redirects to Spotify's sign-in.
              // eslint-disable-next-line @next/next/no-html-link-for-pages
              <a className="dj-btn" href="/api/dj/spotify/login">Connect Spotify</a>
            ))}
          <button className={`dj-btn ${recording ? "rec" : ""}`} onClick={toggleRecord}>
            <Circle size={12} fill={recording ? "currentColor" : "none"} /> {recording ? "Stop and save" : "Record set"}
          </button>
        </div>
      </header>

      {notice && (
        <p className="dj-notice" role="status">
          {notice} <button onClick={() => setNotice("")} aria-label="Dismiss"><X size={14} /></button>
        </p>
      )}

      <section className="dj-deck">
        {current?.analysis ? (
          <>
            <div className="dj-now">
              <div>
                <span className="dj-eyebrow">Now playing</span>
                <h2>{current.title}</h2>
                <p className="dj-dim">{current.artist || "Unknown artist"}</p>
              </div>
              <dl className="dj-stats">
                <div><dt>BPM</dt><dd>{(current.analysis.bpm * (snap?.current?.rate ?? 1)).toFixed(1)}</dd></div>
                <div><dt>Key</dt><dd>{current.analysis.camelot} <small>{keyName(current.analysis.key, current.analysis.mode)}</small></dd></div>
                <div><dt>Energy</dt><dd>{current.analysis.energy}</dd></div>
                <div><dt>Time</dt><dd>{clock(snap?.current?.position ?? 0)} / {clock(current.analysis.duration)}</dd></div>
              </dl>
            </div>
            <Waveform analysis={current.analysis} position={snap?.current?.position ?? 0} outAt={nextTr?.outAt} />
            {incoming?.analysis && snap?.incoming && (
              <div className="dj-incoming">
                <span className="dj-eyebrow">Mixing in: {incoming.title}</span>
                <Waveform analysis={incoming.analysis} position={snap.incoming.position} height={40} />
              </div>
            )}
            <p className="dj-next">
              {snap?.transitioning
                ? `Mixing: ${nextTr ? LABEL[nextTr.type] : "transition"}`
                : nextTr && untilMix !== null
                  ? `Next: ${byId(nextTr.toId)?.title ?? ""} in ${clock(untilMix)}, ${LABEL[nextTr.type]}. ${nextTr.reason}.`
                  : "Nothing queued after this."}
            </p>
          </>
        ) : (
          <label className="dj-drop">
            <Upload size={22} />
            <strong>Drop audio files here, or choose them</strong>
            <span className="dj-dim">MP3, M4A, WAV or FLAC that you own. Files stay in this browser. Name them Artist - Title for best results.</span>
            <input type="file" accept="audio/*" multiple hidden onChange={(e) => e.target.files && void addFiles(e.target.files)} />
          </label>
        )}
        <div className="dj-transport">
          {snap?.playing ? (
            <>
              <button className="dj-btn primary" onClick={() => engineRef.current?.mixNow()} disabled={!upcoming.length || snap.transitioning}><SkipForward size={15} /> Mix to next now</button>
              <button className="dj-btn" onClick={stop}><Square size={13} /> Stop</button>
            </>
          ) : (
            <button className="dj-btn primary" onClick={start} disabled={!order.length}><Play size={15} /> Start the set</button>
          )}
          <label className="dj-btn">
            <Upload size={14} /> Add songs
            <input type="file" accept="audio/*" multiple hidden onChange={(e) => e.target.files && void addFiles(e.target.files)} />
          </label>
          <button className="dj-btn" onClick={() => void think()} disabled={thinking || !(brain?.configured && brain.host)}><Sparkles size={14} /> {thinking ? "Thinking" : "Rethink the set"}</button>
          <div className="dj-meter" aria-hidden><i style={{ width: `${Math.min(100, (snap?.level ?? 0) * 100)}%` }} /></div>
        </div>
      </section>

      <section className="dj-brief">
        <label>
          <span className="dj-eyebrow">The night</span>
          <textarea
            value={brief.description}
            onChange={(e) => setBrief({ ...brief, description: e.target.value })}
            onBlur={() => void think()}
            placeholder="House party, 30 people, mostly desi, mid twenties. Bollywood and Punjabi with house in between. No slow songs before midnight."
            rows={2}
          />
        </label>
        <div className="dj-phase" role="group" aria-label="Where the night is">
          {PHASES.map((p) => (
            <button key={p} className={brief.phase === p ? "on" : ""} onClick={() => { const b = { ...brief, phase: p }; setBrief(b); live.current.brief = b; applyOrder(tracks, null, p, currentId); void think(); }}>{p}</button>
          ))}
        </div>
      </section>

      <div className="dj-cols">
        <section className="dj-panel">
          <h3>Up next {analysing > 0 && <small>analysing {analysing}</small>}</h3>
          {!upcoming.length && <p className="dj-dim">Add at least two songs to see a plan.</p>}
          <ol className="dj-queue">
            {upcoming.map((t, i) => {
              const prev = i === 0 ? currentId : upcoming[i - 1].id;
              const tr = trFor(prev, t.id);
              const short = hints.current.shortPlay?.includes(t.id) || t.meta?.role === "filler";
              return (
                <li key={t.id}>
                  {tr && <p className="dj-tr" title={tr.reason}><b>{LABEL[tr.type]}</b> {tr.reason}</p>}
                  <div className="dj-row">
                    <div className="dj-row-main">
                      <strong>{t.title}</strong>
                      <span className="dj-dim">{t.artist}{t.requestedBy ? ` · asked for by ${t.requestedBy}` : ""}</span>
                      <span className="dj-tags">
                        <i>{t.analysis!.bpm.toFixed(0)} bpm</i>
                        <i>{t.analysis!.camelot}</i>
                        <i>energy {t.analysis!.energy}</i>
                        {t.analysis!.bpmConfidence < 0.3 && <i className="warn">loose tempo</i>}
                        {t.meta && <i>{t.meta.genre}</i>}
                        {t.meta && <i>{t.meta.role}</i>}
                      </span>
                    </div>
                    <div className="dj-row-actions">
                      <button className={short ? "on" : ""} onClick={() => toggleShort(t.id)} title="Play only the best part">short</button>
                      <button onClick={() => move(t.id, -1)} aria-label="Move up"><ArrowUp size={14} /></button>
                      <button onClick={() => move(t.id, 1)} aria-label="Move down"><ArrowDown size={14} /></button>
                      <button onClick={() => remove(t.id)} aria-label="Remove"><X size={14} /></button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
          {wanted.length > 0 && (
            <>
              <h3>Waiting for audio <small>{wanted.length}</small></h3>
              <p className="dj-dim">These came from Spotify or requests. Drop the matching file and they join the mix.</p>
              <ul className="dj-wanted">
                {wanted.slice(0, 40).map((t) => (
                  <li key={t.id}><span>{t.title} <em>{t.artist}</em>{t.requestedBy ? ` · ${t.requestedBy}` : ""}</span><button onClick={() => remove(t.id)} aria-label="Remove"><X size={13} /></button></li>
                ))}
              </ul>
            </>
          )}
        </section>

        <section className="dj-panel">
          <h3>The room</h3>
          {room ? (
            <div className="dj-room">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {qr && <img src={qr} alt={`QR code to join party ${room.code}`} width={150} height={150} />}
              <div>
                <p className="dj-code">{room.code}</p>
                <p className="dj-dim">Scan to request songs and react.</p>
                <p className="dj-votes"><Flame size={15} /> {room.votes.fire} <SkipForward size={15} /> {room.votes.skip}</p>
              </div>
            </div>
          ) : (
            <button className="dj-btn" onClick={openRoom}>Open the room for requests</button>
          )}
          {room && room.requests.length > 0 && (
            <ul className="dj-requests">
              {[...room.requests].reverse().slice(0, 12).map((r) => (
                <li key={r.id}>
                  <span><strong>{r.title}</strong> <em>{r.artist}</em> · {r.by || "guest"}</span>
                  <span className={`dj-status ${r.status}`}>{r.status}</span>
                </li>
              ))}
            </ul>
          )}

          <h3>Ideas {brain?.configured && brain.host && <button className="dj-link" onClick={suggest} disabled={thinking}>What is missing?</button>}</h3>
          {suggestions.length === 0 && <p className="dj-dim">The AI brain can look up what is working right now and suggest songs that bridge your crate.</p>}
          <ul className="dj-wanted">
            {suggestions.map((s) => (
              <li key={s.title + s.artist}>
                <span>{s.title} <em>{s.artist}</em><br /><small>{s.why}</small></span>
                <button onClick={() => { addWanted([s]); setSuggestions((cur) => cur.filter((x) => x !== s)); }}>want</button>
              </li>
            ))}
          </ul>

          <h3>DJ log</h3>
          <ul className="dj-log">{log.map((l, i) => <li key={i}>{l}</li>)}</ul>
        </section>
      </div>

      {playlists && (
        <div className="dj-modal" role="dialog" aria-label="Choose a playlist" onClick={() => setPlaylists(null)}>
          <div onClick={(e) => e.stopPropagation()}>
            <h3>Your playlists</h3>
            <ul>{playlists.map((p) => <li key={p.id}><button onClick={() => void importPlaylist(p.id)}>{p.name} <small>{p.count}</small></button></li>)}</ul>
          </div>
        </div>
      )}
    </main>
  );
}
