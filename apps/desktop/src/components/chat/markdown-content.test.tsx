import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownContent, normalizeFileUri } from './markdown-content';
import {
  buildMermaidThemeVariables,
  getMermaidDiagramLabel,
  isMermaidLanguage,
  normalizeMermaidSvgMarkup,
  parseMermaidSvgDimensions,
  scopeMermaidSvgIds,
} from './mermaid-renderer';
import { detectImageMime, loadLocalImagePreviewBlob, normalizeImagePath } from './chat-image-preview';
import { configureApiRuntime } from '@/lib/api-client';
import { isMarkdownFilePath, normalizeMarkdownLinkPath } from '@/lib/markdown-file-preview';
import { browserUrl, useBrowserStore } from '@/stores/browser-store';

const render = (content: string) => renderToStaticMarkup(<MarkdownContent content={content} />);

const table = render('Intro\n| Name | Result |\n| :--- | ---: |\n| **Agent** | `ok` |\n| A \\| B | done |');
assert.match(table, /<table/);
assert.match(table, /<th[^>]*scope="col"/);
assert.match(table, /<strong[^>]*>Agent<\/strong>/);
assert.match(table, /A \| B/);
assert.match(table, /text-align:right/);
assert.match(table, /<p[^>]*>Intro<\/p>/);
assert.doesNotMatch(render('```\n| A | B |\n| --- | --- |\n```'), /<table/);
assert.doesNotMatch(render('| A | B |\n| --- |'), /<table/);
const links = render('[Pull request](https://example.com/review) and https://example.com/docs.');
assert.match(links, /href="https:\/\/example\.com\/review"/);
assert.match(links, /href="https:\/\/example\.com\/docs"/);
assert.match(render('[Article](https://example.com/wiki/Title_(test))'), /href="https:\/\/example\.com\/wiki\/Title_\(test\)"/);
assert.match(render('(https://example.com/path).'), /href="https:\/\/example\.com\/path"/);
assert.match(render('Uygulama hazır: **[http://localhost:1420/](http://localhost:1420/)**'), /<strong[^>]*><a[^>]*href="http:\/\/localhost:1420\/"/);
assert.match(render('*https://example.com/docs*'), /<em><a[^>]*href="https:\/\/example\.com\/docs"/);
assert.doesNotMatch(render('`https://example.com`'), /<a /);
for (const unsafe of ['javascript:alert(1)', 'file:///tmp/secret', 'https://user:pass@example.com']) {
  assert.equal(browserUrl(unsafe), null);
}
useBrowserStore.getState().open('https://example.com');
assert.equal(useBrowserStore.getState().url, 'https://example.com/');
useBrowserStore.getState().open('javascript:alert(1)');
assert.equal(useBrowserStore.getState().url, 'https://example.com/');
useBrowserStore.getState().close();

// 1. 4-backtick carousel blocks with <!-- slide --> separators
const carouselMd = [
  '````carousel',
  '![Dark Slide](C:/Users/merte/.gemini/antigravity-cli/brain/7fd73736/slide1.png)',
  '<!-- slide -->',
  '![Light Slide](C:/Users/merte/.gemini/antigravity-cli/brain/7fd73736/slide2.png)',
  '````',
].join('\n');
const carouselHtml = render(carouselMd);
assert.match(carouselHtml, /aria-roledescription="carousel"/);
assert.match(carouselHtml, /1 \/ 2/);
assert.match(carouselHtml, /Dark Slide/);
assert.doesNotMatch(carouselHtml, /<!--\s*slide\s*-->/);

// 2. file:/// links and mid-word underscore preservation (NEW_PRODUCT, snake_case)
assert.equal(
  normalizeFileUri('file:///D:/Mert/Mert/Projects/MCorp/NEW_PRODUCT/AtrisHub/src/data/content.ts'),
  'D:/Mert/Mert/Projects/MCorp/NEW_PRODUCT/AtrisHub/src/data/content.ts',
);
const fileLinkHtml = renderToStaticMarkup(
  <MarkdownContent
    content="Check `NEW_PRODUCT` and [content.ts](file:///D:/Mert/Mert/Projects/MCorp/NEW_PRODUCT/AtrisHub/src/data/content.ts) with snake_case_var."
    onLocalFileLink={() => {}}
  />,
);
assert.match(fileLinkHtml, /title="D:\/Mert\/Mert\/Projects\/MCorp\/NEW_PRODUCT\/AtrisHub\/src\/data\/content\.ts"/);
assert.match(fileLinkHtml, />content\.ts<\/span><\/button>/);
assert.match(fileLinkHtml, /snake_case_var/);
assert.doesNotMatch(fileLinkHtml, /<em>PRODUCT/);
assert.doesNotMatch(fileLinkHtml, /<em>case<\/em>/);

// 3. GitHub-style alerts
const alertHtml = render('> [!TIP]\n> Zero overflow verified with `overflow-x: clip`.');
assert.match(alertHtml, /role="note"/);
assert.match(alertHtml, /aria-label="Tip"/);
assert.match(alertHtml, /overflow-x: clip/);
assert.doesNotMatch(alertHtml, /\[!TIP\]/);

// 4. Ordered list with indented nested bullets keeps sequential numbering in a single <ol>
const nestedListMd = [
  '1. **First item:**',
  '   - Sub bullet A',
  '   - Sub bullet B',
  '2. **Second item:**',
  '   - Sub bullet C',
  '3. **Third item**',
].join('\n');
const nestedListHtml = render(nestedListMd);
assert.equal((nestedListHtml.match(/<ol\b/g) || []).length, 1, 'Ordered list with nested bullets stays in a single <ol>');
assert.equal((nestedListHtml.match(/<ul\b/g) || []).length, 2, 'Indented sub-bullets render as nested <ul> lists');
assert.match(nestedListHtml, /Sub bullet A/);
assert.match(nestedListHtml, /Second item:/);

// 5. Image path normalization, magic-byte MIME detection, and automatic gateway fallback
assert.equal(
  normalizeImagePath('file:///C:/Users/merte/.gemini/antigravity/brain/abc/My%20Diagram.png?v=1#top'),
  'C:/Users/merte/.gemini/antigravity/brain/abc/My Diagram.png',
);
assert.equal(
  normalizeImagePath('file:///Users/mert/proj#1/shot.png#L2'),
  '/Users/mert/proj#1/shot.png',
);
assert.equal(
  normalizeImagePath('`C:\\\\Users\\\\mert\\\\shot.png?cache=1`'),
  'C:\\Users\\mert\\shot.png',
);
assert.equal(
  normalizeImagePath('D:/Unity%20Projeler/Projeler/Idle%20Bus%20Terminal/atris-plans/plan-1/assets/ShopPopSurface45.png'),
  'D:/Unity Projeler/Projeler/Idle Bus Terminal/atris-plans/plan-1/assets/ShopPopSurface45.png',
);
assert.equal(
  normalizeImagePath('D:/Proj/100%valid%20name.png'),
  'D:/Proj/100%valid name.png',
);
assert.equal(
  normalizeFileUri('D:/Unity%20Projeler/Projeler/Idle%20Bus%20Terminal/docs/Plan%20TR.md'),
  'D:/Unity Projeler/Projeler/Idle Bus Terminal/docs/Plan TR.md',
);
assert.equal(
  normalizeFileUri('D:/Proj/100%valid%20notes.md'),
  'D:/Proj/100%valid notes.md',
);
assert.equal(detectImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
assert.equal(detectImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
assert.equal(detectImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), 'image/gif');
assert.equal(detectImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'image/webp');

{
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]);
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as any).window;
  const fetchCalls: Array<{ url: string; body: string }> = [];
  configureApiRuntime({ origin: 'http://127.0.0.1:4321', runtimeToken: 'test-token' });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), body: String(init?.body || '') });
    return new Response(
      JSON.stringify({ mimeType: 'image/png', dataBase64: Buffer.from(pngBytes).toString('base64') }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    // Non-Tauri runtime uses gateway directly
    delete (globalThis as any).window;
    const webBlob = await loadLocalImagePreviewBlob({
      cwd: '',
      path: 'file:///C:/Users/merte/.gemini/antigravity/brain/abc/shot.png?v=1',
    });
    assert.equal(webBlob.type, 'image/png');
    assert.deepEqual(new Uint8Array(await webBlob.arrayBuffer()), pngBytes);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'http://127.0.0.1:4321/api/manual/image-preview');
    assert.deepEqual(JSON.parse(fetchCalls[0].body), {
      cwd: '',
      path: 'C:/Users/merte/.gemini/antigravity/brain/abc/shot.png',
    });

    // Tauri runtime tries native invoke first and falls back to gateway on rejection
    const invokeCalls: Array<{ cmd: string; args: unknown }> = [];
    (globalThis as any).window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: unknown) => {
          invokeCalls.push({ cmd, args });
          throw new Error('Image is outside this project');
        },
      },
    };
    const fallbackBlob = await loadLocalImagePreviewBlob({
      cwd: 'D:/Mert/Project',
      path: 'C:/Users/merte/.gemini/antigravity/brain/abc/shot.png',
    });
    assert.equal(invokeCalls.length, 1);
    assert.equal(invokeCalls[0].cmd, 'manual_project_image_preview');
    assert.equal(fetchCalls.length, 2);
    assert.deepEqual(new Uint8Array(await fallbackBlob.arrayBuffer()), pngBytes);

    // Tauri runtime uses native bytes directly when invoke succeeds
    (globalThis as any).window = {
      __TAURI_INTERNALS__: {
        invoke: async () => Array.from(pngBytes),
      },
    };
    const nativeBlob = await loadLocalImagePreviewBlob({
      cwd: 'D:/Mert/Project',
      path: 'assets/screen.png',
    });
    assert.equal(nativeBlob.type, 'image/png');
    assert.equal(fetchCalls.length, 2, 'Gateway fallback is not called when native invoke succeeds');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = originalWindow;
  }
}

// 6. Mermaid diagram blocks and renderer helpers
assert.equal(isMermaidLanguage('mermaid'), true);
assert.equal(isMermaidLanguage('MERMAID'), true);
assert.equal(isMermaidLanguage('mermaid title="DSP"'), true);
assert.equal(isMermaidLanguage('typescript'), false);
assert.equal(isMermaidLanguage('carousel'), false);
assert.equal(isMermaidLanguage(''), false);

assert.equal(getMermaidDiagramLabel('flowchart LR\n  A --> B'), 'Flowchart');
assert.equal(getMermaidDiagramLabel('%% comment\ngraph TD\n  A --> B'), 'Flowchart');
assert.equal(getMermaidDiagramLabel('%%{init: {"theme": "dark"}}%%\nsequenceDiagram\n  A->>B: Hi'), 'Sequence');
assert.equal(getMermaidDiagramLabel('stateDiagram-v2\n  [*] --> Idle'), 'State');
assert.equal(getMermaidDiagramLabel('erDiagram\n  USER ||--o{ ORDER : places'), 'ER Diagram');

const darkThemeVars = buildMermaidThemeVariables('dark', 'iris');
const lightThemeVars = buildMermaidThemeVariables('light', 'ocean');
assert.equal(darkThemeVars.darkMode, true);
assert.equal(lightThemeVars.darkMode, false);
assert.match(darkThemeVars.primaryColor, /^#[0-9a-f]{6}$/i);
assert.match(lightThemeVars.primaryBorderColor, /^#[0-9a-f]{6}$/i);

assert.deepEqual(
  parseMermaidSvgDimensions('<svg id="m1" viewBox="0 0 1240.5 320" width="100%"><g/></svg>'),
  { width: 1240.5, height: 320 },
);
assert.deepEqual(
  parseMermaidSvgDimensions('<svg width="480px" height="240px"><g/></svg>'),
  { width: 480, height: 240 },
);
assert.equal(parseMermaidSvgDimensions('<div>not svg</div>'), null);

const scopedSvg = scopeMermaidSvgIds(
  '<svg id="atris-mermaid-1"><style>#atris-mermaid-1 .node{}</style><path marker-end="url(#atris-mermaid-1_end)"/></svg>',
  'atris-mermaid-1',
  'modal',
);
assert.match(scopedSvg, /id="atris-mermaid-1-modal"/);
assert.match(scopedSvg, /#atris-mermaid-1-modal \.node/);
assert.match(scopedSvg, /url\(#atris-mermaid-1-modal_end\)/);

const normalizedSvg = normalizeMermaidSvgMarkup('<svg id="m1" width="900" height="300" style="max-width: 900px;" viewBox="0 0 900 300"></svg>');
assert.match(normalizedSvg, /width="100%" height="100%"/);
assert.match(normalizedSvg, /max-width:none;/);

const mermaidMd = [
  '```mermaid',
  'flowchart LR',
  '  MIC["getUserMedia (AGC ON + AEC ON)"] --> RNN["RNNoise v0.1 non-SIMD"]',
  '  RNN --> DEST["LiveKit"]',
  '```',
].join('\n');
const mermaidHtml = render(mermaidMd);
assert.match(mermaidHtml, /data-mermaid-block="true"/);
assert.match(mermaidHtml, /aria-label="Mermaid Flowchart"/);
assert.match(mermaidHtml, />Flowchart<\/span>/);
assert.match(mermaidHtml, />Diagram<\/button>/);
assert.match(mermaidHtml, />Code<\/button>/);

const streamingMermaidHtml = render('```mermaid\nflowchart LR\n  A --> B');
assert.match(streamingMermaidHtml, /data-mermaid-block="true"/);
assert.match(streamingMermaidHtml, /Streaming diagram source/);

const regularCodeHtml = render('```ts\nconst x = 1;\n```');
assert.doesNotMatch(regularCodeHtml, /data-mermaid-block="true"/);
assert.match(regularCodeHtml, />ts<\/span>/);

// 7. Relative and file:// markdown links render as clickable FileText buttons when onLocalFileLink is set
assert.equal(isMarkdownFilePath('docs/ROADMAP.md'), true);
assert.equal(isMarkdownFilePath('./README.md#sec'), true);
assert.equal(isMarkdownFilePath('file:///D:/proj/plan.mdx#L10-L20'), true);
assert.equal(isMarkdownFilePath('guide.markdown'), true);
assert.equal(isMarkdownFilePath('https://example.com/README.md'), false);
assert.equal(isMarkdownFilePath('docs/notes.txt'), false);
assert.equal(normalizeMarkdownLinkPath('file:///D:/proj/My%20Plan.md#L10-L20'), 'D:/proj/My Plan.md');
assert.equal(normalizeMarkdownLinkPath('./README.md#intro'), './README.md');

const relMdLinksHtml = renderToStaticMarkup(
  <MarkdownContent
    content="See [ROADMAP](docs/ROADMAP.md), [README](./README.md#sec), [plan](file:///D:/proj/plan.md#L1-L5), and [win](D:/proj/AGENTS.md)."
    onLocalFileLink={() => {}}
  />,
);
assert.match(relMdLinksHtml, /title="docs\/ROADMAP\.md"[^>]*><svg[^>]*>[\s\S]*?<\/svg><span>ROADMAP<\/span><\/button>/);
assert.match(relMdLinksHtml, /title="\.\/README\.md#sec"[^>]*><svg[^>]*>[\s\S]*?<\/svg><span>README<\/span><\/button>/);
assert.match(relMdLinksHtml, /title="D:\/proj\/plan\.md#L1-L5"[^>]*><svg[^>]*>[\s\S]*?<\/svg><span>plan<\/span><\/button>/);
assert.match(relMdLinksHtml, /title="D:\/proj\/AGENTS\.md"[^>]*><svg[^>]*>[\s\S]*?<\/svg><span>win<\/span><\/button>/);

const relMdLinksNoHandlerHtml = render('See [ROADMAP](docs/ROADMAP.md).');
assert.doesNotMatch(relMdLinksNoHandlerHtml, /<button[^>]*title="docs\/ROADMAP\.md"/);
assert.match(relMdLinksNoHandlerHtml, /<span[^>]*title="docs\/ROADMAP\.md"/);

console.log('Markdown table, carousel, file link, alert, nested list, image preview, and mermaid tests passed');
