/**
 * Page rasterization for OCR, backed by the vendored PDFium WebAssembly build.
 *
 * PDFium is loaded lazily: text-only reads never pay for the 5 MB wasm module.
 * Rendering produces grayscale PNG bytes directly, which is exactly what the
 * OCR worker accepts.
 */
import { encodeGrayPng } from './png.js'

let pdfiumPromise

function loadPdfium() {
  pdfiumPromise ??= import(new URL('../vendor/pdfium/index.esm.js', import.meta.url).href)
  return pdfiumPromise
}

/**
 * Open one PDF for page rendering.
 * @param {Uint8Array} bytes - the complete PDF.
 * @param {string} [password] - password for an encrypted PDF.
 * @returns {Promise<{ renderGrayPng(pageNumber: number, scale: number): Promise<Buffer>, close(): void }>}
 */
export async function openRasterDocument(bytes, password) {
  const { PDFiumLibrary } = await loadPdfium()
  const library = await PDFiumLibrary.init()
  let document
  try {
    document = await library.loadDocument(bytes, password || undefined)
  } catch (error) {
    try {
      library.destroy()
    } catch {
      // The original failure is the useful one.
    }
    throw error
  }

  return {
    async renderGrayPng(pageNumber, scale) {
      const page = document.getPage(pageNumber - 1)
      try {
        const image = await page.render({ scale, colorSpace: 'Gray', render: 'bitmap' })
        return encodeGrayPng(image.data, image.width, image.height)
      } finally {
        try {
          page.close()
        } catch {
          // Closing an already-released page must not hide the render result.
        }
      }
    },
    close() {
      try {
        document.destroy()
      } catch {
        // Best-effort release.
      }
      try {
        library.destroy()
      } catch {
        // Best-effort release.
      }
    },
  }
}
