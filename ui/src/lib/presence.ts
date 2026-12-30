import type { AudienceKind } from "../api/types.ts";

/**
 * Cross-window presence, so a private Desk in another window stays quiet
 * while a `group` / `shared_screen` Desk is on screen (T10 made physical:
 * nobody in the room should see a private notification pop up).
 */
export interface PresenceBeacon {
  windowId: string;
  deskId: string;
  audienceKind: AudienceKind;
  visible: boolean;
  focused: boolean;
  at: number;
}

export const PRESENCE_TTL_MS = 12_000;

export function isAudienceDesk(kind: AudienceKind | undefined): boolean {
  return kind === "group" || kind === "shared_screen";
}

/**
 * Whether this window may raise a system notification right now.
 * Suppressed when: this desk is itself an audience desk; or any other live
 * window is showing an audience desk (visible or focused).
 */
export function mayNotify(self: { audienceKind: AudienceKind }, peers: PresenceBeacon[], now: number): boolean {
  if (isAudienceDesk(self.audienceKind)) return false;
  for (const p of peers) {
    if (now - p.at > PRESENCE_TTL_MS) continue;
    if (isAudienceDesk(p.audienceKind) && (p.visible || p.focused)) return false;
  }
  return true;
}

export class PresenceBus {
  private readonly channel: BroadcastChannel | null;
  private readonly peers = new Map<string, PresenceBeacon>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private self: PresenceBeacon;

  constructor(self: Omit<PresenceBeacon, "at">) {
    this.self = { ...self, at: Date.now() };
    this.channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("ithaca-presence") : null;
    if (this.channel) {
      this.channel.onmessage = (e: MessageEvent) => {
        const b = e.data as PresenceBeacon | { bye: string };
        if ("bye" in b) this.peers.delete(b.bye);
        else if (b && b.windowId && b.windowId !== this.self.windowId) this.peers.set(b.windowId, b);
      };
    }
  }

  start(): void {
    this.announce();
    this.timer = setInterval(() => this.announce(), PRESENCE_TTL_MS / 3);
  }

  update(patch: Partial<Omit<PresenceBeacon, "windowId" | "at">>): void {
    this.self = { ...this.self, ...patch };
    this.announce();
  }

  announce(): void {
    this.self = { ...this.self, at: Date.now() };
    this.channel?.postMessage(this.self);
  }

  canNotify(): boolean {
    return mayNotify(this.self, [...this.peers.values()], Date.now());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.channel?.postMessage({ bye: this.self.windowId });
    this.channel?.close();
  }
}
