import { Readable, pipeline } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Router, type Request, type Response as ExpressResponse } from "express";

const GITHUB_API_TIMEOUT_MS = 15_000;
const GITHUB_DOWNLOAD_TIMEOUT_MS = 60_000;

type FetchLike = typeof fetch;

type ReleaseAsset = {
  id: number;
  name: string;
  size?: number;
  browser_download_url?: string;
};

type GitHubRelease = {
  tag_name?: string;
  name?: string;
  body?: string;
  published_at?: string;
  assets?: ReleaseAsset[];
  draft?: boolean;
};

export type ReleasePlatform = "windows" | "darwin" | "linux";

export type ReleaseRouterOptions = {
  fetchImpl?: FetchLike;
  cacheTtlMs?: number;
  publicBaseUrl?: string;
};

type CachedRelease = {
  data: GitHubRelease;
  expiresAt: number;
};

const isAssetId = (value: string) => /^\d+$/.test(value);

export function matchesPlatformAsset(platform: string, assetName: string) {
  const name = assetName.toLowerCase();
  const normalizedPlatform = normalizeReleasePlatform(platform) ?? platform.toLowerCase();

  switch (normalizedPlatform) {
    case "windows":
      return (
        name.endsWith("-setup.exe") ||
        name.endsWith(".exe") ||
        name.endsWith(".msi") ||
        name.endsWith(".msi.zip") ||
        name.endsWith(".nsis.zip")
      );
    case "darwin":
      return name.endsWith(".app.tar.gz") || name.endsWith(".dmg");
    case "linux":
      return name.endsWith(".appimage") || name.endsWith(".appimage.tar.gz") || name.endsWith(".deb");
    default:
      return false;
  }
}

export function assetPriority(platform: string, assetName: string) {
  const normalizedPlatform = normalizeReleasePlatform(platform) ?? platform.toLowerCase();
  const name = assetName.toLowerCase();

  if (name.endsWith(".sig")) return -1;

  if (normalizedPlatform.includes("windows")) {
    if (name.endsWith("-setup.exe")) return 40;
    if (name.endsWith(".exe")) return 35;
    if (name.endsWith(".msi")) return 30;
    if (name.endsWith(".nsis.zip")) return 20;
    if (name.endsWith(".msi.zip")) return 15;
  }

  if (normalizedPlatform.includes("darwin") || normalizedPlatform.includes("macos")) {
    if (name.endsWith(".app.tar.gz")) return 40;
    if (name.endsWith(".dmg")) return 20;
  }

  if (normalizedPlatform.includes("linux")) {
    if (name.endsWith(".appimage.tar.gz")) return 40;
    if (name.endsWith(".appimage")) return 30;
    if (name.endsWith(".deb")) return 20;
  }

  return 0;
}

function normalizeReleasePlatform(platform: string): ReleasePlatform | null {
  const normalized = platform.toLowerCase();
  if (normalized === "win" || normalized.startsWith("windows")) return "windows";
  if (normalized === "mac" || normalized.startsWith("macos") || normalized.startsWith("darwin")) return "darwin";
  if (normalized.startsWith("linux")) return "linux";
  return null;
}

export function configuredReleasePlatforms(): ReleasePlatform[] {
  const configured = process.env.AGENT_RELEASE_PLATFORMS?.trim();
  if (!configured) return ["windows", "linux"];
  const platforms = configured
    .split(",")
    .map((platform) => normalizeReleasePlatform(platform.trim()))
    .filter((platform): platform is ReleasePlatform => platform !== null);
  if (platforms.length === 0 || platforms.length !== configured.split(",").length) {
    throw new Error("AGENT_RELEASE_PLATFORMS contains an unsupported platform.");
  }
  return [...new Set(platforms)];
}

export function isAllowedReleaseAsset(asset: ReleaseAsset, supportedPlatforms: ReleasePlatform[] = configuredReleasePlatforms()) {
  return supportedPlatforms.some((platform) => assetPriority(platform, asset.name) > 0);
}

export function semverCompare(a: string, b: string) {
  const semverPattern = /^v?(\d+)\.(\d+)\.(\d+)/;
  const first = a.match(semverPattern);
  const second = b.match(semverPattern);

  if (!first || !second) return a.localeCompare(b);

  for (let index = 1; index <= 3; index += 1) {
    const firstPart = Number.parseInt(first[index], 10);
    const secondPart = Number.parseInt(second[index], 10);

    if (firstPart > secondPart) return 1;
    if (secondPart > firstPart) return -1;
  }

  return 0;
}

function githubHeaders(accept: string) {
  const token = process.env.AGENT_RELEASE_REPO_ACCESS_TOKEN;
  const headers: Record<string, string> = {
    Accept: accept,
    "User-Agent": "AtrisAgentCode-Release-Proxy",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

const GITHUB_ASSET_HOSTNAMES = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

export function validateGithubAssetRedirect(value: string | null): string | null {
  if (!value) return null;

  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      !GITHUB_ASSET_HOSTNAMES.has(parsed.hostname.toLowerCase())
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function noUpdate(response: ExpressResponse, reason: string, debug: boolean) {
  if (debug) return response.status(200).json({ update: false, reason });
  return response.status(204).end();
}

function validatePublicBaseUrl(value: string, production: boolean) {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("AGENT_PUBLIC_BASE_URL must be an absolute URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("AGENT_PUBLIC_BASE_URL must be an https URL without credentials or query parameters.");
  }
  if (production && parsed.hostname !== "agent.atrishub.com") {
    throw new Error("AGENT_PUBLIC_BASE_URL must use agent.atrishub.com in production.");
  }
  return parsed.origin.replace(/\/+$/, "");
}

function publicBaseUrl(request: Request, configuredBaseUrl?: string) {
  const production = process.env.NODE_ENV === "production";
  const environmentBaseUrl = process.env.AGENT_PUBLIC_BASE_URL?.trim();
  if (production && !environmentBaseUrl) {
    throw new Error("AGENT_PUBLIC_BASE_URL is required in production.");
  }
  const configured = environmentBaseUrl || configuredBaseUrl?.trim();
  if (configured) return validatePublicBaseUrl(configured, production);

  const host = request.get("host") || "";
  const forwardedProtocol = request.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwardedProtocol || request.protocol;
  if (protocol !== "http" || !/^(127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host)) {
    throw new Error("A loopback request is required when AGENT_PUBLIC_BASE_URL is not configured.");
  }
  return `http://${host}`;
}

export function createAgentReleaseRouter(options: ReleaseRouterOptions = {}) {
  if (process.env.NODE_ENV === "production") {
    const configuredBaseUrl = process.env.AGENT_PUBLIC_BASE_URL?.trim();
    if (!configuredBaseUrl) throw new Error("AGENT_PUBLIC_BASE_URL is required in production.");
    validatePublicBaseUrl(configuredBaseUrl, true);
  }
  const router = Router();
  const fetchImpl = options.fetchImpl || fetch;
  const cacheTtlMs = options.cacheTtlMs ?? 300_000;
  const supportedPlatforms = configuredReleasePlatforms();
  let cachedRelease: CachedRelease | null = null;
  let cachedMobileReleases: { data: GitHubRelease[]; expiresAt: number } | null = null;

  const repoOwner = () => process.env.AGENT_RELEASE_REPO_OWNER || "merteren97";
  const repoName = () => process.env.AGENT_RELEASE_REPO_NAME || "AtrisAgent";

  async function getLatestRelease() {
    if (cachedRelease && cachedRelease.expiresAt > Date.now()) {
      return { ok: true as const, data: cachedRelease.data };
    }

    const response = await fetchImpl(
      `https://api.github.com/repos/${repoOwner()}/${repoName()}/releases/latest`,
      { headers: githubHeaders("application/vnd.github+json"), signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS) },
    );

    if (!response.ok) return { ok: false as const, status: response.status };

    const data = (await response.json()) as GitHubRelease;
    if (!/^v\d+\.\d+\.\d+$/.test(data.tag_name || "")) return { ok: false as const, status: 404 };
    cachedRelease = { data, expiresAt: Date.now() + cacheTtlMs };
    return { ok: true as const, data };
  }

  async function getMobileReleases() {
    if (cachedMobileReleases && cachedMobileReleases.expiresAt > Date.now()) {
      return { ok: true as const, data: cachedMobileReleases.data };
    }
    const response = await fetchImpl(`https://api.github.com/repos/${repoOwner()}/${repoName()}/releases?per_page=100`, {
      headers: githubHeaders("application/vnd.github+json"),
      signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false as const, status: response.status };
    const releases = await response.json() as GitHubRelease[];
    if (!Array.isArray(releases)) return { ok: false as const, status: 502 };
    const mobileReleases = releases
      .filter(item => !item.draft && /^mobile-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(item.tag_name || ""))
      .sort((a, b) => semverCompare((b.tag_name || '').slice(7), (a.tag_name || '').slice(7)));
    if (mobileReleases.length === 0) return { ok: false as const, status: 404 };
    cachedMobileReleases = { data: mobileReleases, expiresAt: Date.now() + cacheTtlMs };
    return { ok: true as const, data: mobileReleases };
  }

  async function getMobileRelease() {
    const releases = await getMobileReleases();
    if (!releases.ok) return releases;
    return { ok: true as const, data: releases.data[0] };
  }

  function mobileAsset(release: GitHubRelease, platform: 'android' | 'ios') {
    const version = release.tag_name?.slice('mobile-v'.length);
    const expected = `AtrisAgent-Mobile_${version}_${platform === 'android' ? 'android_arm64.apk' : 'ios_unsigned.ipa'}`;
    return (release.assets || []).find(asset => asset.name === expected && Number.isSafeInteger(asset.id) && asset.id > 0);
  }

  router.get('/mobile', async (_request, response) => {
    try {
      const release = await getMobileRelease();
      if (!release.ok) return response.status(release.status === 404 ? 200 : 502).json({ available: false });
      return response.json({ version: release.data.tag_name?.slice('mobile-v'.length), android: Boolean(mobileAsset(release.data, 'android')), ios: Boolean(mobileAsset(release.data, 'ios')) });
    } catch { return response.status(502).json({ available: false }); }
  });

  router.get('/mobile/latest', async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*");
    try {
      const release = await getMobileRelease();
      if (!release.ok) return response.status(release.status === 404 ? 200 : 502).json({ available: false });
      const version = release.data.tag_name?.slice('mobile-v'.length) || '';
      const apk = mobileAsset(release.data, 'android');
      const ipa = mobileAsset(release.data, 'ios');
      const base = publicBaseUrl(request, options.publicBaseUrl);
      const repoPath = `${repoOwner()}/${repoName()}`;
      return response.json({
        available: true,
        version,
        publishedAt: release.data.published_at || null,
        notes: release.data.body || '',
        android: apk ? {
          available: true,
          filename: apk.name,
          size: typeof apk.size === 'number' ? apk.size : null,
          url: `${base}/api/agent-github/download/mobile-android`,
          directUrl: `https://github.com/${repoPath}/releases/download/mobile-v${version}/${apk.name}`,
        } : { available: false },
        ios: ipa ? {
          available: true,
          filename: ipa.name,
          size: typeof ipa.size === 'number' ? ipa.size : null,
          url: `${base}/api/agent-github/download/mobile-ios`,
          directUrl: `https://github.com/${repoPath}/releases/download/mobile-v${version}/${ipa.name}`,
        } : { available: false },
        altstoreSourceUrl: `${base}/altstore-source.json`,
      });
    } catch {
      return response.status(502).json({ available: false });
    }
  });

  router.get('/mobile/altstore-source.json', async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader("Cache-Control", "public, max-age=300");
    try {
      const releases = await getMobileReleases();
      if (!releases.ok) {
        return response.status(releases.status === 404 ? 404 : 502).json({ error: "No mobile releases available" });
      }
      const base = publicBaseUrl(request, options.publicBaseUrl);
      const repoPath = `${repoOwner()}/${repoName()}`;
      const versions = releases.data
        .map((rel) => {
          const version = rel.tag_name?.slice('mobile-v'.length) || '';
          const ipa = mobileAsset(rel, 'ios');
          if (!version || !ipa) return null;
          return {
            version,
            date: rel.published_at || new Date().toISOString(),
            localizedDescription: rel.body || `AtrisAgent Mobile ${version}`,
            downloadURL: `https://github.com/${repoPath}/releases/download/mobile-v${version}/${ipa.name}`,
            size: typeof ipa.size === 'number' && ipa.size > 0 ? ipa.size : 0,
            minOSVersion: "14.0",
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .slice(0, 10);

      if (versions.length === 0) {
        return response.status(404).json({ error: "No iOS IPA releases available" });
      }

      return response.json({
        name: "AtrisAgent Mobile",
        identifier: "com.atrishub.agent.mobile.source",
        subtitle: "Official AtrisAgent Mobile Companion releases (AltStore, SideStore & LiveContainer)",
        description: "Control your desktop AI coding agents, inspect Cross-CLI swarms, review diffs, and manage plans from iPhone and iPad.",
        iconURL: `https://raw.githubusercontent.com/${repoPath}/main/apps/mobile/src-tauri/icons/128x128@2x.png`,
        website: "https://agent.atrishub.com",
        tintColor: "#5E5CE6",
        sourceURL: `${base}/altstore-source.json`,
        apps: [
          {
            name: "AtrisAgent Mobile",
            bundleIdentifier: "com.atrishub.agent.mobile",
            developerName: "AtrisHub",
            subtitle: "Remote control for AtrisAgent desktop workspaces",
            localizedDescription: "Connect securely to your desktop AtrisAgent instance over E2E-encrypted relay to monitor agents, inspect Native and Cross-CLI swarms, preview Markdown docs, review diffs, and steer sessions.",
            iconURL: `https://raw.githubusercontent.com/${repoPath}/main/apps/mobile/src-tauri/icons/128x128@2x.png`,
            tintColor: "#5E5CE6",
            category: "developer",
            versions,
            appPermissions: {
              entitlements: [],
              privacy: {
                NSCameraUsageDescription: "Scan the desktop pairing QR code to connect your phone.",
              },
            },
          },
        ],
        news: [],
      });
    } catch {
      return response.status(502).json({ error: "GitHub release service is temporarily unavailable" });
    }
  });

  router.get("/download/:assetOrPlatform", async (request, response) => {
    try {
      const assetOrPlatform = request.params.assetOrPlatform;
      const mobilePlatform = assetOrPlatform === 'mobile-android' ? 'android' : assetOrPlatform === 'mobile-ios' ? 'ios' : null;
      const latestRelease = mobilePlatform ? await getMobileRelease() : await getLatestRelease();
      if (!latestRelease.ok) {
        const status = latestRelease.status === 404 ? 404 : 502;
        return response.status(status).send(
          status === 404
            ? "AtrisAgent latest release is not available yet"
            : "GitHub release service is temporarily unavailable",
        );
      }

      const eligibleAssets = (latestRelease.data.assets || []).filter((asset) =>
        isAllowedReleaseAsset(asset, supportedPlatforms),
      );
      let asset: ReleaseAsset | undefined;
      if (mobilePlatform) {
        asset = mobileAsset(latestRelease.data, mobilePlatform);
        if (!asset) return response.status(404).send('Mobile release asset not available');
      } else if (isAssetId(assetOrPlatform)) {
        asset = eligibleAssets.find((candidate) => String(candidate.id) === assetOrPlatform);
        if (!asset) {
          return response.status(404).send("AtrisAgent release asset was not found in the latest eligible release");
        }
      } else {
        const requestedPlatform = normalizeReleasePlatform(assetOrPlatform);
        if (!requestedPlatform || !supportedPlatforms.includes(requestedPlatform)) {
          return response.status(404).send(`No AtrisAgent release asset found for platform: ${assetOrPlatform}`);
        }
        asset = eligibleAssets
          .filter((candidate) => matchesPlatformAsset(assetOrPlatform, candidate.name))
          .filter((candidate) => assetOrPlatform !== "linux-deb" || candidate.name.toLowerCase().endsWith(".deb"))
          .sort((first, second) => assetPriority(assetOrPlatform, second.name) - assetPriority(assetOrPlatform, first.name))[0];
        if (!asset) {
          return response.status(404).send(`No AtrisAgent release asset found for platform: ${assetOrPlatform}`);
        }
      }
      const assetId = String(asset.id);

      const githubResponse = await fetchImpl(
        `https://api.github.com/repos/${repoOwner()}/${repoName()}/releases/assets/${assetId}`,
        { headers: githubHeaders("application/octet-stream"), redirect: "manual", signal: AbortSignal.timeout(GITHUB_DOWNLOAD_TIMEOUT_MS) },
      );

      if (githubResponse.status >= 300 && githubResponse.status < 400) {
        const redirectUrl = validateGithubAssetRedirect(githubResponse.headers.get("location"));
        if (!redirectUrl) {
          return response.status(502).send("GitHub release asset returned an invalid redirect");
        }
        return response.redirect(302, redirectUrl);
      }

      if (!githubResponse.ok || !githubResponse.body) {
        return response.status(githubResponse.status === 404 ? 404 : 502).send(
          "AtrisAgent release asset could not be downloaded",
        );
      }

      response.status(200);
      response.setHeader("Content-Type", githubResponse.headers.get("content-type") || "application/octet-stream");
      response.setHeader(
        "Content-Disposition",
        githubResponse.headers.get("content-disposition") || 'attachment; filename="atris-agent-asset"',
      );
      const contentLength = githubResponse.headers.get("content-length");
      if (contentLength) response.setHeader("Content-Length", contentLength);

      const upstream = Readable.fromWeb(githubResponse.body as unknown as NodeReadableStream);
      pipeline(upstream, response, (error) => {
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
          console.error("AtrisAgentCode release download stream failed.", error);
        }
      });
      return;
    } catch (error) {
      console.error("AtrisAgentCode release download proxy failed.", error);
      if (response.headersSent) {
        if (!response.writableEnded) response.end();
        return;
      }
      return response.status(502).send("GitHub release service is temporarily unavailable");
    }
  });

  router.get("/update/:platform/:version", async (request, response) => {
    const debug = request.query.debug === "1";

    try {
      const requestedPlatform = normalizeReleasePlatform(request.params.platform);
      if (!requestedPlatform || !supportedPlatforms.includes(requestedPlatform)) {
        return noUpdate(response, `platform_not_supported_${request.params.platform}`, debug);
      }
      const latestRelease = await getLatestRelease();
      if (!latestRelease.ok) {
        console.error("AtrisAgentCode latest release lookup failed.", latestRelease.status);
        return noUpdate(response, `github_latest_release_${latestRelease.status}`, debug);
      }

      const release = latestRelease.data;
      const latestVersion = release.tag_name || release.name || "0.0.0";
      const cleanLatestVersion = latestVersion.replace(/^v/, "");
      const cleanCurrentVersion = request.params.version.replace(/^v/, "");
      if (semverCompare(cleanLatestVersion, cleanCurrentVersion) <= 0) {
        return noUpdate(response, "current_version_is_latest", debug);
      }

      const mainAsset =
        (release.assets || [])
          .map((asset) => ({ asset, priority: assetPriority(request.params.platform, asset.name) }))
          .filter((entry) => entry.priority > 0)
          .sort((first, second) => second.priority - first.priority)[0]?.asset || null;
      if (!mainAsset) return noUpdate(response, `asset_not_found_for_${request.params.platform}`, debug);

      const signatureAsset = (release.assets || []).find((asset) => asset.name === `${mainAsset.name}.sig`) || null;
      if (!signatureAsset) return noUpdate(response, `signature_not_found_for_${mainAsset.name}`, debug);

      const signatureResponse = await fetchImpl(
        `https://api.github.com/repos/${repoOwner()}/${repoName()}/releases/assets/${signatureAsset.id}`,
        { headers: githubHeaders("application/octet-stream"), signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS) },
      );
      if (!signatureResponse.ok) return noUpdate(response, `signature_fetch_failed_${signatureResponse.status}`, debug);

      const signature = (await signatureResponse.text()).trim();
      if (!signature) return noUpdate(response, `signature_empty_for_${mainAsset.name}`, debug);

      return response.json({
        version: latestVersion.replace(/^v/, ""),
        pub_date: release.published_at,
        url: `${publicBaseUrl(request, options.publicBaseUrl)}/api/agent-github/download/${mainAsset.id}`,
        signature,
        notes: release.body || "No release notes provided.",
      });
    } catch (error) {
      console.error("AtrisAgentCode updater metadata lookup failed.", error);
      return noUpdate(response, "internal_error", debug);
    }
  });

  return router;
}
