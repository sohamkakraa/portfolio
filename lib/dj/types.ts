/**
 * Shared shapes for the AI DJ. Kept free of browser and server imports so the analysis worker,
 * the planner, the API routes and the tests can all use them.
 */

export type SectionKind = "intro" | "verse" | "build" | "drop" | "breakdown" | "outro";

export interface Section {
  /** Seconds from the start of the file. Always on a phrase boundary. */
  start: number;
  end: number;
  kind: SectionKind;
  /** 0..1 relative to the loudest phrase in the track. */
  energy: number;
  /** 0..1 share of energy below ~150 Hz, relative to the track's bassiest phrase. */
  bass: number;
  /** 0..1 rough likelihood that a lead vocal or melody sits in this phrase. A heuristic. */
  vocal: number;
}

export interface TrackAnalysis {
  duration: number;
  bpm: number;
  /** 0..1. Low values mean the tempo drifts or the grid could not be trusted. */
  bpmConfidence: number;
  /** Seconds of the first downbeat that starts an 8-bar phrase. */
  gridStart: number;
  /** Pitch class 0..11 where 0 = C. */
  key: number;
  mode: "major" | "minor";
  camelot: string;
  keyConfidence: number;
  /** 1..10, in the spirit of the energy ratings DJs tag tracks with. */
  energy: number;
  /** Linear RMS of the whole file, used to level tracks against each other. */
  rms: number;
  /** One value per bar, 0..1. */
  barEnergy: number[];
  sections: Section[];
  cues: {
    /** Where a normal mix-in starts playing this track. */
    mixIn: number;
    /** Where the outgoing mix should begin. */
    mixOut: number;
    /** Start of the first drop or chorus, if one was found. */
    drop: number | null;
    /** Start of the strongest phrase. */
    hook: number;
  };
  /** Coarse peak envelope for drawing, 0..1. */
  waveform: number[];
}

export type TrackRole = "warmup" | "builder" | "anthem" | "singalong" | "filler" | "closer";

/** What the language model knows about a song that the audio alone does not say. */
export interface TrackMeta {
  genre: string;
  era: string;
  vibe: string[];
  /** 0..1 how likely a general party crowd knows it. */
  familiarity: number;
  role: TrackRole;
  note: string;
}

export interface Track {
  id: string;
  title: string;
  artist: string;
  /** True when a decoded audio file is loaded for it in this browser. */
  hasAudio: boolean;
  spotifyUri?: string;
  art?: string;
  requestedBy?: string;
  analysis?: TrackAnalysis;
  meta?: TrackMeta;
}

export type TransitionType =
  | "blend"
  | "bass_swap"
  | "filter_fade"
  | "echo_out"
  | "cut"
  | "drop_swap"
  | "mashup"
  | "drum_bridge";

export const TRANSITION_TYPES: TransitionType[] = [
  "blend",
  "bass_swap",
  "filter_fade",
  "echo_out",
  "cut",
  "drop_swap",
  "mashup",
  "drum_bridge",
];

export interface Transition {
  fromId: string;
  toId: string;
  type: TransitionType;
  /** Length of the overlap in bars of the outgoing track. */
  bars: number;
  /** Seconds in the outgoing track where the transition starts. On its beat grid. */
  outAt: number;
  /** Seconds in the incoming track where it starts playing. On its beat grid. */
  inAt: number;
  /** Playback rate for the incoming track while the two overlap. 1 = untouched. */
  inRate: number;
  /** 0..1, higher is a safer mix. */
  score: number;
  reason: string;
}

export interface PartyBrief {
  /** Free text from the host: occasion, crowd, what to avoid. */
  description: string;
  /** Where the night is on its arc. */
  phase: "warmup" | "build" | "peak" | "cooldown";
}

/** What the room is telling the DJ, gathered from guests' phones. */
export interface CrowdSignal {
  fire: number;
  skip: number;
  recentRequests: string[];
}

export interface SetPlan {
  order: string[];
  transitions: Transition[];
  /** Ids the planner chose to play short, as fillers. */
  shortPlay: string[];
  commentary: string;
}

export type RequestStatus = "pending" | "accepted" | "later" | "declined" | "played";

export interface GuestRequest {
  id: string;
  title: string;
  artist: string;
  spotifyUri?: string;
  art?: string;
  by: string;
  status: RequestStatus;
  /** What the DJ tells the guest. */
  reply?: string;
  at: number;
}

export interface RoomState {
  code: string;
  name: string;
  nowPlaying: { title: string; artist: string; art?: string } | null;
  upNext: { title: string; artist: string }[];
  requests: GuestRequest[];
  /** Reactions from phones to the track that is playing now. Reset when the track changes. */
  votes: { fire: number; skip: number };
  updatedAt: number;
}
