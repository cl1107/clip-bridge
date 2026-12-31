import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { flushSync } from 'react-dom';
import { ClipFilter, type FilterKind } from './components/ClipFilter';
import { Popconfirm } from './components/Popconfirm';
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
  LIMITS,
  SESSION_POLICY,
} from '../shared/constants';
import type {
  ClipDetail,
  ClipListResponse,
  ClipSummary,
  ImageClipDetail,
  SessionResponse,
  SiteStatusSnapshot,
  TextClipDetail,
  TextClipSummary,
  UsageSnapshot,
} from '../shared/types';
import { ApiClientError, ClipBridgeApi, generateIdempotencyKey, type ActivityMode } from './api';
import { LazyThumb } from './components/LazyThumb';
import { LoginView } from './components/LoginView';
import { ForcedPasswordChangeView } from './components/PasswordForms';
import { useDialogLightDismiss } from './dialogDismiss';
import {
  formatBytes,
  formatTimestamp,
  utf8ByteLength,
} from './format';
import type { ProcessedImageBundle } from './imageProcessor';
import { clipQueryKeys } from './queryClient';
import { detectSuspectedSecrets } from './secretGuard';
import { ACCOUNT_MARKER, TabSyncCoordinator } from './syncManager';


const EMPTY_ITEMS: readonly ClipSummary[] = [];
const DEVICE_ALIAS_STORAGE_KEY = 'clip-bridge:device-alias';
const SUPPORTS_FIELD_SIZING =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

let imageProcessorModulePromise: Promise<typeof import('./imageProcessor')> | null = null;
function loadImageProcessor() {
  if (!imageProcessorModulePromise) {
    imageProcessorModulePromise = import('./imageProcessor');
  }
  return imageProcessorModulePromise;
}

function resolveInlineText(clip: TextClipSummary): string | null {
  if (typeof clip.text === 'string') return clip.text;
  if (!clip.textTruncated) return clip.textPreview;
  return null;
}

function flattenPages(pages: readonly ClipListResponse[] | undefined): readonly ClipSummary[] {
  if (!pages || pages.length === 0) return EMPTY_ITEMS;
  const seen = new Set<string>();
  const merged: ClipSummary[] = [];
  for (const page of pages) {
    for (const item of page.items) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
  }
  return merged;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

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
  const queryClient = useQueryClient();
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
  const [stagedImage, setStagedImage] = useState<ProcessedImageBundle | null>(null);
  const [stagedFile, setStagedFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [downloadingMap, setDownloadingMap] = useState<Readonly<Record<string, string>>>({});
  const [imageProcessing, setImageProcessing] = useState<boolean>(false);
  const [sending, setSending] = useState<boolean>(false);
  const [composerFeedback, setComposerFeedback] = useState<{
    readonly tone: 'warn' | 'danger' | 'info';
    readonly text: string;
  } | null>(null);
  const [dragActive, setDragActive] = useState<boolean>(false);

  // Feed & filter state
  const [filterKind, setFilterKind] = useState<FilterKind>('all');
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());

  // Detail & image state
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [selectedClipSummary, setSelectedClipSummary] = useState<ClipSummary | null>(null);
  const [detailImageUrl, setDetailImageUrl] = useState<string | null>(null);
  const [detailFeedback, setDetailFeedback] = useState<{
    readonly tone: 'warn' | 'danger' | 'info';
    readonly text: string;
  } | null>(null);

  // Thumbnail object URLs (in-memory only, revoked on delete/expiry/logout)
  const [thumbUrls, setThumbUrls] = useState<Readonly<Record<string, string>>>({});
  const thumbUrlsRef = useRef<Map<string, string>>(new Map());
  const thumbInflightRef = useRef<Set<string>>(new Set());
  const stagedImageRef = useRef<ProcessedImageBundle | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const activeUploadIdRef = useRef<string | null>(null);
  const downloadAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const downloadObjectUrlsRef = useRef<Map<string, number>>(new Map());

  // Privacy veil & UI modals
  const [privacyMasked, setPrivacyMasked] = useState<boolean>(false);
  const [toast, setToast] = useState<string | null>(null);

  // Self-service password change modal state
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNext, setPwNext] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwSubmitting, setPwSubmitting] = useState(false);
  const [pwError, setPwError] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const genericFileInputRef = useRef<HTMLInputElement | null>(null);
  const detailDialog = useRef<HTMLDialogElement>(null);
  const accountDialog = useRef<HTMLDialogElement>(null);
  const clearDialogRef = useRef<HTMLDialogElement | null>(null);
  const lightboxDialogRef = useRef<HTMLDialogElement | null>(null);
  const passwordDialogRef = useRef<HTMLDialogElement | null>(null);
  const detailDialogDismissProps = useDialogLightDismiss(detailDialog);
  const accountDialogDismissProps = useDialogLightDismiss(accountDialog);
  const clearDialogDismissProps = useDialogLightDismiss(clearDialogRef);
  const lightboxDialogDismissProps = useDialogLightDismiss(lightboxDialogRef);

  const coordinatorRef = useRef<TabSyncCoordinator | null>(null);
  const authGeneration = useRef(0);
  const offsetRef = useRef(0);
  offsetRef.current = serverOffsetMs;
  const revisionRef = useRef<number>(0);
  const filterKindRef = useRef<FilterKind>('all');
  const selectedClipIdRef = useRef<string | null>(null);
  const userId = session?.user.id ?? '';
  const userIdRef = useRef<string>('');
  const nextListActivityRef = useRef<ActivityMode>('background');
  const nextPageActivityRef = useRef<ActivityMode>('background');
  const isAuthenticatedWorkspace =
    authState === 'ready' && Boolean(session) && !session?.user.mustChangePassword;

  revisionRef.current = revision;
  filterKindRef.current = filterKind;
  selectedClipIdRef.current = selectedClipId;
  stagedImageRef.current = stagedImage;
  userIdRef.current = userId;

  const showToast = useCallback((message: string) => {
    setToast(message);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const revokeAllObjectUrls = useCallback(() => {
    for (const url of thumbUrlsRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    thumbUrlsRef.current.clear();
    thumbInflightRef.current.clear();
    setThumbUrls({});

    for (const [url, timerId] of downloadObjectUrlsRef.current.entries()) {
      window.clearTimeout(timerId);
      URL.revokeObjectURL(url);
    }
    downloadObjectUrlsRef.current.clear();

    if (stagedImageRef.current) {
      URL.revokeObjectURL(stagedImageRef.current.previewUrl);
      stagedImageRef.current = null;
    }
    setStagedImage(null);
  }, []);

  const closeDetail = useCallback(() => {
    selectedClipIdRef.current = null;
    setSelectedClipId(null);
    setSelectedClipSummary(null);
    setDetailFeedback(null);
  }, []);

  const wipeAllClientState = useCallback(
    (reason: string, isLogout = false) => {
      authGeneration.current++;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      activeUploadIdRef.current = null;
      for (const controller of downloadAbortsRef.current.values()) {
        controller.abort();
      }
      downloadAbortsRef.current.clear();
      revokeAllObjectUrls();
      queryClient.clear();
      api.clearAuth();
      setSession(null);
      setUsage(null);
      setSiteStatus(null);
      setSelectedClipId(null);
      setSelectedClipSummary(null);
      setDetailImageUrl(null);
      setDraftText('');
      setDraftIdempotencyKey(generateIdempotencyKey());
      setStagedFile(null);
      setUploadProgress(null);
      setDownloadingMap({});
      if (genericFileInputRef.current) {
        genericFileInputRef.current.value = '';
      }
      setComposerFeedback(null);
      setDetailFeedback(null);
      setPrivacyMasked(false);
      selectedClipIdRef.current = null;
      setPwCurrent('');
      setPwNext('');
      setPwConfirm('');
      setFilterKind('all');
      setOfflineBanner(null);
      if (isLogout) {
        clearNonContentPreferences();
      }
      setAuthState('unauthenticated');
      setAuthErrorMessage(reason);
    },
    [api, queryClient, revokeAllObjectUrls],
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

  const removeClipFromCache = useCallback(
    (clipId: string) => {
      const uid = userIdRef.current;
      if (uid) {
        queryClient.setQueriesData<InfiniteData<ClipListResponse, string | null>>(
          { queryKey: clipQueryKeys.lists(uid) },
          (old) => {
            if (!old) return old;
            let changed = false;
            const pages = old.pages.map((page) => {
              const kept = page.items.filter((item) => item.id !== clipId);
              if (kept.length !== page.items.length) changed = true;
              return kept.length === page.items.length ? page : { ...page, items: kept };
            });
            return changed ? { ...old, pages } : old;
          },
        );
        queryClient.removeQueries({ queryKey: clipQueryKeys.detail(uid, clipId), exact: true });
        queryClient.removeQueries({ queryKey: clipQueryKeys.image(uid, clipId), exact: true });
        queryClient.removeQueries({ queryKey: clipQueryKeys.thumb(uid, clipId), exact: true });
      }
      const cachedThumb = thumbUrlsRef.current.get(clipId);
      if (cachedThumb) {
        URL.revokeObjectURL(cachedThumb);
        thumbUrlsRef.current.delete(clipId);
        setThumbUrls(Object.fromEntries(thumbUrlsRef.current.entries()));
      }
    },
    [queryClient],
  );

  const seedInlineTextDetails = useCallback(
    (uid: string, list: readonly ClipSummary[], serverTime: number) => {
      for (const item of list) {
        if (item.kind !== 'text') continue;
        const fullText = resolveInlineText(item);
        if (fullText !== null) {
          const detail: TextClipDetail = { ...item, text: fullText };
          queryClient.setQueryData(clipQueryKeys.detail(uid, item.id), {
            clip: detail,
            serverTime,
          });
        }
      }
    },
    [queryClient],
  );

  const prependClipToCache = useCallback(
    (
      uid: string,
      clip: ClipSummary,
      meta: {
        readonly revision: number;
        readonly serverTime: number;
        readonly usage: UsageSnapshot;
      },
    ) => {
      const targets: FilterKind[] = ['all', clip.kind];
      for (const kind of targets) {
        queryClient.setQueryData<InfiniteData<ClipListResponse, string | null>>(
          clipQueryKeys.list(uid, kind),
          (old) => {
            if (!old || old.pages.length === 0) return old;
            const pages = old.pages.map((page, index) => {
              const deduped = page.items.filter((item) => item.id !== clip.id);
              if (index === 0) {
                return {
                  ...page,
                  items: [clip, ...deduped],
                  revision: meta.revision,
                  serverTime: meta.serverTime,
                  usage: meta.usage,
                };
              }
              return deduped.length === page.items.length ? page : { ...page, items: deduped };
            });
            return { ...old, pages };
          },
        );
      }
    },
    [queryClient],
  );

  const fetchClipsPage = useCallback(
    async (kind: FilterKind, pageParam: string | null) => {
      const owner = authGeneration.current;
      const activity =
        pageParam === null ? nextListActivityRef.current : nextPageActivityRef.current;
      if (pageParam === null) {
        nextListActivityRef.current = 'background';
      } else {
        nextPageActivityRef.current = 'background';
      }

      try {
        const res = await api.listClips({
          kind,
          cursor: pageParam,
          limit: LIMITS.DEFAULT_PAGE_SIZE,
          activity,
        });
        if (owner === authGeneration.current) {
          setOfflineBanner(null);
          setServerOffsetMs(res.serverTime - Date.now());
          setLastSyncedAt(Date.now());
          setRevision(res.revision);
          setUsage(res.usage);
          setSiteStatus(res.siteStatus);
          coordinatorRef.current?.setSyncMode(res.siteStatus.syncMode);
          if (userIdRef.current) {
            seedInlineTextDetails(userIdRef.current, res.items, res.serverTime);
          }
        }
        return res;
      } catch (err) {
        if (owner === authGeneration.current) {
          const msg = handleApiFailure(err, '加载记录列表失败。');
          if (!(err instanceof ApiClientError && err.isAuthExpired)) {
            showToast(msg);
          }
        }
        throw err;
      }
    },
    [api, handleApiFailure, seedInlineTextDetails, showToast],
  );

  const allClipsQuery = useInfiniteQuery({
    queryKey: clipQueryKeys.list(userId, 'all'),
    enabled: isAuthenticatedWorkspace,
    initialPageParam: null as string | null,
    staleTime: 60_000,
    queryFn: ({ pageParam }) => fetchClipsPage('all', pageParam),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });

  // Only query filtered tabs from server when 'all' is paginated; otherwise filter locally in 0ms!
  const needsFilteredFetch = filterKind !== 'all' && Boolean(allClipsQuery.hasNextPage);

  const filteredClipsQuery = useInfiniteQuery({
    queryKey: clipQueryKeys.list(userId, filterKind),
    enabled: isAuthenticatedWorkspace && needsFilteredFetch,
    initialPageParam: null as string | null,
    staleTime: 60_000,
    queryFn: ({ pageParam }) => fetchClipsPage(filterKind, pageParam),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    placeholderData: (previousData) => {
      if (previousData) return previousData;
      if (filterKind !== 'all' && allClipsQuery.data) {
        return {
          ...allClipsQuery.data,
          pages: allClipsQuery.data.pages.map((page) => ({
            ...page,
            items: page.items.filter((item) => item.kind === filterKind),
            nextCursor: null,
          })),
        };
      }
      return undefined;
    },
  });

  const allItems = useMemo(() => flattenPages(allClipsQuery.data?.pages), [allClipsQuery.data]);
  const filteredItems = useMemo(
    () => flattenPages(filteredClipsQuery.data?.pages),
    [filteredClipsQuery.data],
  );
  const items = useMemo(() => {
    if (filterKind === 'all') return allItems;
    if (!needsFilteredFetch) {
      return allItems.filter((item) => item.kind === filterKind);
    }
    return filteredItems;
  }, [allItems, filterKind, filteredItems, needsFilteredFetch]);

  const activeListQuery = needsFilteredFetch ? filteredClipsQuery : allClipsQuery;
  const loadingList =
    activeListQuery.isPending || (activeListQuery.isFetching && !activeListQuery.isFetchingNextPage);
  const loadingMore = activeListQuery.isFetchingNextPage;
  const hasMore = Boolean(activeListQuery.hasNextPage);

  // Prune stale thumbnails and close detail if the selected clip disappeared from the active list
  useEffect(() => {
    if (!activeListQuery.data || activeListQuery.isPlaceholderData) return;
    const activeIds = new Set(items.map((item) => item.id));
    if (selectedClipIdRef.current && !activeIds.has(selectedClipIdRef.current)) {
      closeDetail();
    }
    if (!allClipsQuery.isPlaceholderData && allClipsQuery.data) {
      const allIds = new Set(allItems.map((item) => item.id));
      let revokedAny = false;
      for (const [id, url] of thumbUrlsRef.current.entries()) {
        if (!allIds.has(id)) {
          URL.revokeObjectURL(url);
          thumbUrlsRef.current.delete(id);
          revokedAny = true;
        }
      }
      if (revokedAny) {
        setThumbUrls(Object.fromEntries(thumbUrlsRef.current.entries()));
      }
    }
  }, [
    activeListQuery.data,
    activeListQuery.isPlaceholderData,
    allClipsQuery.data,
    allClipsQuery.isPlaceholderData,
    allItems,
    closeDetail,
    items,
  ]);

  const refreshClips = useCallback(
    async (activity: ActivityMode = 'background') => {
      const uid = userIdRef.current;
      if (!uid) return false;
      nextListActivityRef.current = activity;
      try {
        await queryClient.invalidateQueries({
          queryKey: clipQueryKeys.lists(uid),
          refetchType: 'active',
        });
        return true;
      } catch {
        return false;
      }
    },
    [queryClient],
  );

  const openClipDetail = useCallback((clip: ClipSummary) => {
    selectedClipIdRef.current = clip.id;
    setSelectedClipId(clip.id);
    setSelectedClipSummary(clip);
    setDetailFeedback(null);
  }, []);

  const prefetchClipDetail = useCallback(
    (clip: ClipSummary) => {
      if (!userId || clip.kind !== 'text' || resolveInlineText(clip) !== null) return;
      void queryClient.prefetchQuery({
        queryKey: clipQueryKeys.detail(userId, clip.id),
        queryFn: () => api.getClipDetail(clip.id, 'background'),
        staleTime: Infinity,
      });
    },
    [api, queryClient, userId],
  );

  const selectedDetailInitialData = useMemo((): { readonly clip: ClipDetail; readonly serverTime: number } | undefined => {
    if (!selectedClipSummary) return undefined;
    if (selectedClipSummary.kind === 'text') {
      const inlineText = resolveInlineText(selectedClipSummary);
      if (inlineText !== null) {
        const full: TextClipDetail = {
          ...selectedClipSummary,
          text: inlineText,
        };
        return { clip: full, serverTime: Date.now() + offsetRef.current };
      }
      return undefined;
    }
    if (selectedClipSummary.kind === 'file') {
      return { clip: selectedClipSummary, serverTime: Date.now() + offsetRef.current };
    }
    const full: ImageClipDetail = {
      ...selectedClipSummary,
      imageUrl: `/api/v1/clips/${encodeURIComponent(selectedClipSummary.id)}/image`,
      thumbUrl: `/api/v1/clips/${encodeURIComponent(selectedClipSummary.id)}/thumb`,
    };
    return { clip: full, serverTime: Date.now() + offsetRef.current };
  }, [selectedClipSummary]);

  const detailQuery = useQuery({
    queryKey: clipQueryKeys.detail(userId, selectedClipId ?? ''),
    enabled: isAuthenticatedWorkspace && Boolean(selectedClipId),
    staleTime: Infinity,
    initialData: selectedDetailInitialData,
    queryFn: async () => {
      const clipId = selectedClipId!;
      const owner = authGeneration.current;
      try {
        const data = await api.getClipDetail(clipId);
        if (owner === authGeneration.current) {
          setServerOffsetMs(data.serverTime - Date.now());
        }
        return data;
      } catch (err) {
        if (owner !== authGeneration.current) throw err;
        if (err instanceof ApiClientError && err.status === 404) {
          removeClipFromCache(clipId);
          if (selectedClipIdRef.current === clipId) {
            closeDetail();
          }
          showToast('该记录已过期或已被其他设备删除。');
          throw err;
        }
        const msg = handleApiFailure(err, '获取记录详情失败。');
        setDetailFeedback({ tone: 'danger', text: msg });
        throw err;
      }
    },
  });

  const detailClip: ClipDetail | null = detailQuery.data?.clip ?? null;
  const activeClip: ClipSummary | ClipDetail | null = detailClip ?? selectedClipSummary;
  const isTruncatedTextLoading =
    Boolean(selectedClipId) &&
    activeClip?.kind === 'text' &&
    !detailClip &&
    detailQuery.isPending;

  const detailImageQuery = useQuery({
    queryKey: clipQueryKeys.image(userId, selectedClipId ?? ''),
    enabled: isAuthenticatedWorkspace && Boolean(selectedClipId) && activeClip?.kind === 'image',
    staleTime: Infinity,
    queryFn: async () => {
      const clipId = selectedClipId!;
      const owner = authGeneration.current;
      try {
        return await api.fetchClipBlob(clipId, 'image');
      } catch (err) {
        if (owner !== authGeneration.current) throw err;
        if (err instanceof ApiClientError && err.status === 404) {
          removeClipFromCache(clipId);
          if (selectedClipIdRef.current === clipId) {
            closeDetail();
          }
          showToast('该记录已过期或已被其他设备删除。');
          throw err;
        }
        const msg = handleApiFailure(err, '加载大图失败。');
        setDetailFeedback({ tone: 'danger', text: msg });
        throw err;
      }
    },
  });

  const detailImageBlob = detailImageQuery.data ?? null;
  const loadingDetailImage = detailImageQuery.isPending;

  useEffect(() => {
    if (!detailImageBlob) {
      setDetailImageUrl(null);
      return;
    }
    const url = URL.createObjectURL(detailImageBlob);
    setDetailImageUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [detailImageBlob]);

  const requestThumbnail = useCallback(
    async (clipId: string) => {
      const uid = userIdRef.current;
      if (!uid || thumbUrlsRef.current.has(clipId) || thumbInflightRef.current.has(clipId)) {
        return;
      }
      const owner = authGeneration.current;
      thumbInflightRef.current.add(clipId);
      try {
        const blob = await queryClient.fetchQuery({
          queryKey: clipQueryKeys.thumb(uid, clipId),
          queryFn: () => api.fetchClipBlob(clipId, 'thumb'),
          staleTime: Infinity,
        });
        if (owner !== authGeneration.current) return;
        const url = URL.createObjectURL(blob);
        thumbUrlsRef.current.set(clipId, url);
        setThumbUrls((prev) => ({ ...prev, [clipId]: url }));
      } catch (err) {
        if (owner !== authGeneration.current) return;
        if (err instanceof ApiClientError && err.status === 404) {
          removeClipFromCache(clipId);
        } else {
          handleApiFailure(err, '加载缩略图失败。');
        }
      } finally {
        thumbInflightRef.current.delete(clipId);
      }
    },
    [api, handleApiFailure, queryClient, removeClipFromCache],
  );

  // Eagerly fetch thumbnails for the first few visible image clips without waiting for IntersectionObserver
  useEffect(() => {
    if (!isAuthenticatedWorkspace || privacyMasked) return;
    let prefetched = 0;
    for (const item of items) {
      if (item.kind !== 'image') continue;
      if (!thumbUrlsRef.current.has(item.id) && !thumbInflightRef.current.has(item.id)) {
        void requestThumbnail(item.id);
      }
      prefetched += 1;
      if (prefetched >= 6) break;
    }
  }, [isAuthenticatedWorkspace, items, privacyMasked, requestThumbnail]);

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

      if (syncRes.revision > revisionRef.current) {
        if (!(await refreshClips('background'))) return null;
      }
      return syncRes;
    } catch (err) {
      if (owner === authGeneration.current) handleApiFailure(err, '同步状态失败。');
      return null;
    }
  }, [api, handleApiFailure, refreshClips]);

  const applyAuthenticatedSession = useCallback(
    async (sess: SessionResponse) => {
      try {
        const prevMarker = window.localStorage.getItem(ACCOUNT_MARKER);
        if (prevMarker && prevMarker !== sess.user.id) {
          clearNonContentPreferences();
          setDeviceAlias(sess.session.deviceLabel || '本机设备');
          queryClient.clear();
        }
        window.localStorage.setItem(ACCOUNT_MARKER, sess.user.id);
      } catch {
        // Ignore storage errors
      }

      authGeneration.current++;
      userIdRef.current = sess.user.id;
      nextListActivityRef.current = 'background';
      if (sess.initialClips && !sess.user.mustChangePassword) {
        const initialPage: ClipListResponse = {
          items: sess.initialClips.items,
          nextCursor: sess.initialClips.nextCursor,
          revision: sess.revision,
          serverTime: sess.serverTime,
          usage: sess.usage,
          siteStatus: sess.siteStatus,
        };
        queryClient.setQueryData<InfiniteData<ClipListResponse, string | null>>(
          clipQueryKeys.list(sess.user.id, 'all'),
          { pages: [initialPage], pageParams: [null] },
        );
        seedInlineTextDetails(sess.user.id, sess.initialClips.items, sess.serverTime);
      }
      setPrivacyMasked(document.hidden);
      setSession(sess);
      setUsage(sess.usage);
      setSiteStatus(sess.siteStatus);
      setRevision(sess.revision);
      setServerOffsetMs(sess.serverTime - Date.now());
      setLastSyncedAt(Date.now());
      setAuthErrorMessage('');
      setAuthState('ready');
    },
    [queryClient, seedInlineTextDetails],
  );

  // Initial session bootstrap (single RTT including first page of clips)
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const sess = await api.getSession({ withClips: true });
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
        if (payload.revision !== revisionRef.current) {
          void refreshClips('background');
        }
      },
      onRemoteMutation: (remoteRevision) => {
        if (owner !== authGeneration.current) return;
        if (document.hidden) pendingRevision = Math.max(pendingRevision, remoteRevision);
        else if (remoteRevision > revisionRef.current) {
          void refreshClips('background');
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
          void refreshClips('background');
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
  }, [api, authState, refreshClips, runSyncCheck, session, wipeAllClientState]);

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

  const clearStagedFile = useCallback(
    (options?: { readonly abortServerUpload?: boolean }) => {
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      const pendingUploadId = activeUploadIdRef.current;
      activeUploadIdRef.current = null;
      if (options?.abortServerUpload !== false && pendingUploadId) {
        void api.abortFileUpload(pendingUploadId).catch(() => {});
      }
      setStagedFile(null);
      setUploadProgress(null);
      if (genericFileInputRef.current) {
        genericFileInputRef.current.value = '';
      }
    },
    [api],
  );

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

  const stageGenericFile = useCallback(
    (file: File) => {
      setComposerFeedback(null);
      if (session && !session.limits.filesEnabled) {
        setComposerFeedback({ tone: 'warn', text: '当前站点尚未配置 R2 文件存储，暂不支持发送文件。' });
        return;
      }
      if (file.size <= 0) {
        setComposerFeedback({ tone: 'warn', text: '不能发送空文件。' });
        return;
      }
      if (file.size > LIMITS.FILE_MAX_BYTES) {
        setComposerFeedback({
          tone: 'danger',
          text: `文件超过 50 MiB 上限（当前 ${formatBytes(file.size)}）。`,
        });
        return;
      }
      clearStagedImage();
      clearStagedFile();
      setStagedFile(file);
      setUploadProgress(null);
      setDraftIdempotencyKey(generateIdempotencyKey());
      if (usage && usage.totalBytes + file.size > usage.maxBytes) {
        setComposerFeedback({
          tone: 'warn',
          text: `个人空间剩余 ${formatBytes(Math.max(0, usage.maxBytes - usage.totalBytes))}，发送前请先删除部分旧记录。`,
        });
      }
    },
    [clearStagedFile, clearStagedImage, session, usage],
  );

  const stageImageFile = useCallback(
    async (file: Blob) => {
      setComposerFeedback(null);
      setImageProcessing(true);
      clearStagedImage();
      clearStagedFile();
      try {
        const owner = authGeneration.current;
        const { processImageForUpload } = await loadImageProcessor();
        const bundle = await processImageForUpload(file);
        if (owner !== authGeneration.current) {
          URL.revokeObjectURL(bundle.previewUrl);
          return;
        }
        setStagedImage(bundle);
        setDraftIdempotencyKey(generateIdempotencyKey());
      } catch (err) {
        const msg =
          err instanceof Error && err.name === 'ImageProcessError'
            ? err.message
            : '图片处理失败，请确认文件为静态 PNG、JPEG 或 WebP 格式。';
        setComposerFeedback({ tone: 'danger', text: msg });
      } finally {
        setImageProcessing(false);
      }
    },
    [clearStagedFile, clearStagedImage],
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
    event.target.value = '';
    if (file) {
      void stageImageFile(file);
    }
  };

  const handleGenericFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    if (files.length > 1) {
      setComposerFeedback({ tone: 'warn', text: '每次仅支持发送一个文件。' });
      event.target.value = '';
      return;
    }
    const file = files[0];
    event.target.value = '';
    if (file) stageGenericFile(file);
  };

  const handlePasteInTextarea = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = event.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    for (const item of Array.from(dt.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 1) {
      event.preventDefault();
      setComposerFeedback({ tone: 'warn', text: '一次仅支持粘贴一张图片或一个文件。' });
      return;
    }
    const pasted = files[0];
    if (pasted) {
      event.preventDefault();
      const staticImage =
        pasted.type === 'image/png' || pasted.type === 'image/jpeg' || pasted.type === 'image/webp';
      if (staticImage && pasted.size <= LIMITS.IMAGE_INPUT_MAX_BYTES) {
        void stageImageFile(pasted);
      } else {
        stageGenericFile(pasted);
      }
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const items = Array.from(event.dataTransfer.items ?? []);
    if (
      items.some((item) => {
        const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.();
        return Boolean(entry?.isDirectory);
      })
    ) {
      setComposerFeedback({ tone: 'warn', text: '不支持直接拖放文件夹，请先压缩后再发送。' });
      return;
    }
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    if (files.length > 1) {
      setComposerFeedback({ tone: 'warn', text: '一次仅支持拖放一个文件或一张图片。' });
      return;
    }
    const file = files[0];
    if (!file) return;
    const staticImage =
      file.type === 'image/png' || file.type === 'image/jpeg' || file.type === 'image/webp';
    if (staticImage && file.size <= LIMITS.IMAGE_INPUT_MAX_BYTES) {
      void stageImageFile(file);
      return;
    }
    stageGenericFile(file);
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

  const createImageMutation = useMutation({
    mutationFn: (params: Parameters<ClipBridgeApi['createImageClip']>[0]) => api.createImageClip(params),
  });

  const createTextMutation = useMutation({
    mutationFn: (params: Parameters<ClipBridgeApi['createTextClip']>[0]) => api.createTextClip(params),
  });

  const deleteClipMutation = useMutation({
    mutationFn: (clipId: string) => api.deleteClip(clipId),
  });

  const clearAllMutation = useMutation({
    mutationFn: () => api.clearAllClips(),
  });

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
      const sentBundle = stagedImage;
      const prevRevision = revisionRef.current;
      const prevItemCount = usage?.itemCount ?? 0;
      setSending(true);
      try {
        const res = await createImageMutation.mutateAsync({
          bundle: sentBundle,
          deviceAlias: effectiveAlias,
          idempotencyKey: draftIdempotencyKey,
        });
        const uid = userIdRef.current;
        if (uid) {
          // Reuse locally encoded blobs so list thumbnail & detail image appear in 0ms without re-downloading!
          queryClient.setQueryData(clipQueryKeys.image(uid, res.clip.id), sentBundle.imageBlob);
          queryClient.setQueryData(clipQueryKeys.thumb(uid, res.clip.id), sentBundle.thumbBlob);
          if (!thumbUrlsRef.current.has(res.clip.id)) {
            const thumbUrl = URL.createObjectURL(sentBundle.thumbBlob);
            thumbUrlsRef.current.set(res.clip.id, thumbUrl);
            setThumbUrls(Object.fromEntries(thumbUrlsRef.current.entries()));
          }
          prependClipToCache(uid, res.clip, res);
        }
        clearStagedImage();
        setDraftIdempotencyKey(generateIdempotencyKey());
        setRevision(res.revision);
        setUsage(res.usage);
        setServerOffsetMs(res.serverTime - Date.now());
        setLastSyncedAt(Date.now());
        coordinatorRef.current?.broadcastMutation(res.revision);
        if (res.revision > prevRevision + 1 || res.usage.itemCount <= prevItemCount) {
          void refreshClips('background');
        }
        showToast(res.idempotentReplay ? '已确认该图片此前发送成功' : '图片已加密发送');
      } catch (err) {
        const msg = handleApiFailure(err, '发送图片失败，已保留当前预览。');
        setComposerFeedback({ tone: 'danger', text: msg });
      } finally {
        setSending(false);
      }
      return;
    }

    if (stagedFile) {
      const file = stagedFile;
      const owner = authGeneration.current;
      const prevRevision = revisionRef.current;
      const prevItemCount = usage?.itemCount ?? 0;
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      setSending(true);
      setUploadProgress('准备上传…');
      try {
        const res = await api.uploadFile({
          file,
          fileName: file.name || 'file',
          mimeType: file.type || 'application/octet-stream',
          deviceAlias: effectiveAlias,
          idempotencyKey: draftIdempotencyKey,
          signal: controller.signal,
          onUploadStarted: (uploadId) => {
            if (owner === authGeneration.current) {
              activeUploadIdRef.current = uploadId;
            }
          },
          onProgress: (completed, total) => {
            if (owner === authGeneration.current) {
              setUploadProgress(`正在加密发送 ${completed}/${total}`);
            }
          },
        });
        if (owner !== authGeneration.current) return;
        activeUploadIdRef.current = null;
        const uid = userIdRef.current;
        if (uid) prependClipToCache(uid, res.clip, res);
        clearStagedFile({ abortServerUpload: false });
        setDraftIdempotencyKey(generateIdempotencyKey());
        setRevision(res.revision);
        setUsage(res.usage);
        setServerOffsetMs(res.serverTime - Date.now());
        setLastSyncedAt(Date.now());
        coordinatorRef.current?.broadcastMutation(res.revision);
        if (res.revision > prevRevision + 1 || res.usage.itemCount <= prevItemCount) {
          void refreshClips('background');
        }
        showToast(res.idempotentReplay ? '已确认该文件此前发送成功' : '文件已加密发送');
      } catch (err) {
        if (owner !== authGeneration.current) return;
        if (isAbortError(err)) {
          setUploadProgress(null);
          showToast('已取消文件上传');
        } else {
          const msg = handleApiFailure(err, '发送文件失败，已保留所选文件，可直接重试。');
          setComposerFeedback({ tone: 'danger', text: msg });
          setUploadProgress(null);
        }
      } finally {
        if (uploadAbortRef.current === controller) {
          uploadAbortRef.current = null;
        }
        if (owner === authGeneration.current) {
          setSending(false);
        }
      }
      return;
    }

    if (draftText.trim().length === 0) {
      setComposerFeedback({ tone: 'warn', text: '不能发送空白文本，请输入内容、图片或文件。' });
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

    const sentText = draftText;
    const prevRevision = revisionRef.current;
    const prevItemCount = usage?.itemCount ?? 0;
    setSending(true);
    try {
      const res = await createTextMutation.mutateAsync({
        text: sentText,
        deviceAlias: effectiveAlias,
        idempotencyKey: draftIdempotencyKey,
      });
      const uid = userIdRef.current;
      if (uid) {
        const clipToCache: ClipSummary =
          res.clip.kind === 'text' ? { ...res.clip, text: sentText } : res.clip;
        if (res.clip.kind === 'text') {
          const cachedDetail: TextClipDetail = { ...res.clip, text: sentText };
          queryClient.setQueryData(clipQueryKeys.detail(uid, res.clip.id), {
            clip: cachedDetail,
            serverTime: res.serverTime,
          });
        }
        prependClipToCache(uid, clipToCache, res);
      }
      setDraftText('');
      setDraftIdempotencyKey(generateIdempotencyKey());
      setRevision(res.revision);
      setUsage(res.usage);
      setServerOffsetMs(res.serverTime - Date.now());
      setLastSyncedAt(Date.now());
      coordinatorRef.current?.broadcastMutation(res.revision);
      if (res.revision > prevRevision + 1 || res.usage.itemCount <= prevItemCount) {
        void refreshClips('background');
      }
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
    if (nextKind !== 'all' && allClipsQuery.hasNextPage) {
      nextListActivityRef.current = 'interactive';
    }
    setFilterKind(nextKind);
  };

  const [copied, setCopied] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const downloadFileClip = async (clip: Extract<ClipSummary, { kind: 'file' }>) => {
    if (downloadAbortsRef.current.has(clip.id)) return;
    const owner = authGeneration.current;
    const controller = new AbortController();
    downloadAbortsRef.current.set(clip.id, controller);
    setDownloadingMap((prev) => ({ ...prev, [clip.id]: `0/${clip.chunkCount}` }));
    try {
      await api.downloadFileClip(clip, {
        signal: controller.signal,
        onProgress: (completed, total) => {
          if (owner === authGeneration.current) {
            setDownloadingMap((prev) => ({ ...prev, [clip.id]: `${completed}/${total}` }));
          }
        },
        onObjectUrl: (url) => {
          const timerId = window.setTimeout(() => {
            URL.revokeObjectURL(url);
            downloadObjectUrlsRef.current.delete(url);
          }, 30_000);
          downloadObjectUrlsRef.current.set(url, timerId);
        },
      });
      if (owner === authGeneration.current) {
        showToast('文件已开始下载');
      }
    } catch (err) {
      if (owner !== authGeneration.current || isAbortError(err)) return;
      if (err instanceof ApiClientError && err.status === 404) {
        removeClipFromCache(clip.id);
        if (selectedClipIdRef.current === clip.id) {
          closeDetail();
        }
        showToast('该文件已被其他设备删除。');
        return;
      }
      const msg = handleApiFailure(err, '下载文件失败。');
      if (!(err instanceof ApiClientError && err.isAuthExpired)) {
        showToast(msg);
      }
    } finally {
      if (downloadAbortsRef.current.get(clip.id) === controller) {
        downloadAbortsRef.current.delete(clip.id);
      }
      if (owner === authGeneration.current) {
        setDownloadingMap((prev) => {
          if (!(clip.id in prev)) return prev;
          const next = { ...prev };
          delete next[clip.id];
          return next;
        });
      }
    }
  };

  const copyFromList = async (clip: ClipSummary) => {
    if (clip.kind === 'file') {
      await downloadFileClip(clip);
      return;
    }
    if (clip.kind === 'text') {
      const inlineText = resolveInlineText(clip);
      if (inlineText !== null) {
        await handleCopyText(inlineText, clip.id);
        return;
      }
    }
    try {
      // Start the clipboard write during the click, while user activation is still valid.
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        showToast('请打开详情手动复制或下载。');
        return;
      }
      const uid = userIdRef.current;
      const type = clip.kind === 'image' ? 'image/png' : 'text/plain';
      const payload = clip.kind === 'image'
        ? Promise.all([
            uid
              ? queryClient.fetchQuery({
                  queryKey: clipQueryKeys.image(uid, clip.id),
                  queryFn: () => api.fetchClipBlob(clip.id, 'image'),
                  staleTime: Infinity,
                })
              : api.fetchClipBlob(clip.id, 'image'),
            loadImageProcessor(),
          ]).then(([blob, mod]) => mod.convertBlobToPngForClipboard(blob))
        : (uid
            ? queryClient.fetchQuery({
                queryKey: clipQueryKeys.detail(uid, clip.id),
                queryFn: () => api.getClipDetail(clip.id),
                staleTime: Infinity,
              })
            : api.getClipDetail(clip.id)
          ).then(({ clip: full }) => {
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
      const { convertBlobToPngForClipboard } = await loadImageProcessor();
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
    if (selectedClipIdRef.current === clipId) {
      closeDetail();
    }
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.add(clipId);
      return next;
    });
    try {
      const res = await deleteClipMutation.mutateAsync(clipId);
      setRevision(res.revision);
      setUsage(res.usage);
      setServerOffsetMs(res.serverTime - Date.now());
      setLastSyncedAt(Date.now());
      coordinatorRef.current?.broadcastMutation(res.revision);

      removeClipFromCache(clipId);
      showToast('记录已删除');
    } catch (err) {
      const msg = handleApiFailure(err, '删除记录失败。');
      showToast(msg);
    } finally {
      setDeletingIds((prev) => {
        if (!prev.has(clipId)) return prev;
        const next = new Set(prev);
        next.delete(clipId);
        return next;
      });
    }
  };

  const handleConfirmClearAll = async () => {
    clearDialogRef.current?.close();
    try {
      const res = await clearAllMutation.mutateAsync();
      revokeAllObjectUrls();
      const uid = userIdRef.current;
      if (uid) {
        queryClient.setQueriesData<InfiniteData<ClipListResponse, string | null>>(
          { queryKey: clipQueryKeys.lists(uid) },
          (old) => {
            if (!old || old.pages.length === 0) return old;
            const first = old.pages[0]!;
            return {
              pageParams: [null],
              pages: [
                {
                  ...first,
                  items: [],
                  nextCursor: null,
                  revision: res.revision,
                  serverTime: res.serverTime,
                  usage: res.usage,
                },
              ],
            };
          },
        );
        queryClient.removeQueries({
          predicate: (query) =>
            Array.isArray(query.queryKey) &&
            query.queryKey[0] === 'clips' &&
            query.queryKey[1] === uid &&
            query.queryKey[2] !== 'list',
        });
      }
      closeDetail();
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
      if (dialog && !dialog.open) {
        dialog.showModal();
      }
    } else {
      if (lightboxDialogRef.current?.open) {
        lightboxDialogRef.current.close();
      }
      if (dialog?.open) {
        dialog.close();
      }
    }
  }, [selectedClipId]);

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
      <dialog
        className="app-dialog"
        ref={accountDialog}
        aria-label="账号与设备"
        {...accountDialogDismissProps}
      >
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
            onClick={() => void refreshClips('interactive')}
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
              {stagedFile ? (
                <span className={`byte-counter ${stagedFile.size > LIMITS.FILE_MAX_BYTES ? 'over' : ''}`}>
                  {formatBytes(stagedFile.size)} / 50 MiB
                </span>
              ) : (
                <span className={`byte-counter ${textByteCount > LIMITS.TEXT_MAX_BYTES ? 'over' : ''}`}>
                  {formatBytes(textByteCount)} / 64 KiB
                </span>
              )}
            </div>

            {stagedFile ? (
              <div className="staged-image-card staged-file-card" data-testid="staged-file-card">
                <div className={`clip-type file`} aria-hidden="true">
                  <Icon name="file" />
                </div>
                <div className="staged-image-meta">
                  <div className="staged-meta-lines">
                    <span>
                      文件：<strong>{stagedFile.name || 'file'}</strong>
                    </span>
                    <span>
                      大小：<strong>{formatBytes(stagedFile.size)}</strong>（上限 50 MiB，分块加密传输）
                    </span>
                    {uploadProgress && <span>{uploadProgress}</span>}
                  </div>
                  <div className="staged-warning">
                    文件不会在页面中打开。确认后加密发送，该账号下的所有登录设备可下载。
                  </div>
                  <div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => clearStagedFile()}
                    >
                      {sending ? '取消上传' : '取消文件'}
                    </button>
                  </div>
                </div>
              </div>
            ) : stagedImage ? (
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
              <div
                className="composer-field"
                data-replicated-value={SUPPORTS_FIELD_SIZING ? undefined : draftText}
              >
                <textarea
                  className="composer-textarea"
                  data-testid="composer-textarea"
                  autoFocus={window.matchMedia('(pointer: fine)').matches}
                  aria-label="发送内容"
                  placeholder="粘贴文本、代码或截图，也可以拖入图片或 50 MiB 以内的文件…"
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
              </div>
            )}

            {suspectedSecrets.length > 0 && !stagedImage && !stagedFile && (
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
              <button
                type="button"
                className="btn btn-sm"
                disabled={sending || imageProcessing || (session ? !session.limits.filesEnabled : false)}
                title={session && !session.limits.filesEnabled ? '当前站点尚未配置 R2 文件存储' : undefined}
                onClick={() => genericFileInputRef.current?.click()}
              >
                <Icon name="file" />文件
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden-file-input"
                data-testid="image-file-input"
                onChange={handleFileInputChange}
              />
              <input
                ref={genericFileInputRef}
                type="file"
                className="hidden-file-input"
                data-testid="generic-file-input"
                onChange={handleGenericFileInputChange}
              />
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
                    !stagedFile &&
                    (draftText.trim().length === 0 ||
                      textByteCount > LIMITS.TEXT_MAX_BYTES ||
                      suspectedSecrets.length > 0))
                }
                onClick={() => void handleSend()}
              >
                <Icon name="send" />{uploadProgress && sending ? uploadProgress : sending ? '发送中…' : stagedFile ? '确认发送文件' : stagedImage ? '确认发送图片' : '发送'}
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
              {items.length === 0 && loadingList && (
                <div className="feed-skeleton-list" role="status" aria-busy="true">
                  <span className="sr-only">正在同步记录…</span>
                  {[0, 1, 2].map((idx) => (
                    <div key={idx} className="clip-card clip-skeleton-card" aria-hidden="true">
                      <span className="clip-type skeleton-box" />
                      <div className="clip-skeleton-body">
                        <span className="skeleton-bar" style={{ width: idx === 1 ? '62%' : '82%' }} />
                        <span className="skeleton-bar" style={{ width: '44%', height: 11 }} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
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
                    : clip.kind === 'file' ? 'file'
                    : /^https?:\/\/\S+$/i.test(clip.textPreview.trim()) ? 'link'
                    : /^(?:select\b|const |let |var |function |import |from |def |class |[\[{<])|=>|[;{}]\s*$/im.test(clip.textPreview.trim()) ? 'code'
                    : 'text';
                  const isCopied = copied?.id === clip.id;
                  const isSelected = clip.id === selectedClipId;
                  const isDeleting = deletingIds.has(clip.id);
                  const downloadProgress = clip.kind === 'file' ? downloadingMap[clip.id] : undefined;
                  return (
                    <article
                      key={clip.id}
                      className={`clip-card ${isSelected ? 'selected' : ''} ${isDeleting ? 'deleting' : ''}`}
                      data-testid={`clip-item-${clip.id}`}
                    >
                      <div className={`clip-type ${kind}`}>
                        {clip.kind === 'image' ? (
                          <LazyThumb clipId={clip.id} width={clip.imageWidth} height={clip.imageHeight}
                            masked={privacyMasked} cachedUrl={thumbUrls[clip.id]} onRequestThumb={requestThumbnail} />
                        ) : <Icon name={kind} />}
                      </div>
                      <button
                        className="clip-open"
                        onClick={() => openClipDetail(clip)}
                        onPointerEnter={() => prefetchClipDetail(clip)}
                        onFocus={() => prefetchClipDetail(clip)}
                      >
                        <span className={kind === 'code' ? 'clip-text-preview multiline' : 'clip-text-preview'}>
                          {clip.kind === 'text'
                            ? clip.textPreview + (clip.textTruncated ? '…' : '')
                            : clip.kind === 'file'
                              ? clip.fileName
                              : `${clip.mimeType.slice(6).toUpperCase()} 图片 · ${clip.imageWidth} × ${clip.imageHeight} px`}
                        </span>
                        <span className="clip-meta">
                          <span>{isLocal ? '本机' : clip.deviceAlias}</span>
                          <span>{formatTimestamp(clip.createdAt)}</span>
                          <span className="size">{formatBytes(clip.payloadBytes)}</span>
                        </span>
                      </button>
                      <div className="clip-actions">
                        <button
                          type="button"
                          className={`btn quick-copy ${isCopied ? 'copied' : ''}`}
                          aria-label={clip.kind === 'text' ? '复制文本' : clip.kind === 'file' ? '下载文件' : '复制图片'}
                          disabled={Boolean(downloadProgress)}
                          onClick={() => void copyFromList(clip)}
                        >
                          <Icon name={clip.kind === 'file' ? 'download' : isCopied ? 'check' : 'copy'} /><span>{clip.kind === 'file' ? (downloadProgress ?? '下载') : isCopied ? '已复制' : '复制'}</span>
                        </button>
                        <Popconfirm
                          title="确认删除这条记录？"
                          description="将从所有设备同步移除，删除后无法恢复。"
                          triggerClassName="btn btn-danger quick-delete"
                          triggerAriaLabel={clip.kind === 'text' ? '删除文本' : clip.kind === 'file' ? '删除文件' : '删除图片'}
                          triggerDisabled={isDeleting}
                          triggerChildren={
                            <>
                              <Icon name="trash" />
                              <span>删除</span>
                            </>
                          }
                          onConfirm={() => handleDeleteClip(clip.id)}
                        />
                      </div>
                    </article>
                  );
                })
              )}

              {hasMore && (
                <button
                  type="button"
                  className="btn"
                  disabled={loadingMore}
                  onClick={() => {
                    nextPageActivityRef.current = 'interactive';
                    void activeListQuery.fetchNextPage();
                  }}
                >
                  {loadingMore ? '正在加载更多…' : '加载更多记录'}
                </button>
              )}
            </section>

            <dialog
              className="app-dialog detail-panel"
              ref={detailDialog}
              aria-label="记录详情"
              data-testid="detail-panel"
              onClose={closeDetail}
              {...detailDialogDismissProps}
            >
              <div className="detail-topbar">
                <button type="button" className="btn btn-sm mobile-back-btn" onClick={closeDetail}>
                  返回列表
                </button>
                <button
                  type="button"
                  className="btn dialog-close-btn"
                  aria-label="关闭弹窗"
                  data-testid="detail-close-btn"
                  onClick={closeDetail}
                >
                  <Icon name="close" />
                </button>
              </div>
              {!activeClip ? (
                detailQuery.isPending ? (
                  <div className="detail-text-loading" role="status" aria-busy="true">
                    <div className="detail-loading-hint">
                      <span className="loading-spinner" aria-hidden="true" />
                      <span>正在加载详情…</span>
                    </div>
                    <div className="detail-skeleton-lines" aria-hidden="true">
                      <span className="skeleton-bar" style={{ width: '88%' }} />
                      <span className="skeleton-bar" style={{ width: '74%' }} />
                      <span className="skeleton-bar" style={{ width: '60%' }} />
                    </div>
                  </div>
                ) : (
                  <div className="detail-empty">{detailFeedback?.text ?? '记录不存在或已过期。'}</div>
                )
              ) : (
                <>
                  <div className="detail-header">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className={`badge ${
                            activeClip.deviceAlias === normalizedOwnAlias
                              ? 'badge-local'
                              : 'badge-remote'
                          }`}
                        >
                          {activeClip.deviceAlias === normalizedOwnAlias
                            ? `本机（${activeClip.deviceAlias}）`
                            : `来自 ${activeClip.deviceAlias}`}
                        </span>
                        <span className="badge badge-kind">
                          {activeClip.kind === 'text' ? '纯文本' : activeClip.kind === 'file' ? '文件' : '静态图片'}
                        </span>
                      </div>
                      <div className="detail-meta-row">
                        <span>发送于 {formatTimestamp(activeClip.createdAt)}</span>
                        <span>总计 {formatBytes(activeClip.payloadBytes)}</span>
                        {activeClip.kind === 'image' && (
                          <span>
                            {activeClip.imageWidth} × {activeClip.imageHeight} px
                          </span>
                        )}
                        {activeClip.kind === 'file' && <span>{activeClip.fileName}</span>}
                      </div>
                    </div>

                    <div className="detail-actions">
                      {activeClip.kind === 'text' ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={detailClip?.kind !== 'text'}
                          onClick={() => {
                            if (detailClip?.kind === 'text') {
                              void handleCopyText(detailClip.text);
                            }
                          }}
                        >
                          {isTruncatedTextLoading ? '加载中…' : '一键复制'}
                        </button>
                      ) : activeClip.kind === 'file' ? (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={Boolean(downloadingMap[activeClip.id])}
                          onClick={() => void downloadFileClip(activeClip)}
                        >
                          <Icon name="download" />
                          {downloadingMap[activeClip.id] ? `正在下载 ${downloadingMap[activeClip.id]}` : '下载文件'}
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
                      <Popconfirm
                        title="确认删除这条记录？"
                        description="将从所有设备同步移除，删除后无法恢复。"
                        triggerClassName="btn btn-danger btn-sm"
                        triggerDisabled={deletingIds.has(activeClip.id)}
                        triggerChildren="删除"
                        onConfirm={() => handleDeleteClip(activeClip.id)}
                      />
                    </div>
                  </div>

                  {detailFeedback && (
                    <div className={`banner banner-${detailFeedback.tone}`} role="alert">
                      <span>{detailFeedback.text}</span>
                    </div>
                  )}

                  {activeClip.kind === 'file' ? (
                    <div className="detail-file-stage" data-testid="detail-file">
                      <Icon name="file" />
                      <p className="detail-file-name">{activeClip.fileName}</p>
                      <p className="detail-file-sub">{formatBytes(activeClip.payloadBytes)} · {activeClip.chunkCount} 个加密分块</p>
                      <p className="detail-file-sub">文件仅供下载，不会在页面中打开。</p>
                    </div>
                  ) : activeClip.kind === 'text' ? (
                    detailClip?.kind === 'text' ? (
                      <pre className="detail-text-body" data-testid="detail-text-body">
                        {detailClip.text}
                      </pre>
                    ) : isTruncatedTextLoading ? (
                      <div className="detail-text-loading" role="status" aria-busy="true">
                        <pre className="detail-text-preview-partial">{activeClip.textPreview}…</pre>
                        <div className="detail-skeleton-lines" aria-hidden="true">
                          <span className="skeleton-bar" style={{ width: '92%' }} />
                          <span className="skeleton-bar" style={{ width: '78%' }} />
                          <span className="skeleton-bar" style={{ width: '64%' }} />
                        </div>
                        <div className="detail-loading-hint">
                          <span className="loading-spinner" aria-hidden="true" />
                          <span>正在加载完整内容…</span>
                        </div>
                      </div>
                    ) : (
                      <div className="detail-text-loading">
                        <pre className="detail-text-preview-partial">{activeClip.textPreview}…</pre>
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ justifySelf: 'start' }}
                          onClick={() => {
                            setDetailFeedback(null);
                            void detailQuery.refetch();
                          }}
                        >
                          重新加载全文
                        </button>
                      </div>
                    )
                  ) : (
                    <div className="detail-image-stage">
                      {loadingDetailImage ? (
                        <div
                          className="detail-image-skeleton"
                          role="status"
                          aria-busy="true"
                          style={{ aspectRatio: `${activeClip.imageWidth} / ${activeClip.imageHeight}` }}
                        >
                          {thumbUrls[activeClip.id] ? (
                            <img
                              src={thumbUrls[activeClip.id]}
                              alt=""
                              aria-hidden="true"
                              className="detail-image-thumb-blur"
                            />
                          ) : (
                            <span className="skeleton-bar detail-image-skeleton-fill" aria-hidden="true" />
                          )}
                          <span className="detail-image-loading-pill">
                            <span className="loading-spinner" aria-hidden="true" />
                            正在解密加载大图…
                          </span>
                        </div>
                      ) : detailImageUrl ? (
                        <img
                          src={detailImageUrl}
                          alt={`图片详情 ${activeClip.imageWidth}×${activeClip.imageHeight}`}
                          className="detail-image-full"
                          data-testid="detail-image-full"
                          onClick={() => lightboxDialogRef.current?.showModal()}
                        />
                      ) : (
                        <div className="detail-loading-hint">
                          <span>图片暂不可用</span>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              setDetailFeedback(null);
                              void detailImageQuery.refetch();
                            }}
                          >
                            重试
                          </button>
                        </div>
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
      <dialog
        ref={clearDialogRef}
        className="app-dialog"
        aria-labelledby="clear-dialog-title"
        {...clearDialogDismissProps}
      >
        <h2 id="clear-dialog-title" style={{ margin: '0 0 8px', fontSize: 16 }}>
          确认清空全部记录？
        </h2>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)' }}>
          将立即删除您空间内的全部文本、图片和文件（所有登录设备下次同步后均会移除）。已复制到本地或已下载的副本无法远程擦除。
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
        {...lightboxDialogDismissProps}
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
