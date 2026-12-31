import { QueryClient } from '@tanstack/react-query';

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: false,
        gcTime: 10 * 60 * 1000,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

export const clipQueryKeys = {
  all: (userId: string) => ['clips', userId] as const,
  lists: (userId: string) => ['clips', userId, 'list'] as const,
  list: (userId: string, kind: 'all' | 'text' | 'image' | 'file') => ['clips', userId, 'list', kind] as const,
  detail: (userId: string, clipId: string) => ['clips', userId, 'detail', clipId] as const,
  image: (userId: string, clipId: string) => ['clips', userId, 'image', clipId] as const,
  thumb: (userId: string, clipId: string) => ['clips', userId, 'thumb', clipId] as const,
};

export const adminQueryKeys = {
  session: ['admin', 'session'] as const,
  overview: ['admin', 'overview'] as const,
  userSessions: (userId: string) => ['admin', 'sessions', userId] as const,
};
