import type { AllowedTtlSeconds, SupportedImageMime } from './constants';

export type ClipKind = 'text' | 'image' | 'file';
export type UserRole = 'user' | 'super_admin';
export type UserStatus = 'active' | 'disabled';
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
  readonly fileMaxBytes: number;
  readonly fileChunkBytes: number;
  readonly filesEnabled: boolean;
  readonly userMaxItems: number;
  readonly userMaxBytes: number;
  readonly rateLimitPerMinute: number;
  readonly rateLimitPerDay: number;
  readonly allowedTtls: readonly AllowedTtlSeconds[];
  readonly defaultTtl: AllowedTtlSeconds;
  readonly maxTtl: AllowedTtlSeconds;
}

export interface SessionInfoSnapshot {
  readonly id: string;
  readonly deviceLabel: string;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly idleExpiresAt: number;
  readonly absoluteExpiresAt: number;
}

export interface SessionInitialClips {
  readonly items: readonly ClipSummary[];
  readonly nextCursor: string | null;
}

export interface SessionResponse {
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly role: UserRole;
    readonly mustChangePassword: boolean;
    readonly defaultTtlSeconds: AllowedTtlSeconds;
    readonly maxTtlSeconds: AllowedTtlSeconds;
    readonly lastLoginAt: number | null;
  };
  readonly session: SessionInfoSnapshot;
  readonly csrfToken: string;
  readonly revision: number;
  readonly serverTime: number;
  readonly usage: UsageSnapshot;
  readonly siteStatus: SiteStatusSnapshot;
  readonly limits: LimitsConfigSnapshot;
  readonly initialClips?: SessionInitialClips;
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
  readonly text?: string;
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

export interface FileClipSummary extends ClipSummaryBase {
  readonly kind: 'file';
  readonly mimeType: string;
  readonly fileName: string;
  readonly chunkCount: number;
  readonly chunkSize: number;
}

export type ClipSummary = TextClipSummary | ImageClipSummary | FileClipSummary;

export interface TextClipDetail extends TextClipSummary {
  readonly text: string;
}

export interface ImageClipDetail extends ImageClipSummary {
  readonly imageUrl: string;
  readonly thumbUrl: string;
}

export type FileClipDetail = FileClipSummary;

export type ClipDetail = TextClipDetail | ImageClipDetail | FileClipDetail;

export interface FileUploadInitResponse {
  readonly uploadId: string;
  readonly clipId: string;
  readonly chunkSize: number;
  readonly chunkCount: number;
  readonly totalBytes: number;
  readonly fileName: string;
  readonly receivedChunks: readonly number[];
  readonly status: 'pending' | 'complete';
  readonly clip?: ClipSummary;
  readonly idempotentReplay: boolean;
  readonly revision: number;
  readonly serverTime: number;
  readonly usage: UsageSnapshot;
}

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

// Admin Console DTOs (never exposes any user's clip content or password hashes)
export interface AdminUserSummary {
  readonly id: string;
  readonly email: string;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly hasPassword: boolean;
  readonly mustChangePassword: boolean;
  readonly itemCount: number;
  readonly totalBytes: number;
  readonly maxItems: number;
  readonly maxBytes: number;
  readonly defaultTtlSeconds: AllowedTtlSeconds;
  readonly maxTtlSeconds: AllowedTtlSeconds;
  readonly lastLoginAt: number | null;
  readonly createdAt: number;
  readonly activeSessionCount: number;
}

export interface AdminUserSessionItem {
  readonly id: string;
  readonly deviceLabel: string;
  readonly userAgent: string;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly idleExpiresAt: number;
  readonly absoluteExpiresAt: number;
  readonly revokedAt: number | null;
  readonly revokeReason: string | null;
  readonly isActive: boolean;
}

export interface AdminSessionResponse {
  readonly admin: {
    readonly id: string;
    readonly email: string;
    readonly hasPassword: boolean;
    readonly mustChangePassword: boolean;
    readonly lastLoginAt: number | null;
    readonly activeSessionCount: number;
  };
  readonly csrfToken: string;
  readonly serverTime: number;
}

export interface AdminOverviewResponse {
  readonly serverTime: number;
  readonly site: {
    readonly totalUsers: number;
    readonly activeUsers: number;
    readonly disabledUsers: number;
    readonly totalActiveSessions: number;
    readonly totalItems: number;
    readonly totalPayloadBytes: number;
    readonly siteMaxPayloadBytes: number;
    readonly dbBytes: number;
    readonly siteDbWarnBytes: number;
    readonly siteDbStopBytes: number;
    readonly siteStatus: SiteStatusSnapshot;
  };
  readonly users: readonly AdminUserSummary[];
}

export interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryAfterSeconds?: number;
  };
}
