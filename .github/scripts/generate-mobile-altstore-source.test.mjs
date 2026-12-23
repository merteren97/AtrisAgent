import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAltStoreSource,
  extractVersionsFromGitHubReleases,
  MOBILE_BUNDLE_ID,
  normalizeMobileVersion,
} from "./generate-mobile-altstore-source.mjs";

test("buildAltStoreSource emits valid AltStore / LiveContainer v2 manifest sorted newest first", () => {
  const source = buildAltStoreSource({
    repo: "merteren97/AtrisAgent",
    versions: [
      { version: "0.1.8", size: 1526545, date: "2026-12-16T23:02:20Z", localizedDescription: "0.1.8 notes" },
      { version: "0.1.9", size: 1642000, date: "2026-12-23T19:00:00Z", localizedDescription: "0.1.9 notes" },
      { version: "0.1.9", size: 999, date: "2026-12-22T00:00:00Z", localizedDescription: "duplicate ignored" },
    ],
  });

  assert.equal(source.identifier, `${MOBILE_BUNDLE_ID}.source`);
  assert.equal(
    source.sourceURL,
    "https://github.com/merteren97/AtrisAgent/releases/download/mobile-altstore/altstore-source.json",
  );
  assert.equal(source.apps.length, 1);
  assert.equal(source.apps[0].bundleIdentifier, MOBILE_BUNDLE_ID);
  assert.deepEqual(
    source.apps[0].versions.map((v) => v.version),
    ["0.1.9", "0.1.8"],
  );
  assert.equal(source.apps[0].versions[0].size, 1642000);
  assert.equal(
    source.apps[0].versions[0].downloadURL,
    "https://github.com/merteren97/AtrisAgent/releases/download/mobile-v0.1.9/AtrisAgent-Mobile_0.1.9_ios_unsigned.ipa",
  );
});

test("extractVersionsFromGitHubReleases filters drafts, desktop releases, and missing IPAs", () => {
  const versions = extractVersionsFromGitHubReleases([
    { tag_name: "v0.8.31", draft: false, assets: [{ name: "AtrisAgent_0.8.31.exe", size: 1000 }] },
    { tag_name: "mobile-v0.1.9", draft: true, assets: [{ name: "AtrisAgent-Mobile_0.1.9_ios_unsigned.ipa", size: 2000 }] },
    {
      tag_name: "mobile-v0.1.8",
      draft: false,
      published_at: "2026-12-16T23:02:20Z",
      body: "Mobile 0.1.8",
      assets: [
        {
          name: "AtrisAgent-Mobile_0.1.8_ios_unsigned.ipa",
          size: 1526545,
          browser_download_url: "https://github.com/merteren97/AtrisAgent/releases/download/mobile-v0.1.8/AtrisAgent-Mobile_0.1.8_ios_unsigned.ipa",
        },
      ],
    },
  ]);

  assert.equal(versions.length, 1);
  assert.equal(versions[0].version, "0.1.8");
  assert.equal(versions[0].size, 1526545);
});

test("normalizeMobileVersion rejects malformed versions", () => {
  assert.equal(normalizeMobileVersion("mobile-v0.1.9"), "0.1.9");
  assert.equal(normalizeMobileVersion("v0.1.9"), "0.1.9");
  assert.throws(() => normalizeMobileVersion("0.1.9-beta"), /Invalid mobile semantic version/);
  assert.throws(() => buildAltStoreSource({ versions: [] }), /At least one mobile release version/);
});
