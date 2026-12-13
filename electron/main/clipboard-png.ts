import { app, clipboard } from 'electron'
import { createHash } from 'crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { basename, extname, join } from 'path'
import { extractPngInfo } from './png-info'
import type { ClipboardImagePayload } from '@shared/ipc-types'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function isPng(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 8).compare(PNG_SIG) === 0
}

/** Raw PNG formats that may preserve tEXt / iTXt chunks. */
const RAW_PNG_FORMATS = ['PNG', 'image/png', 'public.png'] as const

interface ClipboardPngSource {
  buf: Buffer
  /** Set when the clipboard referenced an existing PNG file. */
  path: string | null
}

/**
 * Read a PNG buffer from the clipboard.
 * Prefer raw PNG bytes or a copied file path (keeps generation metadata).
 * NativeImage fallback re-encodes and usually strips text chunks.
 */
function readClipboardPngSource(): ClipboardPngSource | null {
  for (const fmt of RAW_PNG_FORMATS) {
    try {
      const buf = Buffer.from(clipboard.readBuffer(fmt))
      if (isPng(buf)) return { buf, path: null }
    } catch {
      // format unavailable
    }
  }

  const filePath = readClipboardPngPath()
  if (filePath) {
    try {
      const buf = readFileSync(filePath)
      if (isPng(buf)) return { buf, path: filePath }
    } catch {
      // ignore
    }
  }

  try {
    const img = clipboard.readImage()
    if (!img.isEmpty()) {
      const buf = Buffer.from(img.toPNG())
      if (isPng(buf)) return { buf, path: null }
    }
  } catch {
    // ignore
  }

  return null
}

/** Explorer “copy file” → FileNameW (Windows) / path text. */
function readClipboardPngPath(): string | null {
  try {
    const buf = clipboard.readBuffer('FileNameW')
    if (buf.length >= 4) {
      const path = buf.toString('utf16le').replace(/\0+$/g, '').trim()
      if (path && extname(path).toLowerCase() === '.png' && existsSync(path)) {
        return path
      }
    }
  } catch {
    // ignore
  }

  try {
    const text = clipboard.readText().trim()
    // Single path, or file:// URI
    const candidate = text.startsWith('file://')
      ? decodeURIComponent(text.replace(/^file:\/\/\/?/, '').replace(/\//g, '\\'))
      : text
    if (
      candidate &&
      !candidate.includes('\n') &&
      extname(candidate).toLowerCase() === '.png' &&
      existsSync(candidate)
    ) {
      return candidate
    }
  } catch {
    // ignore
  }

  return null
}

/** Cache dir for clipboard images that have no backing file on disk. */
function clipboardCacheDir(): string {
  return join(app.getPath('temp'), 'aigc-ui-clipboard')
}

const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000

function pruneClipboardCache(dir: string): void {
  const now = Date.now()
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('clipboard-') || !name.endsWith('.png')) continue
      const file = join(dir, name)
      try {
        if (now - statSync(file).mtimeMs > CACHE_MAX_AGE_MS) unlinkSync(file)
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

/** `YYYYMMDD-HHmmss` in local time, for readable clipboard cache names. */
function timestampName(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** Persist a path-less clipboard PNG so preview actions (open / folder / info) work. */
function saveClipboardPng(buf: Buffer): string {
  const dir = clipboardCacheDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  pruneClipboardCache(dir)

  // Content hash suffix → re-applying the same image reuses one file.
  const suffix = `-${createHash('sha1').update(buf).digest('hex').slice(0, 12)}.png`
  try {
    const existing = readdirSync(dir).find(
      (name) => name.startsWith('clipboard-') && name.endsWith(suffix),
    )
    if (existing) return join(dir, existing)
  } catch {
    // ignore
  }

  const file = join(dir, `clipboard-${timestampName()}${suffix}`)
  writeFileSync(file, buf)
  return file
}

/**
 * Read the clipboard image: PNG text metadata plus the image itself,
 * so callers can both apply params and show the picture.
 * `image` is null when the clipboard holds no image; `info` is empty when
 * the PNG carries no text chunks (e.g. copy-pixel from a browser).
 */
export function readClipboardImage(): ClipboardImagePayload {
  const src = readClipboardPngSource()
  if (!src) return { info: {}, image: null }

  const path = src.path ?? saveClipboardPng(src.buf)
  return {
    info: extractPngInfo(src.buf),
    image: {
      path,
      filename: basename(path),
      dataUrl: `data:image/png;base64,${src.buf.toString('base64')}`,
    },
  }
}
