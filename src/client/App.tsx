import { flushSync } from 'react-dom';
import { ClipFilter } from './components/ClipFilter';
import { Mark, Icon } from './components/Symbols';
import {
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  ALLOWED_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
  LIMITS,
  SESSION_POLICY,
  type AllowedTtlSeconds,
} from '../shared/constants';
import type {
  ClipDetail,
  ClipSummary,
  SessionResponse,
  SiteStatusSnapshot,
  UsageSnapshot,
} from '../shared/types';
import { ApiClientError, ClipBridgeApi, generateIdempotencyKey, type ActivityMode } from './api';
import { LazyThumb } from './components/LazyThumb';
import { LoginView } from './components/LoginView';
import { ForcedPasswordChangeView } from './components/PasswordForms';
import {
  formatBytes,
  formatRemainingTtl,
  formatTimestamp,
  formatTtlOption,
  utf8ByteLength,
} from './format';
import {
  ImageProcessError,
  convertBlobToPngForClipboard,
  processImageForUpload,
  type ProcessedImageBundle,
} from './imageProcessor';
import { detectSuspectedSecrets } from './secretGuard';
import { ACCOUNT_MARKER, TabSyncCoordinator } from './syncManager';

type FilterKind = 'all' | 'text' | 'image';

const DEVICE_ALIAS_STORAGE_KEY = 'clip-bridge:device-alias';

function readStoredDeviceAlias(): string {
  try {
    const saved = window.localStorage.getItem(DEVICE_ALIAS_STORAGE_KEY);
    if (saved && saved.trim().length > 0) {
      return saved.trim().slice(0, LIMITS.DEVICE_ALIAS_MAX_CHARS);
    }
  } catch {
    // Ignore storage access errors in restricted browsers
  }
  return '本机设备';
}

function writeStoredDeviceAlias(alias: string): void {
  try {
    window.localStorage.setItem(DEVICE_ALIAS_STORAGE_KEY, alias);
  } catch {
    // Ignore storage access errors
  }
}

function clearNonContentPreferences(): void {
  try {
    window.localStorage.removeItem(DEVICE_ALIAS_STORAGE_KEY);
    window.localStorage.removeItem(ACCOUNT_MARKER);
  } catch {
    // Ignore
  }
}

export function App() {
  const apiRef = useRef<ClipBridgeApi | null>(null);
  if (!apiRef.current) {
    apiRef.current = new ClipBridgeApi();
  }
  const api = apiRef.current;

  const [authState, setAuthState] = useState<'loading' | 'ready' | 'unauthenticated' | 'error'>('loading');
  const [authErrorMessage, setAuthErrorMessage] = useState<string>('');
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  const [siteStatus, setSiteStatus] = useState<SiteStatusSnapshot | null>(null);
  const [revision, setRevision] = useState<number>(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [serverOffsetMs, setServerOffsetMs] = useState<number>(0);
  const [offlineBanner, setOfflineBanner] = useState<string | null>(null);

  // Device alias (non-content preference only)
  const [deviceAlias, setDeviceAlias] = useState<string>(readStoredDeviceAlias);

  // Composer state
  const [draftText, setDraftText] = useState<string>('');
  const [draftIdempotencyKey, setDraftIdempotencyKey] = useState<string>(generateIdempotencyKey);
  const [ttlSeconds, setTtlSeconds] = useState<AllowedTtlSeconds>(DEFAULT_TTL_SECONDS);
  const [stagedImage, setStagedImage] = useState<ProcessedImageBundle | null>(null);
  const [imageProcessing, setImageProcessing] = useState<boolean>(false);
  const [sending, setSending] = useState<boolean>(false);
  const [composerFeedback, setComposerFeedback] = useState<{
    readonly tone: 'warn' | 'danger' | 'info';
    readonly text: string;
  } | null>(null);
  const [dragActive, setDragActive] = useState<boolean>(false);

  // Feed & filter state
  const [filterKind, setFilterKind] = useState<FilterKind>('all');
  const [items, setItems] = useState<readonly ClipSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);

  // Detail & image state
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [detailClip, setDetailClip] = useState<ClipDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState<boolean>(false);
  const [detailImageUrl, setDetailImageUrl] = useState<string | null>(null);
  const [detailImageBlob, setDetailImageBlob] = useState<Blob | null>(null);
  const [loadingDetailImage, setLoadingDetailImage] = useState<boolean>(false);
  const [detailFeedback, setDetailFeedback] = useState<{
    readonly tone: 'warn' | 'danger' | 'info';
    readonly text: string;
  } | null>(null);

  // Thumbnail object URLs (in-memory only, revoked on delete/expiry/logout)
  const [thumbUrls, setThumbUrls] = useState<Readonly<Record<string, string>>>({});
  const thumbUrlsRef = useRef<Map<string, string>>(new Map());
  const thumbInflightRef = useRef<Set<string>>(new Set());
  const detailImageUrlRef = useRef<string | null>(null);
  const stagedImageRef = useRef<ProcessedImageBundle | null>(null);

  // Privacy veil & UI modals
  const [privacyMasked, setPrivacyMasked] = useState<boolean>(false);
  const [toast, setToast] = useState<string | null>(null);
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now());

  // Self-service password change modal state
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNext, setPwNext] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwSubmitting, setPwSubmitting] = useState(false);
  const [pwError, setPwError] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const detailDialog = useRef<HTMLDialogElement>(null);
  const accountDialog = useRef<HTMLDialogElement>(null);
  const clearDialogRef = useRef<HTMLDialogElement | null>(null);
  const lightboxDialogRef = useRef<HTMLDialogElement | null>(null);
  const passwordDialogRef = useRef<HTMLDialogElement | null>(null);
  const coordinatorRef = useRef<TabSyncCoordinator | null>(null);
  const authGeneration = useRef(0);
  const offsetRef = useRef(0);
  offsetRef.current = serverOffsetMs;
  const listGeneration = useRef(0);
  const revisionRef = useRef<number>(0);
  const filterKindRef = useRef<FilterKind>('all');
  const selectedClipIdRef = useRef<string | null>(null);

  revisionRef.current = revision;
  filterKindRef.current = filterKind;
  selectedClipIdRef.current = selectedClipId;
  stagedImageRef.current = stagedImage;

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const revokeDetailImageUrl = useCallback(() => {
    if (detailImageUrlRef.current) {
      URL.revokeObjectURL(detailImageUrlRef.current);
      detailImageUrlRef.current = null;
    }
    setDetailImageUrl(null);
    setDetailImageBlob(null);
  }, []);

  const revokeAllObjectUrls = useCallback(() => {
    for (const url of thumbUrlsRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    thumbUrlsRef.current.clear();
    thumbInflightRef.current.clear();
    setThumbUrls({});

    revokeDetailImageUrl();

    if (stagedImageRef.current) {
      URL.revokeObjectURL(stagedImageRef.current.previewUrl);
      stagedImageRef.current = null;
    }
    setStagedImage(null);
  }, [revokeDetailImageUrl]);

  const wipeAllClientState = useCallback(
    (reason: string, isLogout = false) => {
      authGeneration.current++;
      listGeneration.current++;
      revokeAllObjectUrls();
      api.clearAuth();
      setSession(null);
      setUsage(null);
      setSiteStatus(null);
      setItems([]);
      setNextCursor(null);
      setSelectedClipId(null);
      setDetailClip(null);
      setDraftText('');
      setDraftIdempotencyKey(generateIdempotencyKey());
      setComposerFeedback(null);
      setDetailFeedback(null);
      setPrivacyMasked(false);
      selectedClipIdRef.current = null;
      setPwCurrent('');
      setPwNext('');
      setPwConfirm('');
      setFilterKind('all');
      setOfflineBanner(null);
      setLoadingList(false);
      setLoadingMore(false);
      if (isLogout) {
        clearNonContentPreferences();
      }
      setAuthState('unauthenticated');
      setAuthErrorMessage(reason);
    },
    [api, revokeAllObjectUrls],
  );

  const handleApiFailure = useCallback(
    (err: unknown, fallbackMessage: string): string => {
      if (err instanceof ApiClientError) {
        if (err.isAuthExpired) {
          wipeAllClientState('登录会话已失效或已被撤销，为保护数据已清空当前页面，请重新登录。');
          return err.message;
        }
        if (err.isPasswordChangeRequired) {
          setSession((prev) =>
            prev ? { ...prev, user: { ...prev.user, mustChangePassword: true } } : prev,
          );
          return err.message;
        }
        if (err.isNetworkError) {
          setOfflineBanner('当前网络不可达，正在显示离线前的记录列表。');
          return err.message;
        }
        return err.message;
      }
      return fallbackMessage;
    },
    [wipeAllClientState],
  );

  const loadClips = useCallback(
    async (kind: FilterKind, cursor?: string | null, activity: ActivityMode = 'background') => {
      const owner = authGeneration.current;
      const generation = ++listGeneration.current;
      const append = Boolean(cursor);
      if (append) {
        setLoadingMore(true);
      } else {
        setLoadingList(true);
      }

      try {
        const res = await api.listClips({
          kind,
          cursor: cursor ?? null,
          limit: LIMITS.DEFAULT_PAGE_SIZE,
          activity,
        });
        if (generation !== listGeneration.current) return false;
        setOfflineBanner(null);
        setServerOffsetMs(res.serverTime - Date.now());
        setLastSyncedAt(Date.now());
        setRevision(res.revision);
        setUsage(res.usage);
        setSiteStatus(res.siteStatus);
        coordinatorRef.current?.setSyncMode(res.siteStatus.syncMode);

        setItems((prev) => {
          const nextItems = append ? [...prev, ...res.items] : [...res.items];
          // Prune stale thumbnail URLs for items no longer present
          const activeIds = new Set(nextItems.map((item) => item.id));
          let revokedAny = false;
          for (const [id, url] of thumbUrlsRef.current.entries()) {
            if (!activeIds.has(id)) {
              URL.revokeObjectURL(url);
              thumbUrlsRef.current.delete(id);
              revokedAny = true;
            }
          }
          if (revokedAny) {
            setThumbUrls(Object.fromEntries(thumbUrlsRef.current.entries()));
          }

          // Close detail view if the selected item was deleted or expired
          if (selectedClipIdRef.current && !activeIds.has(selectedClipIdRef.current)) {
            setSelectedClipId(null);
            setDetailClip(null);
            revokeDetailImageUrl();
          }
          return nextItems;
        });
        setNextCursor(res.nextCursor);
        return true;
      } catch (err) {
        if (owner !== authGeneration.current) return false;
        const msg = handleApiFailure(err, '加载记录列表失败。');
        if (!(err instanceof ApiClientError && err.isAuthExpired)) {
          showToast(msg);
        }
        return false;
      } finally {
        if (generation === listGeneration.current) {
          setLoadingList(false);
          setLoadingMore(false);
        }
      }
    },
    [api, handleApiFailure, revokeDetailImageUrl, showToast],
  );

  const openClipDetail = useCallback(
    async (clip: ClipSummary) => {
      selectedClipIdRef.current = clip.id;
      setSelectedClipId(clip.id);
      setDetailClip(null);
      setDetailFeedback(null);
      setLoadingDetail(true);
      revokeDetailImageUrl();

      try {
        const { clip: full, serverTime } = await api.getClipDetail(clip.id);
        if (selectedClipIdRef.current !== clip.id) return;
        setServerOffsetMs(serverTime - Date.now());
        setDetailClip(full);
        setLoadingDetail(false);

        if (full.kind === 'image') {
          setLoadingDetailImage(true);
          try {
            const blob = await api.fetchClipBlob(full.id, 'image');
            // Guard against rapid selection change while image was downloading
            if (selectedClipIdRef.current !== full.id) {
              return;
            }
            const url = URL.createObjectURL(blob);
            detailImageUrlRef.current = url;
            setDetailImageUrl(url);
            setDetailImageBlob(blob);
          } catch (imgErr) {
            const msg = handleApiFailure(imgErr, '加载大图失败。');
            setDetailFeedback({ tone: 'danger', text: msg });
          } finally {
            setLoadingDetailImage(false);
          }
        }
      } catch (err) {
        setLoadingDetail(false);
        if (err instanceof ApiClientError && err.status === 404) {
          setSelectedClipId(null);
          setDetailClip(null);
          setItems((prev) => prev.filter((item) => item.id !== clip.id));
          showToast('该记录已过期或已被其他设备删除。');
          return;
        }
        const msg = handleApiFailure(err, '获取记录详情失败。');
        setDetailFeedback({ tone: 'danger', text: msg });
      }
    },
    [api, handleApiFailure, revokeDetailImageUrl, showToast],
  );

  const requestThumbnail = useCallback(
    async (clipId: string) => {
      if (thumbUrlsRef.current.has(clipId) || thumbInflightRef.current.has(clipId)) {
        return;
      }
      const owner = authGeneration.current;
      thumbInflightRef.current.add(clipId);
      try {
        const blob = await api.fetchClipBlob(clipId, 'thumb');
        if (owner !== authGeneration.current) return;
        const url = URL.createObjectURL(blob);
        thumbUrlsRef.current.set(clipId, url);
        setThumbUrls((prev) => ({ ...prev, [clipId]: url }));
      } catch (err) {
        if (owner !== authGeneration.current) return;
        if (err instanceof ApiClientError && err.status === 404) {
          setItems((prev) => prev.filter((item) => item.id !== clipId));
        } else {
          handleApiFailure(err, '加载缩略图失败。');
        }
      } finally {
        thumbInflightRef.current.delete(clipId);
      }
    },
    [api, handleApiFailure],
  );

  const pruneLocallyExpired = useCallback(
    (effectiveServerNow: number) => {
      setItems((prev) => {
        const kept = prev.filter((item) => item.expiresAt > effectiveServerNow);
        if (kept.length === prev.length) return prev;
        const keptIds = new Set(kept.map((item) => item.id));
        for (const [id, url] of thumbUrlsRef.current.entries()) {
          if (!keptIds.has(id)) {
            URL.revokeObjectURL(url);
            thumbUrlsRef.current.delete(id);
          }
        }
        setThumbUrls(Object.fromEntries(thumbUrlsRef.current.entries()));
        if (selectedClipIdRef.current && !keptIds.has(selectedClipIdRef.current)) {
          selectedClipIdRef.current = null;
          setSelectedClipId(null);
          setDetailClip(null);
          revokeDetailImageUrl();
        }
        return kept;
      });
    },
    [revokeDetailImageUrl],
  );

  const runSyncCheck = useCallback(async () => {
    const owner = authGeneration.current;
    const started = Date.now();
    try {
      const syncRes = await api.getSync();
      if (owner !== authGeneration.current || syncRes.revision < revisionRef.current) return null;
      setOfflineBanner(null);
      setServerOffsetMs(syncRes.serverTime - started);
      setLastSyncedAt(Date.now());
      setUsage(syncRes.usage);
      setSiteStatus(syncRes.siteStatus);
      coordinatorRef.current?.setSyncMode(syncRes.siteStatus.syncMode);
      pruneLocallyExpired(syncRes.serverTime);

      if (syncRes.revision > revisionRef.current) {
        if (!(await loadClips(filterKindRef.current))) return null;
      }
      return syncRes;
    } catch (err) {
      if (owner === authGeneration.current) handleApiFailure(err, '同步状态失败。');
      return null;
    }
  }, [api, handleApiFailure, loadClips, pruneLocallyExpired]);

  const applyAuthenticatedSession = useCallback(
    async (sess: SessionResponse) => {
      try {
        const prevMarker = window.localStorage.getItem(ACCOUNT_MARKER);
        if (prevMarker && prevMarker !== sess.user.id) {
          clearNonContentPreferences();
          setDeviceAlias(sess.session.deviceLabel || '本机设备');
        }
        window.localStorage.setItem(ACCOUNT_MARKER, sess.user.id);
      } catch {
        // Ignore storage errors
      }

      authGeneration.current++;
      setPrivacyMasked(document.hidden);
      setSession(sess);
      setUsage(sess.usage);
      setSiteStatus(sess.siteStatus);
      setRevision(sess.revision);
      setTtlSeconds(sess.user.defaultTtlSeconds);
      setServerOffsetMs(sess.serverTime - Date.now());
      setLastSyncedAt(Date.now());
      setAuthErrorMessage('');
      setAuthState('ready');
      if (!sess.user.mustChangePassword) {
        await loadClips('all', null, 'background');
      }
    },
    [loadClips],
  );

  // Initial session bootstrap
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const sess = await api.getSession();
        if (!active) return;
        await applyAuthenticatedSession(sess);
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiClientError && err.isAuthExpired) {
          setAuthState('unauthenticated');
          setAuthErrorMessage('');
        } else {
          setAuthState('error');
          setAuthErrorMessage(
            err instanceof Error ? err.message : '无法连接服务，请稍后重试。',
          );
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [api, applyAuthenticatedSession]);

  // Set up multi-tab coordinator & visibility privacy veil when authenticated
  useEffect(() => {
    if (authState !== 'ready' || !session || session.user.mustChangePassword) return;

    const owner = authGeneration.current;
    const current = session.session;
    let idleDeadline = current.idleExpiresAt;
    let inspecting = false;
    let pendingRevision = 0;
    let active = true;
    const expire = () => wipeAllClientState('登录会话已失效，请重新登录。');

    const checkLocalState = () => {
      if (!active || owner !== authGeneration.current) return;
      const now = Date.now();
      const serverNow = now + offsetRef.current;
      if (serverNow >= current.absoluteExpiresAt) return expire();
      setNowTickMs(now);
      pruneLocallyExpired(serverNow);
      if (serverNow < idleDeadline) {
        setPrivacyMasked(document.hidden);
        return;
      }
      // Only the cached sliding deadline can be stale after real activity.
      // Never show expired content while checking that exceptional case.
      setPrivacyMasked(true);
      if (inspecting || document.hidden) return;
      inspecting = true;
      void api.inspectSession().then(fresh => {
        if (!active || owner !== authGeneration.current) return;
        if (fresh.session.id !== current.id || fresh.user.id !== session.user.id ||
            fresh.session.idleExpiresAt <= serverNow || fresh.user.mustChangePassword) {
          expire();
          return;
        }
        idleDeadline = fresh.session.idleExpiresAt;
        inspecting = false;
        checkLocalState();
      }).catch(() => {
        if (active && owner === authGeneration.current) expire();
      });
    };

    const checkAccount = () => {
      try {
        const marker = localStorage.getItem(ACCOUNT_MARKER);
        if (marker && marker !== session.user.id) {
          wipeAllClientState('登录账号已切换，请重新登录。');
          return false;
        }
      } catch {
        // Storage is optional. The server also checks X-Clip-User.
      }
      return true;
    };
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === window.localStorage && (event.key === ACCOUNT_MARKER || event.key === null)) {
        if (!event.newValue) expire();
        else checkAccount();
      }
    };
    window.addEventListener('storage', onStorage);
    const timer = window.setInterval(checkLocalState, 1000);
    checkLocalState();

    const coordinator = new TabSyncCoordinator(session.user.id, {
      onPollNeeded: () => runSyncCheck(),
      onRemoteSyncState: (payload) => {
        if (owner !== authGeneration.current || payload.revision < revisionRef.current) return;
        if (document.hidden) {
          pendingRevision = Math.max(pendingRevision, payload.revision);
          return;
        }
        setOfflineBanner(null);
        // A delayed broadcast is not a reliable clock sample.
        setLastSyncedAt(Date.now());
        setUsage(payload.usage);
        setSiteStatus(payload.siteStatus);
        coordinator.setSyncMode(payload.siteStatus.syncMode);
        pruneLocallyExpired(payload.serverTime);
        if (payload.revision !== revisionRef.current) {
          void loadClips(filterKindRef.current);
        }
      },
      onRemoteMutation: (remoteRevision) => {
        if (owner !== authGeneration.current) return;
        if (document.hidden) pendingRevision = Math.max(pendingRevision, remoteRevision);
        else if (remoteRevision > revisionRef.current) {
          void loadClips(filterKindRef.current);
        }
      },
      onRemoteLogout: () => {
        if (owner !== authGeneration.current) return;
        wipeAllClientState('您已在其他标签页退出登录，当前页面已自动清空。');
      },
      onVisibilityChange: (visible) => {
        flushSync(() => {
          if (!visible) setPrivacyMasked(true);
          else if (checkAccount()) checkLocalState();
        });
        if (visible && owner === authGeneration.current && pendingRevision > revisionRef.current) {
          pendingRevision = 0;
          void loadClips(filterKindRef.current);
        }
      },
    });

    coordinator.setSyncMode(session.siteStatus.syncMode);
    coordinatorRef.current = coordinator;

    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('storage', onStorage);
      coordinator.destroy();
      coordinatorRef.current = null;
    };
  }, [api, authState, loadClips, pruneLocallyExpired, runSyncCheck, session, wipeAllClientState]);

  // Revoke all object URLs on unmount
  useEffect(() => {
    return () => {
      revokeAllObjectUrls();
    };
  }, [revokeAllObjectUrls]);

  // Composer handlers
  const handleDeviceAliasChange = (event: ChangeEvent<HTMLInputElement>) => {
    const val = event.target.value.slice(0, LIMITS.DEVICE_ALIAS_MAX_CHARS);
    setDeviceAlias(val);
    writeStoredDeviceAlias(val.trim() || '本机设备');
  };

  const clearStagedImage = useCallback(() => {
    if (stagedImageRef.current) {
      URL.revokeObjectURL(stagedImageRef.current.previewUrl);
      stagedImageRef.current = null;
    }
    setStagedImage(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, []);

  const stageImageFile = useCallback(
    async (file: Blob) => {
      setComposerFeedback(null);
      setImageProcessing(true);
      clearStagedImage();
      try {
        const owner = authGeneration.current;
        const bundle = await processImageForUpload(file);
        if (owner !== authGeneration.current) {
          URL.revokeObjectURL(bundle.previewUrl);
          return;
        }
        setStagedImage(bundle);
        setDraftIdempotencyKey(generateIdempotencyKey());
      } catch (err) {
        const msg =
          err instanceof ImageProcessError
            ? err.message
            : '图片处理失败，请确认文件为静态 PNG、JPEG 或 WebP 格式。';
        setComposerFeedback({ tone: 'danger', text: msg });
      } finally {
        setImageProcessing(false);
      }
    },
    [clearStagedImage],
  );

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    if (files.length > 1) {
      setComposerFeedback({ tone: 'warn', text: '每次仅支持发送一张图片，请单独选择。' });
      event.target.value = '';
      return;
    }
    const file = files[0];
    if (file) {
      void stageImageFile(file);
    }
  };

  const handlePasteInTextarea = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = event.clipboardData;
    if (!dt) return;
    const imageFiles: File[] = [];
    for (const item of Array.from(dt.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 1) {
      event.preventDefault();
      setComposerFeedback({ tone: 'warn', text: '一次仅支持粘贴一张图片。' });
      return;
    }
    if (imageFiles.length === 1 && imageFiles[0]) {
      event.preventDefault();
      void stageImageFile(imageFiles[0]);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    if (files.length > 1) {
      setComposerFeedback({ tone: 'warn', text: '一次仅支持拖放一张静态图片。' });
      return;
    }
    const file = files[0];
    if (file) {
      void stageImageFile(file);
    }
  };

  const handleManualPasteButton = async () => {
    setComposerFeedback(null);
    if (!navigator.clipboard) {
      setComposerFeedback({
        tone: 'warn',
        text: '当前浏览器不支持剪贴板 API，请点击输入框后按 Ctrl/Cmd + V 手动粘贴。',
      });
      return;
    }

    try {
      if (typeof navigator.clipboard.read === 'function') {
        const clipItems = await navigator.clipboard.read();
        for (const clipItem of clipItems) {
          const imgType = clipItem.types.find(
            (t) => t === 'image/png' || t === 'image/jpeg' || t === 'image/webp',
          );
          if (imgType) {
            const blob = await clipItem.getType(imgType);
            await stageImageFile(blob);
            return;
          }
          if (clipItem.types.includes('text/plain')) {
            const textBlob = await clipItem.getType('text/plain');
            const text = await textBlob.text();
            setDraftText((prev) => (prev ? `${prev}\n${text}` : text));
            setDraftIdempotencyKey(generateIdempotencyKey());
            return;
          }
        }
      }
      const text = await navigator.clipboard.readText();
      if (text) {
        setDraftText((prev) => (prev ? `${prev}\n${text}` : text));
        setDraftIdempotencyKey(generateIdempotencyKey());
      } else {
        setComposerFeedback({ tone: 'info', text: '系统剪贴板当前为空或没有可读取的文本/图片。' });
      }
    } catch {
      setComposerFeedback({
        tone: 'warn',
        text: '浏览器或设备策略拒绝了剪贴板读取权限，请直接聚焦输入框并按 Ctrl/Cmd + V 粘贴。',
      });
    }
  };

  const textByteCount = useMemo(() => utf8ByteLength(draftText), [draftText]);
  const suspectedSecrets = useMemo(() => detectSuspectedSecrets(draftText), [draftText]);

  const handleSend = async () => {
    if (sending || imageProcessing) return;
    setComposerFeedback(null);

    if (siteStatus && !siteStatus.writesAllowed) {
      setComposerFeedback({
        tone: 'danger',
        text: siteStatus.reason ?? '站点容量已达保护上限，当前暂停新增，请清理旧记录。',
      });
      return;
    }

    const effectiveAlias = deviceAlias.trim() || '本机设备';

    if (stagedImage) {
      setSending(true);
      try {
        const res = await api.createImageClip({
          bundle: stagedImage,
          deviceAlias: effectiveAlias,
          ttlSeconds,
          idempotencyKey: draftIdempotencyKey,
        });
        clearStagedImage();
        setDraftIdempotencyKey(generateIdempotencyKey());
        setRevision(res.revision);
        setUsage(res.usage);
        setServerOffsetMs(res.serverTime - Date.now());
        setLastSyncedAt(Date.now());
        coordinatorRef.current?.broadcastMutation(res.revision);
        await loadClips(filterKind);
        showToast(res.idempotentReplay ? '已确认该图片此前发送成功' : '图片已加密发送');
      } catch (err) {
        const msg = handleApiFailure(err, '发送图片失败，已保留当前预览。');
        setComposerFeedback({ tone: 'danger', text: msg });
      } finally {
        setSending(false);
      }
      return;
    }

    if (draftText.trim().length === 0) {
      setComposerFeedback({ tone: 'warn', text: '不能发送空白文本，请输入内容或选择图片。' });
      return;
    }

    if (textByteCount > LIMITS.TEXT_MAX_BYTES) {
      setComposerFeedback({
        tone: 'danger',
        text: `文本大小已超过 64 KiB 上限（当前 ${formatBytes(textByteCount)}），请删减后再发送。`,
      });
      return;
    }

    if (suspectedSecrets.length > 0) {
      const labels = suspectedSecrets.map((s) => s.label).join('、');
      setComposerFeedback({
        tone: 'danger',
        text: `已在本地拦截发送：检测到疑似凭据（${labels}）。请勿通过个人剪贴板传输密码、密钥或令牌。`,
      });
      return;
    }

    setSending(true);
    try {
      const res = await api.createTextClip({
        text: draftText,
        deviceAlias: effectiveAlias,
        ttlSeconds,
        idempotencyKey: draftIdempotencyKey,
      });
      setDraftText('');
      setDraftIdempotencyKey(generateIdempotencyKey());
      setRevision(res.revision);
      setUsage(res.usage);
      setServerOffsetMs(res.serverTime - Date.now());
      setLastSyncedAt(Date.now());
      coordinatorRef.current?.broadcastMutation(res.revision);
      await loadClips(filterKind);
      showToast(res.idempotentReplay ? '已确认该文本此前发送成功' : '文本已加密发送');
    } catch (err) {
      // Keep draftText and draftIdempotencyKey intact on failure so retries are idempotent!
      const msg = handleApiFailure(err, '发送文本失败，草稿已保留。');
      setComposerFeedback({ tone: 'danger', text: msg });
    } finally {
      setSending(false);
    }
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleSend();
    }
  };

  const handleFilterChange = (nextKind: FilterKind) => {
    setFilterKind(nextKind);
    void loadClips(nextKind, null, 'interactive');
  };

  const [copied, setCopied] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copyFromList = async (clip: ClipSummary) => {
    if (clip.kind === 'text' && !clip.textTruncated) {
      await handleCopyText(clip.textPreview, clip.id);
      return;
    }
    try {
      // Start the clipboard write during the click, while user activation is still valid.
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        showToast('请打开详情手动复制或下载。');
        return;
      }
      const type = clip.kind === 'image' ? 'image/png' : 'text/plain';
      const payload = clip.kind === 'image'
        ? api.fetchClipBlob(clip.id, 'image').then(convertBlobToPngForClipboard)
        : api.getClipDetail(clip.id).then(({ clip: full }) => {
            if (full.kind !== 'text') throw new Error();
            return new Blob([full.text], { type });
          });
      // Observe API failures even if clipboard permission is denied first.
      const guarded = payload.catch((err) => {
        handleApiFailure(err, '加载内容失败。');
        throw err;
      });
      await Promise.all([
        guarded,
        navigator.clipboard.write([new ClipboardItem({ [type]: guarded })]),
      ]);
      setCopied({ id: clip.id });
    } catch (err) {
      showToast(err instanceof ApiClientError ? err.message : '复制失败，请打开详情手动复制或下载。');
    }
  };

  const handleCopyText = async (text: string, id?: string) => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('浏览器未开放剪贴板写入接口');
      }
      await navigator.clipboard.writeText(text);
      if (id) setCopied({ id });
      else showToast('已复制文本到剪贴板');
    } catch (err) {
      const reason = err instanceof Error ? err.message : '浏览器或设备策略限制';
      if (!selectedClipId) {
        showToast('复制失败，请打开详情选中文字复制。');
        return;
      }
      setDetailFeedback({
        tone: 'warn',
        text: `自动复制失败（${reason}），您可以手动选中下方纯文本内容进行复制。`,
      });
    }
  };

  const handleCopyImage = async () => {
    if (!detailImageBlob) return;
    setDetailFeedback(null);
    if (
      !navigator.clipboard ||
      typeof navigator.clipboard.write !== 'function' ||
      typeof ClipboardItem === 'undefined'
    ) {
      setDetailFeedback({
        tone: 'warn',
        text: '当前浏览器不支持复制图片到系统剪贴板，预览已保留，您可使用「下载图片」保存。',
      });
      return;
    }

    try {
      const pngBlob = await convertBlobToPngForClipboard(detailImageBlob);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      showToast('已复制图片到剪贴板');
    } catch (err) {
      const reason = err instanceof Error ? err.message : '浏览器或设备策略拒绝写入图片';
      setDetailFeedback({
        tone: 'warn',
        text: `复制图片失败（${reason}），预览已保留，您可点击「下载图片」保存。`,
      });
    }
  };

  const handleDownloadImage = () => {
    if (!detailClip || detailClip.kind !== 'image') return;
    const ext =
      detailClip.mimeType === 'image/png'
        ? 'png'
        : detailClip.mimeType === 'image/jpeg'
          ? 'jpg'
          : 'webp';
    const anchor = document.createElement('a');
    anchor.href = detailImageUrl ?? `/api/v1/clips/${encodeURIComponent(detailClip.id)}/image?download=1`;
    anchor.download = `${detailClip.id}.${ext}`;
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };

  const handleDeleteClip = async (clipId: string) => {
    if (!window.confirm('从所有设备的剪贴板中删除这条记录？删除后无法恢复。')) return;
    try {
      const res = await api.deleteClip(clipId);
      setRevision(res.revision);
      setUsage(res.usage);
      setServerOffsetMs(res.serverTime - Date.now());
      setLastSyncedAt(Date.now());
      coordinatorRef.current?.broadcastMutation(res.revision);

      const cachedThumb = thumbUrlsRef.current.get(clipId);
      if (cachedThumb) {
        URL.revokeObjectURL(cachedThumb);
        thumbUrlsRef.current.delete(clipId);
        setThumbUrls(Object.fromEntries(thumbUrlsRef.current.entries()));
      }
      setItems((prev) => prev.filter((item) => item.id !== clipId));
      if (selectedClipIdRef.current === clipId) {
        setSelectedClipId(null);
        setDetailClip(null);
        revokeDetailImageUrl();
      }
      showToast('记录已删除');
    } catch (err) {
      const msg = handleApiFailure(err, '删除记录失败。');
      showToast(msg);
    }
  };

  const handleConfirmClearAll = async () => {
    clearDialogRef.current?.close();
    try {
      const res = await api.clearAllClips();
      revokeAllObjectUrls();
      setItems([]);
      setNextCursor(null);
      setSelectedClipId(null);
      setDetailClip(null);
      setRevision(res.revision);
      setUsage(res.usage);
      setServerOffsetMs(res.serverTime - Date.now());
      setLastSyncedAt(Date.now());
      coordinatorRef.current?.broadcastMutation(res.revision);
      showToast(`已清空全部 ${res.deletedCount} 条记录`);
    } catch (err) {
      const msg = handleApiFailure(err, '清空全部记录失败。');
      showToast(msg);
    }
  };

  const handleLogout = async () => {
    coordinatorRef.current?.broadcastLogout();
    try {
      await api.logout();
    } catch {
      // Proceed to clear local state regardless
    }
    wipeAllClientState('您已退出登录，当前页面的内容、缩略图和草稿均已清除。', true);
  };

  const handleSelfChangePassword = async (event: FormEvent) => {
    event.preventDefault();
    if (pwSubmitting) return;
    setPwError('');
    if (pwNext.length < SESSION_POLICY.PASSWORD_MIN_LENGTH) {
      setPwError(`新密码长度至少需要 ${SESSION_POLICY.PASSWORD_MIN_LENGTH} 位。`);
      return;
    }
    if (pwNext !== pwConfirm) {
      setPwError('两次输入的新密码不一致。');
      return;
    }
    setPwSubmitting(true);
    try {
      const updated = await api.changePassword({ currentPassword: pwCurrent, newPassword: pwNext });
      setPwCurrent('');
      setPwNext('');
      setPwConfirm('');
      passwordDialogRef.current?.close();
      await applyAuthenticatedSession(updated);
      showToast('密码已修改，其他设备会话已自动失效');
    } catch (err) {
      setPwError(err instanceof ApiClientError ? err.message : '修改密码失败，请重试。');
    } finally {
      setPwSubmitting(false);
    }
  };

  useLayoutEffect(() => {
    const dialog = detailDialog.current;
    if (selectedClipId) {
      dialog?.showModal();
    } else {
      lightboxDialogRef.current?.close();
      dialog?.close();
    }
  }, [selectedClipId]);

  function closeDetail() {
    selectedClipIdRef.current = null;
    setSelectedClipId(null);
    setDetailClip(null);
    revokeDetailImageUrl();
  }

  // Loading / Auth Gates
  if (authState === 'loading') {
    return (
      <main className="gate-screen">
        <section className="gate-card">
          <div className="brand-group">
            <Mark />
            <div>
              <h1 className="brand-title">Clip Bridge</h1>
              <p className="brand-subtitle">正在校验当前登录会话…</p>
            </div>
          </div>
        </section>
      </main>
    );
  }

  if (authState === 'unauthenticated') {
    return (
      <LoginView
        api={api}
        initialNotice={authErrorMessage}
        defaultDeviceAlias={deviceAlias}
        onDeviceAliasChange={(alias) => {
          setDeviceAlias(alias);
          writeStoredDeviceAlias(alias);
        }}
        onLoggedIn={(sess) => void applyAuthenticatedSession(sess)}
      />
    );
  }

  if (authState === 'error' || !session) {
    return (
      <main className="gate-screen">
        <section className="gate-card" role="alert">
          <div className="brand-group">
            <Mark />
            <div>
              <h1 className="brand-title">Clip Bridge · 个人双向剪贴板</h1>
              <p className="brand-subtitle">服务暂时不可用或尚未完成安全配置</p>
            </div>
          </div>
          <div className="banner banner-danger">
            <span>{authErrorMessage || '无法连接服务，请稍后重试。'}</span>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => window.location.reload()}
            >
              重新加载
            </button>
            <a href="/admin" className="btn">
              管理员入口
            </a>
          </div>
        </section>
      </main>
    );
  }

  if (session.user.mustChangePassword) {
    return (
      <ForcedPasswordChangeView
        api={api}
        email={session.user.email}
        onPasswordChanged={(updated) => void applyAuthenticatedSession(updated)}
        onLogout={handleLogout}
      />
    );
  }

  const effectiveServerNow = nowTickMs + serverOffsetMs;
  const usageBytesRatio = usage && usage.maxBytes > 0 ? usage.totalBytes / usage.maxBytes : 0;
  const usageCountRatio = usage && usage.maxItems > 0 ? usage.itemCount / usage.maxItems : 0;
  const usageMaxRatio = Math.min(1, Math.max(usageBytesRatio, usageCountRatio));
  const quotaFillClass =
    usageMaxRatio >= 0.9 ? 'quota-fill danger' : usageMaxRatio >= 0.7 ? 'quota-fill warn' : 'quota-fill';
  const normalizedOwnAlias = deviceAlias.trim() || '本机设备';

  return (
    <div className={privacyMasked ? 'app-shell masked' : 'app-shell'}>
      {/* Header */}
      <header className="topbar">
        <div className="brand-group">
          <Mark />
          <div>
            <h1 className="brand-title">Clip Bridge</h1>
            <p className="brand-subtitle">双向剪贴板</p>
          </div>
        </div>

        <div className="account-controls">
          {session.user.role === 'super_admin' && (
            <a href="/admin" className="btn btn-sm" data-testid="header-admin-link">管理后台</a>
          )}
          <button aria-label={`账号与设备：${session.user.email}`} className="btn account-btn" onClick={() => accountDialog.current?.showModal()}>
            <Icon name="user" /><span data-testid="account-email">{session.user.email}</span><Icon name="down" />
          </button>
        </div>
      </header>
      <dialog className="app-dialog" ref={accountDialog} aria-label="账号与设备">
        <h2>{session.user.email}</h2>
        <div className="auth-form">
          <label className="device-alias-box">
            <span className="device-alias-label">本机别名</span>
            <input
              type="text"
              className="form-input"
              value={deviceAlias}
              maxLength={LIMITS.DEVICE_ALIAS_MAX_CHARS}
              onChange={handleDeviceAliasChange}
              aria-label="本机设备别名"
              placeholder="如 MacBook"
            />
          </label>

          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              accountDialog.current?.close();
              setPwError('');
              passwordDialogRef.current?.showModal();
            }}
          >
            修改密码
          </button>

          <button type="button" className="btn btn-sm" onClick={() => void handleLogout()}>
            退出登录
          </button>
          <button className="btn" onClick={() => accountDialog.current?.close()}>关闭</button>
        </div>
      </dialog>

      {/* Site quota / offline banners */}
      {siteStatus?.reason && (
        <div
          className={`banner ${siteStatus.writesAllowed ? 'banner-warn' : 'banner-danger'}`}
          role="status"
        >
          <span>{siteStatus.reason}</span>
        </div>
      )}

      {offlineBanner && (
        <div className="banner banner-warn" role="status">
          <span>
            {offlineBanner}
            {lastSyncedAt ? `（上次同步：${formatTimestamp(lastSyncedAt)}）` : ''}
          </span>
        </div>
      )}

      <div className="page-heading">
        <h2>我的剪贴板</h2>
        <div className="sync">
          <span className={offlineBanner ? 'offline' : ''}>
            {offlineBanner ? '离线 · 上次同步 ' : '上次同步 '}{lastSyncedAt ? formatTimestamp(lastSyncedAt) : '—'}
            {siteStatus?.syncMode === 'manual_only'
              ? '（手动模式）'
              : siteStatus?.syncMode === 'degraded'
                ? '（低频同步）'
                : ''}
          </span>

          <button
            type="button"
            className="btn btn-sm"
            disabled={loadingList}
            onClick={() => void loadClips(filterKind, null, 'interactive')}
          >
            <Icon name="sync" />{loadingList ? '刷新中…' : '刷新'}
          </button>
        </div>
      </div>
      <div className="desk">
        <div className="writer">
          <section
            className={`composer-card ${dragActive ? 'drag-active' : ''}`}
            aria-label="发送内容"
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
          >
            <div className="composer-notice-row">
              <span className="visibility-tag"><Icon name="shield" /> 仅同账号可见，请勿发送敏感信息</span>
              <span className={`byte-counter ${textByteCount > LIMITS.TEXT_MAX_BYTES ? 'over' : ''}`}>
                {formatBytes(textByteCount)} / 64 KiB
              </span>
            </div>

            {stagedImage ? (
              <div className="staged-image-card" data-testid="staged-image-card">
                <img
                  src={stagedImage.previewUrl}
                  alt="待发送图片压缩预览"
                  className="staged-image-thumb"
                />
                <div className="staged-image-meta">
                  <div className="staged-meta-lines">
                    <span>
                      尺寸：<strong>{stagedImage.imageWidth} × {stagedImage.imageHeight}</strong>
                    </span>
                    <span>
                      压缩后：<strong>{formatBytes(stagedImage.imageBytes)}</strong>（原图{' '}
                      {formatBytes(stagedImage.originalBytes)}）
                    </span>
                    <span>缩略图：{formatBytes(stagedImage.thumbBytes)}</span>
                    <span>格式：{stagedImage.imageMime.replace('image/', '').toUpperCase()}（已移除 EXIF）</span>
                  </div>
                  <div className="staged-warning">
                    请核对截图内容不含密码、令牌或受控信息；确认后发送，该账号下的所有登录设备可见。
                  </div>
                  <div>
                    <button type="button" className="btn btn-sm" onClick={clearStagedImage}>
                      取消图片
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <textarea
                className="composer-textarea"
                data-testid="composer-textarea"
                autoFocus={window.matchMedia('(pointer: fine)').matches}
                aria-label="发送内容"
                placeholder="粘贴文本、代码或截图，也可以拖入图片…"
                value={draftText}
                onChange={(e) => {
                  setDraftText(e.target.value);
                  setDraftIdempotencyKey(generateIdempotencyKey());
                  if (composerFeedback) setComposerFeedback(null);
                }}
                onPaste={handlePasteInTextarea}
                onKeyDown={handleTextareaKeyDown}
                disabled={sending || imageProcessing}
              />
            )}

            {suspectedSecrets.length > 0 && !stagedImage && (
              <div className="banner banner-danger" role="alert" data-testid="secret-block-alert">
                <span>
                  本地安全拦截：检测到疑似凭据（{suspectedSecrets.map((s) => s.label).join('、')}
                  ），已阻止发送。
                </span>
              </div>
            )}

            {composerFeedback && (
              <div className={`banner banner-${composerFeedback.tone}`} role="alert">
                <span>{composerFeedback.text}</span>
              </div>
            )}

          </section>
          <div className="composer-actions">
            <div className="composer-left-tools">
              <button
                type="button"
                className="btn btn-sm"
                disabled={sending || imageProcessing}
                onClick={() => void handleManualPasteButton()}
              >
                <Icon name="paste" />粘贴
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={sending || imageProcessing}
                onClick={() => fileInputRef.current?.click()}
              >
                <Icon name="image" />{imageProcessing ? '处理中' : '图片'}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden-file-input"
                onChange={handleFileInputChange}
              />
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                <Icon name="time" />
                <select
                  className="ttl-select"
                  aria-label="内容留存时长"
                  value={ttlSeconds}
                  onChange={(e) => setTtlSeconds(Number(e.target.value) as AllowedTtlSeconds)}
                >
                  {(session.limits.allowedTtls.length > 0
                    ? session.limits.allowedTtls
                    : ALLOWED_TTL_SECONDS
                  ).map((sec) => (
                    <option key={sec} value={sec}>
                      {formatTtlOption(sec)}
                      后过期
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="composer-right-tools">
              <span className="shortcut-hint">{/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl'} + Enter</span>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="send-button"
                disabled={
                  sending ||
                  imageProcessing ||
                  (siteStatus ? !siteStatus.writesAllowed : false) ||
                  (!stagedImage &&
                    (draftText.trim().length === 0 ||
                      textByteCount > LIMITS.TEXT_MAX_BYTES ||
                      suspectedSecrets.length > 0))
                }
                onClick={() => void handleSend()}
              >
                <Icon name="send" />{sending ? '发送中…' : stagedImage ? '确认发送图片' : '发送'}
              </button>
            </div>
          </div>
        </div>
        <div className="history">
          {copied && <span role="status" className="sr-only">已复制到剪贴板</span>}
          {toast && !selectedClipId && (
            <div className="toast-pill" role="status" aria-live="polite" data-testid="toast">{toast}</div>
          )}

          <section className="toolbar-bar" aria-label="记录筛选与同步状态">
            <h2 className="recent">最近记录</h2>
            <ClipFilter value={filterKind} onChange={handleFilterChange} />
            {usage && (
              <div className="quota-meter" data-testid="usage-meter">
                <span>
                  已用 {usage.itemCount}/{usage.maxItems} 条 · {formatBytes(usage.totalBytes)}/
                  {formatBytes(usage.maxBytes)}
                </span>
                <div className="quota-track" aria-hidden="true">
                  <div
                    className={quotaFillClass}
                    style={{ width: `${Math.round(usageMaxRatio * 100)}%` }}
                  />
                </div>
              </div>
            )}
            <div className="status-cluster">
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={items.length === 0}
                onClick={() => clearDialogRef.current?.showModal()}
              >
                <Icon name="trash" />清空全部
              </button>
            </div>
          </section>

          <main className="workspace-grid">
            <section className="feed-column" aria-label="剪贴板记录列表" data-testid="clip-feed">
              {items.length === 0 && loadingList && <p className="empty-feed-card" role="status">正在同步记录…</p>}
              {items.length === 0 && !loadingList ? (
                <div className="empty-feed-card">
                  <Icon name="layers" />
                  <h3>当前筛选下暂无记录</h3>
                  <p>{filterKind === 'all' ? '粘贴并发送内容，即可在其他设备上查看。' : '试试切换到「全部」查看其他记录。'}</p>
                </div>
              ) : (
                items.map((clip) => {
                  const isLocal = clip.deviceAlias === normalizedOwnAlias;
                  const kind = clip.kind === 'image' ? 'image'
                    : /^https?:\/\/\S+$/i.test(clip.textPreview.trim()) ? 'link'
                    : /^(?:select\b|const |let |var |function |import |from |def |class |[\[{<])|=>|[;{}]\s*$/im.test(clip.textPreview.trim()) ? 'code'
                    : 'text';
                  const isCopied = copied?.id === clip.id;
                  const isSelected = clip.id === selectedClipId;
                  return (
                    <article
                      key={clip.id}
                      className={`clip-card ${isSelected ? 'selected' : ''}`}
                      data-testid={`clip-item-${clip.id}`}
                    >
                      <div className={`clip-type ${kind}`}>
                        {clip.kind === 'image' ? (
                          <LazyThumb clipId={clip.id} width={clip.imageWidth} height={clip.imageHeight}
                            masked={privacyMasked} cachedUrl={thumbUrls[clip.id]} onRequestThumb={requestThumbnail} />
                        ) : <Icon name={kind} />}
                      </div>
                      <button className="clip-open" onClick={() => void openClipDetail(clip)}>
                        <span className={kind === 'code' ? 'clip-text-preview multiline' : 'clip-text-preview'}>
                          {clip.kind === 'text'
                            ? clip.textPreview + (clip.textTruncated ? '…' : '')
                            : `${clip.mimeType.slice(6).toUpperCase()} 图片 · ${clip.imageWidth} × ${clip.imageHeight} px`}
                        </span>
                        <span className="clip-meta">
                          <span>{isLocal ? '本机' : clip.deviceAlias}</span>
                          <span>{formatTimestamp(clip.createdAt)}</span>
                          <span className="size">{formatBytes(clip.payloadBytes)}</span>
                          <span className={clip.expiresAt - effectiveServerNow < 600000 ? 'urgent' : ''}>
                            <Icon name="time" />{formatRemainingTtl(clip.expiresAt, effectiveServerNow)}
                          </span>
                        </span>
                      </button>
                      <div className="clip-actions">
                        <button
                          type="button"
                          className={`btn quick-copy ${isCopied ? 'copied' : ''}`}
                          aria-label={clip.kind === 'text' ? '复制文本' : '复制图片'}
                          onClick={() => void copyFromList(clip)}
                        >
                          <Icon name={isCopied ? 'check' : 'copy'} /><span>{isCopied ? '已复制' : '复制'}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger quick-delete"
                          aria-label={clip.kind === 'text' ? '删除文本' : '删除图片'}
                          onClick={() => void handleDeleteClip(clip.id)}
                        >
                          <Icon name="trash" /><span>删除</span>
                        </button>
                      </div>
                    </article>
                  );
                })
              )}

              {nextCursor && (
                <button
                  type="button"
                  className="btn"
                  disabled={loadingMore}
                  onClick={() => void loadClips(filterKind, nextCursor, 'interactive')}
                >
                  {loadingMore ? '正在加载更多…' : '加载更多记录'}
                </button>
              )}
            </section>

            <dialog className="app-dialog detail-panel" ref={detailDialog}
              aria-label="记录详情" data-testid="detail-panel"
              onCancel={closeDetail}>
              <button className="btn mobile-back-btn" onClick={closeDetail}>
                返回列表
              </button>
              {loadingDetail ? (
                <p>正在加载详情…</p>
              ) : !detailClip ? (
                <div className="detail-empty">{detailFeedback?.text ?? '记录不存在或已过期。'}</div>
              ) : (
                <>
                  <div className="detail-header">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className={`badge ${
                            detailClip.deviceAlias === normalizedOwnAlias
                              ? 'badge-local'
                              : 'badge-remote'
                          }`}
                        >
                          {detailClip.deviceAlias === normalizedOwnAlias
                            ? `本机（${detailClip.deviceAlias}）`
                            : `来自 ${detailClip.deviceAlias}`}
                        </span>
                        <span className="badge badge-kind">
                          {detailClip.kind === 'text' ? '纯文本' : '静态图片'}
                        </span>
                      </div>
                      <div className="detail-meta-row">
                        <span>发送于 {formatTimestamp(detailClip.createdAt)}</span>
                        <span>{formatRemainingTtl(detailClip.expiresAt, effectiveServerNow)}</span>
                        <span>总计 {formatBytes(detailClip.payloadBytes)}</span>
                        {detailClip.kind === 'image' && (
                          <span>
                            {detailClip.imageWidth} × {detailClip.imageHeight} px
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="detail-actions">
                      {detailClip.kind === 'text' ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleCopyText(detailClip.text)}
                        >
                          一键复制
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={!detailImageUrl}
                            onClick={() => lightboxDialogRef.current?.showModal()}
                          >
                            放大查看
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={!detailImageBlob}
                            onClick={() => void handleCopyImage()}
                          >
                            复制图片
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={!detailImageUrl}
                            onClick={handleDownloadImage}
                          >
                            下载图片
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => void handleDeleteClip(detailClip.id)}
                      >
                        删除
                      </button>
                    </div>
                  </div>

                  {detailFeedback && (
                    <div className={`banner banner-${detailFeedback.tone}`} role="alert">
                      <span>{detailFeedback.text}</span>
                    </div>
                  )}

                  {detailClip.kind === 'text' ? (
                    <pre className="detail-text-body" data-testid="detail-text-body">
                      {detailClip.text}
                    </pre>
                  ) : (
                    <div className="detail-image-stage">
                      {loadingDetailImage ? (
                        <span style={{ color: 'var(--ink-muted)' }}>正在解密加载大图…</span>
                      ) : detailImageUrl ? (
                        <img
                          src={detailImageUrl}
                          alt={`图片详情 ${detailClip.imageWidth}×${detailClip.imageHeight}`}
                          className="detail-image-full"
                          data-testid="detail-image-full"
                          onClick={() => lightboxDialogRef.current?.showModal()}
                        />
                      ) : (
                        <span style={{ color: 'var(--ink-muted)' }}>图片暂不可用</span>
                      )}
                    </div>
                  )}
                </>
              )}
              {toast && <div className="banner banner-info" role="status">{toast}</div>}
            </dialog>
          </main>
        </div>
      </div>

      {privacyMasked && (
        <div className="privacy-veil" role="status" data-testid="privacy-veil">预览已遮蔽</div>
      )}

      {/* Native Self-Service Change Password Dialog */}
      <dialog ref={passwordDialogRef} className="app-dialog" aria-labelledby="change-pw-dialog-title">
        <h2 id="change-pw-dialog-title" style={{ margin: '0 0 8px', fontSize: 16 }}>
          修改个人密码
        </h2>
        <p style={{ margin: '0 0 12px', fontSize: 12.5, color: 'var(--ink-secondary)' }}>
          修改密码后会保留您的现有剪贴板记录，同时立即撤销其他设备的登录会话。
        </p>
        {pwError && (
          <div className="banner banner-danger" style={{ marginBottom: 10 }} role="alert">
            <span>{pwError}</span>
          </div>
        )}
        <form className="auth-form" onSubmit={(e) => void handleSelfChangePassword(e)}>
          <label className="form-field">
            <span className="form-label">当前密码</span>
            <input
              type="password"
              className="form-input"
              autoComplete="current-password"
              required
              value={pwCurrent}
              onChange={(e) => setPwCurrent(e.target.value)}
            />
          </label>
          <label className="form-field">
            <span className="form-label">新密码（至少 12 位）</span>
            <input
              type="password"
              className="form-input"
              autoComplete="new-password"
              required
              minLength={SESSION_POLICY.PASSWORD_MIN_LENGTH}
              value={pwNext}
              onChange={(e) => setPwNext(e.target.value)}
            />
          </label>
          <label className="form-field">
            <span className="form-label">确认新密码</span>
            <input
              type="password"
              className="form-input"
              autoComplete="new-password"
              required
              minLength={SESSION_POLICY.PASSWORD_MIN_LENGTH}
              value={pwConfirm}
              onChange={(e) => setPwConfirm(e.target.value)}
            />
          </label>
          <div className="dialog-actions">
            <button
              type="button"
              className="btn"
              onClick={() => passwordDialogRef.current?.close()}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={pwSubmitting}>
              {pwSubmitting ? '保存中…' : '确认修改'}
            </button>
          </div>
        </form>
      </dialog>

      {/* Native Confirm Dialog for Clear All */}
      <dialog ref={clearDialogRef} className="app-dialog" aria-labelledby="clear-dialog-title">
        <h2 id="clear-dialog-title" style={{ margin: '0 0 8px', fontSize: 16 }}>
          确认清空全部记录？
        </h2>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)' }}>
          将立即删除您空间内的全部文本和图片（所有登录设备下次同步后均会移除）。已复制到本地或已下载的副本无法远程擦除。
        </p>
        <div className="dialog-actions">
          <button
            type="button"
            className="btn"
            onClick={() => clearDialogRef.current?.close()}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-danger-solid"
            data-testid="confirm-clear-all-btn"
            onClick={() => void handleConfirmClearAll()}
          >
            确认清空全部
          </button>
        </div>
      </dialog>

      {/* Native Lightbox Dialog for Image Zoom */}
      <dialog
        ref={lightboxDialogRef}
        className="lightbox-dialog"
        aria-label="大图预览"
        onClick={(e) => {
          if (e.target === lightboxDialogRef.current) {
            lightboxDialogRef.current?.close();
          }
        }}
      >
        <div className="lightbox-toolbar">
          <span>
            {detailClip?.kind === 'image'
              ? `${detailClip.imageWidth} × ${detailClip.imageHeight} px · ${formatBytes(detailClip.imageBytes)}`
              : '图片预览'}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => lightboxDialogRef.current?.close()}
          >
            关闭 (Esc)
          </button>
        </div>
        {detailImageUrl && <img src={detailImageUrl} alt="放大预览" className="lightbox-img" />}
      </dialog>

    </div>
  );
}
