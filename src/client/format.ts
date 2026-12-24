import type { AllowedTtlSeconds } from '../shared/constants';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatTtlOption(seconds: AllowedTtlSeconds): string {
  switch (seconds) {
    case 600:
      return '10 分钟';
    case 3600:
      return '1 小时';
    case 86400:
      return '24 小时';
    case 604800:
      return '7 天';
  }
}

export function formatTimestamp(epochMs: number): string {
  const date = new Date(epochMs);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  if (sameDay) {
    return `${hh}:${mm}:${ss}`;
  }
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}-${day} ${hh}:${mm}`;
}

export function formatRemainingTtl(expiresAtMs: number, nowMs: number): string {
  const diffSec = Math.floor((expiresAtMs - nowMs) / 1000);
  if (diffSec <= 0) return '已过期';
  if (diffSec < 60) return `剩余 ${diffSec} 秒`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `剩余 ${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `剩余 ${hours} 小时 ${remMins} 分` : `剩余 ${hours} 小时`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `剩余 ${days} 天 ${remHours} 小时` : `剩余 ${days} 天`;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
