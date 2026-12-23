import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_REPO = "merteren97/AtrisAgent";
export const MOBILE_BUNDLE_ID = "com.atrishub.agent.mobile";
export const ALTSTORE_RELEASE_TAG = "mobile-altstore";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function compareSemver(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split(".").map(Number);
  const pb = String(b || "").replace(/^v/i, "").split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function normalizeMobileVersion(raw) {
  const cleaned = String(raw || "").trim().replace(/^mobile-v/i, "").replace(/^v/i, "");
  if (!SEMVER_RE.test(cleaned)) {
    throw new Error(`Invalid mobile semantic version: ${raw}`);
  }
  return cleaned;
}

export function buildAltStoreSource({
  repo = DEFAULT_REPO,
  versions,
  sourceURL,
}) {
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error("At least one mobile release version is required to generate an AltStore source.");
  }

  const deduped = new Map();
  for (const entry of versions) {
    const version = normalizeMobileVersion(entry.version);
    const size = Number(entry.size);
    if (!Number.isFinite(size) || size <= 0) {
      throw new Error(`Invalid IPA byte size for version ${version}: ${entry.size}`);
    }
    const downloadURL =
      typeof entry.downloadURL === "string" && entry.downloadURL.startsWith("https://")
        ? entry.downloadURL
        : `https://github.com/${repo}/releases/download/mobile-v${version}/AtrisAgent-Mobile_${version}_ios_unsigned.ipa`;
    const date = typeof entry.date === "string" && entry.date.trim()
      ? entry.date.trim()
      : new Date().toISOString();
    const localizedDescription =
      typeof entry.localizedDescription === "string" && entry.localizedDescription.trim()
        ? entry.localizedDescription.trim()
        : `AtrisAgent Mobile ${version}`;

    if (!deduped.has(version)) {
      deduped.set(version, {
        version,
        date,
        localizedDescription,
        downloadURL,
        size: Math.trunc(size),
        minOSVersion: entry.minOSVersion || "14.0",
      });
    }
  }

  const sortedVersions = Array.from(deduped.values())
    .sort((a, b) => compareSemver(b.version, a.version))
    .slice(0, 10);

  const canonicalSourceURL =
    sourceURL || `https://github.com/${repo}/releases/download/${ALTSTORE_RELEASE_TAG}/altstore-source.json`;

  return {
    name: "AtrisAgent Mobile",
    identifier: `${MOBILE_BUNDLE_ID}.source`,
    subtitle: "Official AtrisAgent Mobile Companion releases (AltStore, SideStore & LiveContainer)",
    description:
      "Control your desktop AI coding agents, inspect Cross-CLI swarms, review diffs, and manage plans from iPhone and iPad.",
    iconURL: `https://raw.githubusercontent.com/${repo}/main/apps/mobile/src-tauri/icons/128x128@2x.png`,
    website: "https://agent.atrishub.com",
    tintColor: "#5E5CE6",
    sourceURL: canonicalSourceURL,
    apps: [
      {
        name: "AtrisAgent Mobile",
        bundleIdentifier: MOBILE_BUNDLE_ID,
        developerName: "AtrisHub",
        subtitle: "Remote control for AtrisAgent desktop workspaces",
        localizedDescription:
          "Connect securely to your desktop AtrisAgent instance over E2E-encrypted relay to monitor agents, inspect Native and Cross-CLI swarms, preview Markdown docs, review diffs, and steer sessions.",
        iconURL: `https://raw.githubusercontent.com/${repo}/main/apps/mobile/src-tauri/icons/128x128@2x.png`,
        tintColor: "#5E5CE6",
        category: "developer",
        versions: sortedVersions,
        appPermissions: {
          entitlements: [],
          privacy: {
            NSCameraUsageDescription: "Scan the desktop pairing QR code to connect your phone.",
          },
        },
      },
    ],
    news: [],
  };
}

export function extractVersionsFromGitHubReleases(releases, repo = DEFAULT_REPO) {
  if (!Array.isArray(releases)) return [];
  const results = [];
  for (const rel of releases) {
    if (!rel || rel.draft) continue;
    const tag = String(rel.tag_name || "");
    if (!/^mobile-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) continue;
    const version = tag.slice("mobile-v".length);
    const expectedName = `AtrisAgent-Mobile_${version}_ios_unsigned.ipa`;
    const ipaAsset = Array.isArray(rel.assets)
      ? rel.assets.find((asset) => asset && asset.name === expectedName && Number(asset.size) > 0)
      : undefined;
    if (!ipaAsset) continue;
    results.push({
      version,
      date: rel.published_at || rel.created_at || new Date().toISOString(),
      localizedDescription: rel.body || `AtrisAgent Mobile ${version}`,
      downloadURL:
        typeof ipaAsset.browser_download_url === "string" && ipaAsset.browser_download_url.startsWith("https://")
          ? ipaAsset.browser_download_url
          : `https://github.com/${repo}/releases/download/mobile-v${version}/${expectedName}`,
      size: Number(ipaAsset.size),
    });
  }
  return results;
}

async function fetchExistingReleases(repo, token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "AtrisAgent-Mobile-Release",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return extractVersionsFromGitHubReleases(data, repo);
  } catch {
    return [];
  }
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY || DEFAULT_REPO;
  const version = normalizeMobileVersion(process.env.MOBILE_VERSION);
  const ipaPath = process.env.MOBILE_IPA_PATH || `AtrisAgent-Mobile_${version}_ios_unsigned.ipa`;
  const outputPath = process.env.ALTSTORE_OUTPUT_PATH || "altstore-source.json";
  const notes = process.env.MOBILE_RELEASE_NOTES || `AtrisAgent Mobile ${version}`;
  const publishedAt = process.env.MOBILE_PUBLISHED_AT || new Date().toISOString();

  const stat = fs.statSync(ipaPath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new Error(`IPA artifact is missing or empty: ${ipaPath}`);
  }

  const existing = process.env.SKIP_GITHUB_HISTORY === "1"
    ? []
    : await fetchExistingReleases(repo, process.env.GH_TOKEN || process.env.GITHUB_TOKEN);

  const currentEntry = {
    version,
    date: publishedAt,
    localizedDescription: notes,
    downloadURL: `https://github.com/${repo}/releases/download/mobile-v${version}/AtrisAgent-Mobile_${version}_ios_unsigned.ipa`,
    size: stat.size,
  };

  const manifest = buildAltStoreSource({
    repo,
    versions: [currentEntry, ...existing],
  });

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`Generated AltStore source at ${outputPath} (${manifest.apps[0].versions.length} version(s), latest ${version})`);
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
