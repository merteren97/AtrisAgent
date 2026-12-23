declare const __ATRIS_MOBILE_VERSION__: string | undefined;

export const APP_VERSION =
  typeof __ATRIS_MOBILE_VERSION__ === 'string' && __ATRIS_MOBILE_VERSION__.trim()
    ? __ATRIS_MOBILE_VERSION__.trim()
    : '0.1.0';

export const MOBILE_GITHUB_REPO = 'merteren97/AtrisAgent';
export const ALTSTORE_SOURCE_URL = `https://github.com/${MOBILE_GITHUB_REPO}/releases/download/mobile-altstore/altstore-source.json`;
export const PUBLIC_ALTSTORE_SOURCE_URL = 'https://agent.atrishub.com/altstore-source.json';
export const FALLBACK_ANDROID_APK_URL = 'https://agent.atrishub.com/api/agent-github/download/mobile-android';
export const FALLBACK_IOS_IPA_URL = 'https://agent.atrishub.com/api/agent-github/download/mobile-ios';

export type MobilePlatform = 'android' | 'ios' | 'web';

export interface MobileUpdateInfo {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  publishedAt?: string;
  notes?: string;
  apkUrl: string;
  apkSize?: number | null;
  ipaUrl: string;
  ipaSize?: number | null;
  altstoreSourceUrl: string;
  checkedAt: number;
}

const MOBILE_TAG_RE = /^mobile-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map(Number);
  const pb = b.replace(/^v/i, '').split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function detectMobilePlatform(): MobilePlatform {
  if (typeof navigator === 'undefined') return 'web';
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) return 'android';
  if (
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1)
  ) {
    return 'ios';
  }
  return 'web';
}

export function formatByteSize(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function isTrustedDownloadUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'github.com' ||
        parsed.hostname === 'agent.atrishub.com' ||
        parsed.hostname.endsWith('.githubusercontent.com'))
    );
  } catch {
    return false;
  }
}

interface GitHubAsset {
  name?: string;
  size?: number;
  browser_download_url?: string;
}

interface GitHubRelease {
  tag_name?: string;
  draft?: boolean;
  published_at?: string;
  body?: string;
  assets?: GitHubAsset[];
}

async function fetchFromGitHub(signal?: AbortSignal): Promise<MobileUpdateInfo | null> {
  const res = await fetch(
    `https://api.github.com/repos/${MOBILE_GITHUB_REPO}/releases?per_page=20`,
    {
      headers: { Accept: 'application/vnd.github+json' },
      signal,
    },
  );
  if (!res.ok) return null;
  const releases = (await res.json()) as GitHubRelease[];
  if (!Array.isArray(releases)) return null;

  const latest = releases
    .filter((item) => item && !item.draft && MOBILE_TAG_RE.test(item.tag_name || ''))
    .sort((a, b) =>
      compareSemver(
        (b.tag_name || '').slice('mobile-v'.length),
        (a.tag_name || '').slice('mobile-v'.length),
      ),
    )[0];

  if (!latest?.tag_name) return null;
  const latestVersion = latest.tag_name.slice('mobile-v'.length);
  const assets = Array.isArray(latest.assets) ? latest.assets : [];
  const apkName = `AtrisAgent-Mobile_${latestVersion}_android_arm64.apk`;
  const ipaName = `AtrisAgent-Mobile_${latestVersion}_ios_unsigned.ipa`;
  const apk = assets.find((a) => a.name === apkName);
  const ipa = assets.find((a) => a.name === ipaName);

  const apkUrl = isTrustedDownloadUrl(apk?.browser_download_url)
    ? apk.browser_download_url
    : `https://github.com/${MOBILE_GITHUB_REPO}/releases/download/mobile-v${latestVersion}/${apkName}`;
  const ipaUrl = isTrustedDownloadUrl(ipa?.browser_download_url)
    ? ipa.browser_download_url
    : `https://github.com/${MOBILE_GITHUB_REPO}/releases/download/mobile-v${latestVersion}/${ipaName}`;

  return {
    currentVersion: APP_VERSION,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, APP_VERSION) > 0,
    publishedAt: latest.published_at,
    notes: latest.body,
    apkUrl,
    apkSize: typeof apk?.size === 'number' ? apk.size : null,
    ipaUrl,
    ipaSize: typeof ipa?.size === 'number' ? ipa.size : null,
    altstoreSourceUrl: ALTSTORE_SOURCE_URL,
    checkedAt: Date.now(),
  };
}

interface PublicLatestResponse {
  available?: boolean;
  version?: string;
  publishedAt?: string | null;
  notes?: string;
  android?: { available?: boolean; url?: string; directUrl?: string; size?: number | null };
  ios?: { available?: boolean; url?: string; directUrl?: string; size?: number | null };
  altstoreSourceUrl?: string;
}

async function fetchFromPublicServer(signal?: AbortSignal): Promise<MobileUpdateInfo | null> {
  const res = await fetch('https://agent.atrishub.com/api/agent-github/mobile/latest', {
    signal,
  });
  if (!res.ok) return null;
  const data = (await res.json()) as PublicLatestResponse;
  if (!data?.available || !data.version) return null;

  const apkCandidate = data.android?.directUrl || data.android?.url;
  const ipaCandidate = data.ios?.directUrl || data.ios?.url;
  return {
    currentVersion: APP_VERSION,
    latestVersion: data.version,
    updateAvailable: compareSemver(data.version, APP_VERSION) > 0,
    publishedAt: data.publishedAt || undefined,
    notes: data.notes,
    apkUrl: isTrustedDownloadUrl(apkCandidate) ? apkCandidate : FALLBACK_ANDROID_APK_URL,
    apkSize: data.android?.size ?? null,
    ipaUrl: isTrustedDownloadUrl(ipaCandidate) ? ipaCandidate : FALLBACK_IOS_IPA_URL,
    ipaSize: data.ios?.size ?? null,
    altstoreSourceUrl: ALTSTORE_SOURCE_URL,
    checkedAt: Date.now(),
  };
}

export async function checkMobileUpdate(signal?: AbortSignal): Promise<MobileUpdateInfo> {
  try {
    const gh = await fetchFromGitHub(signal);
    if (gh) return gh;
  } catch {
    // Fall back to public release proxy when GitHub API is unreachable or rate-limited.
  }

  try {
    const pub = await fetchFromPublicServer(signal);
    if (pub) return pub;
  } catch {
    // Return offline fallback below.
  }

  throw new Error('Could not check for mobile updates.');
}
