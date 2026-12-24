import type { AllowedTtlSeconds, SupportedImageMime } from './constants';

export type ClipKind = 'text' | 'image';

export type SyncMode = 'normal' | 'degraded' | 'manual_only';

export interface UsageSnapshot {
  readonly itemCount: number;
  readonly totalBytes: number;
  readonly maxItems: number;
  readonly maxBytes: number;
}

export interface SiteStatusSnapshot {
  readonly syncMode: SyncMode;
  readonly writesAllowed: boolean;
  readonly budgetRatio: number;
  readonly dbWarning: boolean;
  readonly dbWriteBlocked: boolean;
  readonly reason: string | null;
}

export interface LimitsConfigSnapshot {
  readonly textMaxBytes: number;
  readonly imageInputMaxBytes: number;
  readonly imageMaxPixels: number;
  readonly imageMaxLongEdge: number;
  readonly imageProcessedMaxBytes: number;
  readonly thumbMaxBytes: number;
  readonly userMaxItems: number;
  readonly userMaxBytes: number;
  readonly rateLimitPerMinute: number;
  readonly rateLimitPerDay: number;
  readonly allowedTtls: readonly AllowedTtlSeconds[];
  readonly defaultTtl: AllowedTtlSeconds;
}

export interface SessionResponse {
  readonly user: {
    readonly id: string;
    readonly email: string;
  };
  readonly csrfToken: string;
  readonly revision: number;
  readonly serverTime: number;
  readonly usage: UsageSnapshot;
  readonly siteStatus: SiteStatusSnapshot;
  readonly limits: LimitsConfigSnapshot;
}

export interface SyncResponse {
  readonly revision: number;
  readonly serverTime: number;
  readonly usage: UsageSnapshot;
  readonly siteStatus: SiteStatusSnapshot;
}

interface ClipSummaryBase {
  readonly id: string;
  readonly sortId: number;
  readonly deviceAlias: string;
  readonly payloadBytes: number;
  readonly ttlSeconds: AllowedTtlSeconds;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface TextClipSummary extends ClipSummaryBase {
  readonly kind: 'text';
  readonly mimeType: 'text/plain';
  readonly textCharCount: number;
  readonly textPreview: string;
  readonly textTruncated: boolean;
}

export interface ImageClipSummary extends ClipSummaryBase {
  readonly kind: 'image';
  readonly mimeType: SupportedImageMime;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly imageBytes: number;
  readonly thumbMimeType: SupportedImageMime;
  readonly thumbWidth: number;
  readonly thumbHeight: number;
  readonly thumbBytes: number;
}

export type ClipSummary = TextClipSummary | ImageClipSummary;

export interface TextClipDetail extends TextClipSummary {
  readonly text: string;
}

export interface ImageClipDetail extends ImageClipSummary {
  readonly imageUrl: string;
  readonly thumbUrl: string;
}

export type ClipDetail = TextClipDetail | ImageClipDetail;

export interface ClipListResponse {
  readonly items: readonly ClipSummary[];
  readonly nextCursor: string | null;
  readonly revision: number;
  readonly serverTime: number;
  readonly usage: UsageSnapshot;
  readonly siteStatus: SiteStatusSnapshot;
}

export interface CreateClipResponse {
  readonly clip: ClipSummary;
  readonly idempotentReplay: boolean;
  readonly revision: number;
  readonly serverTime: number;
  readonly usage: UsageSnapshot;
}

export interface DeleteClipResponse {
  readonly deleted: boolean;
  readonly revision: number;
  readonly serverTime: number;
  readonly usage: UsageSnapshot;
}

export interface ClearAllResponse {
  readonly deletedCount: number;
  readonly revision: number;
  readonly serverTime: number;
  readonly usage: UsageSnapshot;
}

export interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryAfterSeconds?: number;
  };
}
