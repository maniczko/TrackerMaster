import { invoke } from '@tauri-apps/api/core';

export const isMobileUserAgent = (): boolean =>
  typeof navigator !== 'undefined' && /android|iphone|ipad|ipod/i.test(navigator.userAgent);

export const isAndroidUserAgent = (): boolean =>
  typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

/** Encode raw bytes into base64 without exhausting JS call stack arguments on multi-MB payloads. */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    const slice = bytes.subarray(offset, Math.min(offset + CHUNK_SIZE, bytes.length));
    let chunk = '';
    for (let index = 0; index < slice.length; index++) {
      chunk += String.fromCharCode(slice[index]);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(''));
}

/** Decode base64 back into `Uint8Array`. */
export function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    out[index] = binary.charCodeAt(index);
  }
  return out;
}

export function triggerBrowserDownload(bytes: Uint8Array, mimeType: string, filename: string): void {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const url = URL.createObjectURL(new Blob([buffer], { type: mimeType }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Save a binary export cleanly on both Desktop (browser Blob download) and Android WebView
 * (native `MediaStore.Downloads/TrackerMaster/` via Tauri backend, where `<a download="blob:">` is unsupported).
 */
export async function saveExportCrossPlatform(
  bytes: Uint8Array,
  mimeType: string,
  filename: string,
): Promise<string> {
  if (isAndroidUserAgent()) {
    const location = await invoke<string>('save_export_file', {
      filename,
      mimeType,
      contentBase64: bytesToBase64(bytes),
    });
    return `Zapisano plik w folderze ${location}.`;
  }
  triggerBrowserDownload(bytes, mimeType, filename);
  return '';
}
