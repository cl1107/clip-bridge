import { POLLING } from '../shared/constants';
import type { SyncMode, SyncResponse } from '../shared/types';

export const ACCOUNT_MARKER = 'clip-bridge:session-marker';

type TabSyncMessage =
  | { readonly type: 'leader_ping'; readonly tabId: string; readonly ts: number }
  | { readonly type: 'sync_state'; readonly tabId: string; readonly payload: SyncResponse }
  | { readonly type: 'mutated'; readonly tabId: string; readonly revision: number }
  | { readonly type: 'logout'; readonly tabId: string };

export interface SyncCoordinatorCallbacks {
  readonly onPollNeeded: () => Promise<SyncResponse | null>;
  readonly onRemoteSyncState: (payload: SyncResponse) => void;
  readonly onRemoteMutation: (revision: number) => void;
  readonly onRemoteLogout: () => void;
  readonly onVisibilityChange: (visible: boolean) => void;
}

export class TabSyncCoordinator {
  private readonly tabId = crypto.randomUUID();
  private readonly channel: BroadcastChannel | null;
  private readonly callbacks: SyncCoordinatorCallbacks;
  private syncMode: SyncMode = 'normal';
  private lastActivityMs = Date.now();
  private lastLeaderHeartbeatMs = 0;
  private leaderTabId: string | null = null;
  private pollTimer: number | null = null;
  private destroyed = false;
  private polling = false;
  private lastPollMs = Date.now();

  constructor(userId: string, callbacks: SyncCoordinatorCallbacks) {
    this.callbacks = callbacks;
    this.channel =
      typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel('clip-bridge-sync-v1:' + userId)
        : null;

    if (this.channel) {
      this.channel.onmessage = (event: MessageEvent<TabSyncMessage>) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object' || msg.tabId === this.tabId) {
          return;
        }
        switch (msg.type) {
          case 'leader_ping':
            this.leaderTabId = msg.tabId;
            this.lastLeaderHeartbeatMs = Date.now();
            break;
          case 'sync_state':
            this.lastPollMs = Date.now();
            this.leaderTabId = msg.tabId;
            this.lastLeaderHeartbeatMs = Date.now();
            this.callbacks.onRemoteSyncState(msg.payload);
            break;
          case 'mutated':
            this.callbacks.onRemoteMutation(msg.revision);
            break;
          case 'logout':
            this.callbacks.onRemoteLogout();
            break;
        }
      };
    }

    window.addEventListener('pointerdown', this.handleActivity, { passive: true });
    window.addEventListener('keydown', this.handleActivity, { passive: true });
    window.addEventListener('scroll', this.handleActivity, { passive: true });
    document.addEventListener('visibilitychange', this.handleVisibility);

    this.scheduleNextPoll();
  }

  setSyncMode(mode: SyncMode): void {
    if (this.syncMode === mode) return;
    this.syncMode = mode;
    this.scheduleNextPoll();
  }

  broadcastMutation(revision: number): void {
    this.channel?.postMessage({
      type: 'mutated',
      tabId: this.tabId,
      revision,
    } satisfies TabSyncMessage);
  }

  broadcastSyncState(payload: SyncResponse): void {
    this.channel?.postMessage({
      type: 'sync_state',
      tabId: this.tabId,
      payload,
    } satisfies TabSyncMessage);
  }

  broadcastLogout(): void {
    this.channel?.postMessage({
      type: 'logout',
      tabId: this.tabId,
    } satisfies TabSyncMessage);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    window.removeEventListener('pointerdown', this.handleActivity);
    window.removeEventListener('keydown', this.handleActivity);
    window.removeEventListener('scroll', this.handleActivity);
    document.removeEventListener('visibilitychange', this.handleVisibility);
    this.channel?.close();
  }

  private readonly handleActivity = (): void => {
    const wasIdle = Date.now() - this.lastActivityMs >= POLLING.IDLE_THRESHOLD_MS;
    this.lastActivityMs = Date.now();
    if (wasIdle && document.visibilityState === 'visible') {
      this.scheduleNextPoll();
    }
  };

  private readonly handleVisibility = (): void => {
    const visible = document.visibilityState === 'visible';
    this.callbacks.onVisibilityChange(visible);
    if (visible) {
      this.scheduleNextPoll();
    } else if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  };

  private currentIntervalMs(): number | null {
    if (document.visibilityState !== 'visible') {
      return null;
    }
    if (this.syncMode === 'manual_only') {
      return null;
    }
    const isIdle = Date.now() - this.lastActivityMs >= POLLING.IDLE_THRESHOLD_MS;
    if (this.syncMode === 'degraded') {
      return isIdle ? POLLING.WARN_IDLE_MS : POLLING.WARN_ACTIVE_MS;
    }
    return isIdle ? POLLING.IDLE_MS : POLLING.ACTIVE_MS;
  }

  private shouldThisTabPoll(intervalMs: number): boolean {
    if (!this.channel || !this.leaderTabId) {
      return true;
    }
    // If another tab polled/pinged recently within 1.5x interval, defer to that leader tab
    const staleThreshold = Math.max(intervalMs * 1.5, 22_000);
    return Date.now() - this.lastLeaderHeartbeatMs > staleThreshold;
  }

  private scheduleNextPoll(): void {
    if (this.destroyed || this.polling) return;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    const intervalMs = this.currentIntervalMs();
    if (intervalMs === null) {
      return;
    }

    // Keep the original deadline across visibility changes.
    const delay = Math.max(0, this.lastPollMs + intervalMs - Date.now());
    this.pollTimer = window.setTimeout(async () => {
      if (this.destroyed || document.visibilityState !== 'visible') {
        return;
      }

      this.lastPollMs = Date.now();
      if (this.shouldThisTabPoll(intervalMs)) {
        this.channel?.postMessage({
          type: 'leader_ping',
          tabId: this.tabId,
          ts: Date.now(),
        } satisfies TabSyncMessage);

        this.polling = true;
        try {
          const result = await this.callbacks.onPollNeeded();
          if (result && !this.destroyed) this.broadcastSyncState(result);
        } finally {
          this.polling = false;
          this.lastPollMs = Date.now();
          this.scheduleNextPoll();
        }
        return;
      }

      this.scheduleNextPoll();
    }, delay);
  }
}
