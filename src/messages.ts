// Message shapes shared by the content script and the background worker.

// "I'm reading paragraph `id`, this far through it (0 = top, 1 = bottom)."
export interface PositionMessage {
  type: "position";
  id: string;
  fraction: number;
}

// "Are you there?" The worker asks a tab's content script, which answers
// true. No answer means the tab is running a copy of the script left over
// from before the extension was reloaded, which can't talk to it anymore.
export interface PingMessage {
  type: "ping";
}

// "Where is the reader?" A tab that just loaded asks the worker, which asks
// the partner tab. The answer is a PositionMessage, or null if the partner
// has no current paragraph yet.
export interface WhereMessage {
  type: "where";
}
