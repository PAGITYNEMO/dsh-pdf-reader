/**
 * Loads the vendored pdf.js build once per plugin process.
 *
 * pdf.js ships a canvas-backed renderer whose module initialisation expects
 * `DOMMatrix`, `ImageData`, and `Path2D`. This plugin only extracts text, so
 * the stubs below satisfy initialisation on a plain Node host. They are never
 * used for drawing: no canvas is created and no page is rendered.
 */
import { fileURLToPath } from 'node:url'

const vendorDir = new URL('../vendor/', import.meta.url)
let pdfjsPromise

function ensureTextOnlyGlobals() {
  if (typeof globalThis.DOMMatrix === 'undefined') {
    class DOMMatrixStub {
      constructor() {
        this.a = 1
        this.b = 0
        this.c = 0
        this.d = 1
        this.e = 0
        this.f = 0
      }

      multiply() {
        return this
      }

      multiplySelf() {
        return this
      }

      translate() {
        return this
      }

      translateSelf() {
        return this
      }

      scale() {
        return this
      }

      scaleSelf() {
        return this
      }

      rotate() {
        return this
      }

      rotateSelf() {
        return this
      }

      invertSelf() {
        return this
      }

      transformPoint(point) {
        return point
      }
    }

    globalThis.DOMMatrix = DOMMatrixStub
  }
  if (typeof globalThis.ImageData === 'undefined') {
    globalThis.ImageData = class ImageDataStub {}
  }
  if (typeof globalThis.Path2D === 'undefined') {
    globalThis.Path2D = class Path2DStub {}
  }
}

/**
 * Import pdf.js with its optional native-canvas warnings suppressed.
 *
 * pdf.js tries `require('@napi-rs/canvas')` on Node even when only text is
 * requested and logs a warning when it is absent. That noise lands in the host
 * log on every plugin load, so only those two warnings are filtered.
 */
async function importPdfjs() {
  ensureTextOnlyGlobals()
  const url = new URL('pdf.mjs', vendorDir).href
  const originalWarn = console.warn
  console.warn = function filteredWarn(...args) {
    const text = args.map((value) => String(value)).join(' ')
    if (text.includes('@napi-rs/canvas') || text.includes('polyfill')) return
    originalWarn.apply(console, args)
  }
  try {
    return await import(url)
  } finally {
    console.warn = originalWarn
  }
}

/** @returns {Promise<Record<string, any>>} the pdf.js module namespace. */
export function loadPdfjs() {
  pdfjsPromise ??= importPdfjs()
  return pdfjsPromise
}

function directoryUrl(name) {
  const path = fileURLToPath(new URL(`${name}/`, vendorDir)).replace(/\\/g, '/')
  return path.endsWith('/') ? path : `${path}/`
}

/** Base path pdf.js uses for its bundled standard-font metrics. */
export function standardFontDirectory() {
  return directoryUrl('standard_fonts')
}

/** Base path pdf.js uses for predefined CJK/Unicode CMaps. */
export function cMapDirectory() {
  return directoryUrl('cmaps')
}
