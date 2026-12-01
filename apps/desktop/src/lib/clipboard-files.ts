const GENERIC_CLIPBOARD_IMAGE_NAME = /^image\.(png|jpe?g|webp|gif|bmp)$/i;

function isGenericClipboardImageName(name: string): boolean {
  return !name || name === 'blob' || GENERIC_CLIPBOARD_IMAGE_NAME.test(name);
}

function normalizeClipboardFile(file: File, index: number, now: number): File {
  if (!isGenericClipboardImageName(file.name)) return file;
  const mime = file.type || 'image/png';
  const ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const name = `pasted-image-${now}-${index + 1}.${ext}`;
  return new File([file], name, { type: mime, lastModified: now });
}

function clipboardFileKey(file: File): string {
  const mime = file.type || '';
  if (isGenericClipboardImageName(file.name)) {
    return `generic:${mime}:${file.size}`;
  }
  return `named:${file.name}:${file.size}:${mime}:${file.lastModified}`;
}

export function extractClipboardFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  const seen = new Set<string>();
  const now = Date.now();

  const pushUnique = (file: File | null | undefined) => {
    if (!file) return;
    const key = clipboardFileKey(file);
    if (seen.has(key)) return;
    seen.add(key);
    files.push(normalizeClipboardFile(file, files.length, now));
  };

  // 1. Prefer clipboardData.items (screenshots, copied browser images, explorer files).
  // In Chromium/WebView2, clipboardData.files mirrors the same items with fresh File instances
  // whose lastModified timestamps can differ, which would otherwise attach every pasted image twice.
  if (clipboardData.items?.length) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i];
      if (item.kind === 'file') {
        pushUnique(item.getAsFile());
      }
    }
  }

  // 2. Fall back to clipboardData.files only when items were absent or yielded no files.
  if (!files.length && clipboardData.files?.length) {
    for (let i = 0; i < clipboardData.files.length; i++) {
      pushUnique(clipboardData.files[i]);
    }
  }

  return files;
}
