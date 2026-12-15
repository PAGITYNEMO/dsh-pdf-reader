/**
 * Turns PDF bytes into page-addressable text.
 *
 * The text engine is the vendored pdf.js build in `../vendor`; pages without a
 * text layer are rasterized with PDFium and read by the bundled Tesseract
 * worker. This module owns the model-facing concerns around both: page
 * selection, a bounded text budget, reading-order reconstruction, outline page
 * numbers, OCR policy, and error messages that say what the caller can do next.
 */
import { cMapDirectory, loadPdfjs, standardFontDirectory } from './vendor.js'
import { createOcrWorker, recognizePng } from './ocr.js'
import { openRasterDocument } from './raster.js'

/** Outline entries kept in the model-visible result. */
const MAX_OUTLINE_ENTRIES = 80
/** Longest metadata value kept in the model-visible result. */
const MAX_METADATA_CHARS = 300
/** Line/word gap thresholds, in multiples of the font height. */
const LINE_JUMP = 0.5
const WORD_GAP = 0.18
/** OCR renders pages at 3x (216 DPI): small CJK glyphs stay crisp. */
const OCR_SCALE = 3
/** Soft ceiling for OCR work in one call; the tool's own timeout is higher. */
const OCR_TIME_BUDGET_MS = 75_000
/** A text layer shorter than this is treated as missing (scan with a stamp). */
const MIN_TEXT_LAYER_CHARS = 24

const CJK_CHAR = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/

/** A failure whose message is safe and useful to show the model verbatim. */
export class PdfReadError extends Error {
  constructor(message, code = 'PDF_READ_FAILED') {
    super(message)
    this.name = 'PdfReadError'
    this.code = code
  }
}

function isCjk(value) {
  return typeof value === 'string' && value.length > 0 && CJK_CHAR.test(value[0])
}

function abortError() {
  const error = new Error('PDF reading was cancelled.')
  error.name = 'AbortError'
  return error
}

/**
 * Parse a page selection like `all`, `3`, `1-5`, or `1,4,7-9`.
 *
 * Ranges past the last page are clamped (with a warning); a selection that
 * starts past the end is an error, because returning an empty result would
 * hide the caller's mistake.
 * @param {string} spec - the requested selection.
 * @param {number} totalPages - the document's page count.
 * @returns {{ pages: number[], clamped: boolean }} sorted, unique page numbers.
 */
export function selectPages(spec, totalPages) {
  const raw = String(spec ?? 'all').trim()
  if (raw === '' || raw.toLowerCase() === 'all') {
    return {
      pages: Array.from({ length: totalPages }, (_, index) => index + 1),
      clamped: false,
    }
  }

  const selected = new Set()
  let clamped = false
  for (const token of raw.split(/[,\s]+/)) {
    if (token === '') continue
    const match = /^(\d+)(?:-(\d*))?$/.exec(token)
    if (!match) {
      throw new PdfReadError(
        `Invalid pages value “${spec}”. Use "all", "3", "1-5", or "1,4,7-9".`,
        'PDF_PAGES_INVALID',
      )
    }
    const start = Number(match[1])
    const openEnded = match[2] === ''
    let end = match[2] === undefined ? start : (openEnded ? totalPages : Number(match[2]))
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) {
      throw new PdfReadError(
        `Invalid page range “${token}”. Pages start at 1.`,
        'PDF_PAGES_INVALID',
      )
    }
    if (start > end) {
      throw new PdfReadError(
        `Invalid page range “${token}”: its start is after its end.`,
        'PDF_PAGES_INVALID',
      )
    }
    if (start > totalPages) {
      throw new PdfReadError(
        `Page ${start} does not exist: this PDF has ${totalPages} page${totalPages === 1 ? '' : 's'}.`,
        'PDF_PAGE_OUT_OF_RANGE',
      )
    }
    if (end > totalPages) {
      end = totalPages
      clamped = true
    }
    for (let page = start; page <= end; page += 1) selected.add(page)
  }

  if (selected.size === 0) {
    throw new PdfReadError('The pages value selected no pages.', 'PDF_PAGES_INVALID')
  }
  return { pages: [...selected].sort((a, b) => a - b), clamped }
}

function tidyText(text) {
  return text
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\f/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function pageRangeLabel(numbers) {
  if (numbers.length === 0) return ''
  const labels = []
  let start = numbers[0]
  let end = start
  for (let index = 1; index < numbers.length; index += 1) {
    if (numbers[index] === end + 1) {
      end = numbers[index]
      continue
    }
    labels.push(start === end ? String(start) : `${start}-${end}`)
    start = numbers[index]
    end = start
  }
  labels.push(start === end ? String(start) : `${start}-${end}`)
  return labels.join(', ')
}

/**
 * Reconstruct readable text from one page's text items.
 *
 * Items arrive in content-stream order, which is also the order most producers
 * use for reading order (including two-column layouts). Line ends come from
 * pdf.js's `hasEOL` flag and from vertical jumps, while horizontal gaps become
 * spaces except between CJK characters.
 * @param {any} page - a pdf.js page proxy.
 * @returns {Promise<string>} the page text.
 */
export async function extractPageText(page) {
  const content = await page.getTextContent({ includeMarkedContent: false })
  const parts = []
  let previous = null

  for (const item of content.items) {
    if (typeof item.str !== 'string') continue
    if (item.str.length === 0) {
      if (item.hasEOL) parts.push('\n')
      continue
    }

    const transform = Array.isArray(item.transform) ? item.transform : null
    const x = transform ? Number(transform[4]) || 0 : 0
    const y = transform ? Number(transform[5]) || 0 : 0
    const height = Number(item.height) > 0
      ? Number(item.height)
      : (transform ? Math.hypot(transform[2], transform[3]) : 10) || 10
    const width = Number(item.width) || 0

    if (previous) {
      const jumpedLine = Math.abs(y - previous.y) > Math.max(height, previous.height) * LINE_JUMP
      if (jumpedLine) {
        if (parts[parts.length - 1] !== '\n') parts.push('\n')
      } else {
        const gap = x - previous.endX
        const joinedCjk = isCjk(previous.str.at(-1)) && isCjk(item.str[0])
        const alreadySpaced = previous.str.endsWith(' ') || item.str.startsWith(' ')
        if (gap > Math.max(1, height * WORD_GAP) && !joinedCjk && !alreadySpaced) {
          parts.push(' ')
        }
      }
    }

    parts.push(item.str)
    if (item.hasEOL) {
      if (parts[parts.length - 1] !== '\n') parts.push('\n')
      previous = null
    } else {
      previous = { x, y, height, endX: x + width, str: item.str }
    }
  }

  return tidyText(parts.join(''))
}

function cleanMetadata(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed.length > MAX_METADATA_CHARS
    ? `${trimmed.slice(0, MAX_METADATA_CHARS)}…`
    : trimmed
}

/**
 * Read the document outline, resolving each destination to a 1-based page.
 * Entries without a resolvable page keep their title and no page suffix.
 * @param {any} doc - the pdf.js document proxy.
 * @returns {Promise<string>} indented outline lines, or an empty string.
 */
async function readOutline(doc) {
  let outline
  try {
    outline = await doc.getOutline()
  } catch {
    return ''
  }
  if (!Array.isArray(outline) || outline.length === 0) return ''

  const lines = []
  const append = async (items, depth) => {
    for (const item of items) {
      if (lines.length >= MAX_OUTLINE_ENTRIES) return
      const title = cleanMetadata(item?.title)
      if (title) {
        let pageNumber = null
        try {
          let destination = item.dest
          if (typeof destination === 'string') destination = await doc.getDestination(destination)
          if (Array.isArray(destination) && destination.length > 0) {
            const reference = destination[0]
            pageNumber = Number.isInteger(reference)
              ? reference + 1
              : (await doc.getPageIndex(reference)) + 1
          }
        } catch {
          pageNumber = null
        }
        lines.push(`${'  '.repeat(Math.min(depth, 4))}${title}${pageNumber ? ` — p.${pageNumber}` : ''}`)
      }
      if (Array.isArray(item?.items) && item.items.length > 0) {
        await append(item.items, depth + 1)
      }
      if (lines.length >= MAX_OUTLINE_ENTRIES) return
    }
  }
  await append(outline, 0)
  return lines.join('\n')
}

function translateEngineError(error) {
  if (error instanceof PdfReadError) return error
  switch (error?.name) {
    case 'PasswordException':
      return new PdfReadError(
        error.code === 2
          ? 'Incorrect PDF password.'
          : 'This PDF is encrypted. Pass its password with the `password` parameter.',
        'PDF_PASSWORD_REQUIRED',
      )
    case 'InvalidPDFException':
      return new PdfReadError('This file is not a valid PDF, or it is damaged.', 'PDF_INVALID')
    case 'AbortException':
      return abortError()
    default:
      return error
  }
}

/**
 * Extract selected pages within a character budget, OCR-ing pages that have no
 * usable text layer.
 * @param {object} options - read options.
 * @param {Uint8Array} options.bytes - the complete PDF file.
 * @param {string} [options.password] - password for an encrypted PDF.
 * @param {string} [options.pagesSpec] - `all` or a page/range list.
 * @param {number} options.maxChars - total text character budget.
 * @param {AbortSignal} [options.signal] - cancellation.
 * @param {'auto'|'always'|'never'} [options.ocr] - when to run OCR.
 * @param {string[]} [options.ocrLanguages] - Tesseract languages to load.
 * @returns {Promise<object>} page texts, metadata, outline, OCR pages, and warnings.
 */
export async function readPdf({
  bytes,
  password,
  pagesSpec = 'all',
  maxChars,
  signal,
  ocr = 'never',
  ocrLanguages = ['chi_sim', 'eng'],
}) {
  const ocrMode = ocr === 'auto' || ocr === 'always' ? ocr : 'never'
  // pdf.js rejects Node Buffers by name. When OCR is possible the bytes must
  // also survive for PDFium, so give pdf.js its own copy in that case.
  const data = ocrMode === 'never'
    && bytes instanceof Uint8Array
    && bytes.constructor === Uint8Array
    ? bytes
    : new Uint8Array(bytes)
  const pdfjs = await loadPdfjs()
  const warnings = []
  const ocrPages = []
  let doc
  let raster
  let ocrWorker
  let ocrEngineError
  let rasterError
  let ocrStartedAt = 0
  let ocrAttempted = false
  let pageFailureWarnings = 0

  try {
    doc = await pdfjs.getDocument({
      data,
      password: password || undefined,
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      standardFontDataUrl: standardFontDirectory(),
      cMapUrl: cMapDirectory(),
      cMapPacked: true,
      verbosity: 0,
    }).promise

    if (signal?.aborted) throw abortError()
    if (!Number.isInteger(doc.numPages) || doc.numPages < 1) {
      throw new PdfReadError('This PDF has no pages.', 'PDF_EMPTY')
    }

    const selection = selectPages(pagesSpec, doc.numPages)
    if (selection.clamped) {
      warnings.push(
        `Page numbers past the end were clamped: this PDF has ${doc.numPages} pages.`,
      )
    }

    const pages = []
    let used = 0
    let truncated = false
    let nextPage

    for (const pageNumber of selection.pages) {
      if (signal?.aborted) throw abortError()
      let page
      let text = ''
      try {
        page = await doc.getPage(pageNumber)
        text = await extractPageText(page)
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw abortError()
        warnings.push(`Page ${pageNumber} could not be read: ${String(error?.message ?? error)}`)
        continue
      } finally {
        try {
          await page?.cleanup()
        } catch {
          // A failed cleanup must not hide the page text we already have.
        }
      }

      const thinText = text.trim().length
      const shouldOcr = ocrMode === 'always'
        || (ocrMode === 'auto' && thinText < MIN_TEXT_LAYER_CHARS)

      if (shouldOcr) {
        ocrAttempted = true
        if (ocrStartedAt === 0) ocrStartedAt = Date.now()
        if (Date.now() - ocrStartedAt > OCR_TIME_BUDGET_MS) {
          truncated = true
          nextPage = pageNumber
          warnings.push(
            `OCR reached its time budget before page ${pageNumber}; continue with pages="${pageNumber}".`,
          )
          break
        }

        if (!ocrWorker && !ocrEngineError) {
          try {
            ocrWorker = await createOcrWorker(ocrLanguages)
          } catch (error) {
            if (error?.name === 'AbortError' || signal?.aborted) throw abortError()
            ocrEngineError = error
            warnings.push(
              `OCR is unavailable for this call: ${String(error?.message ?? error)}. `
              + 'Pages without a text layer are returned empty.',
            )
          }
        }

        if (ocrWorker) {
          try {
            if (!raster && !rasterError) {
              try {
                raster = await openRasterDocument(bytes, password)
              } catch (error) {
                rasterError = error
                warnings.push(
                  `Pages could not be rendered for OCR: ${String(error?.message ?? error)}.`,
                )
              }
            }
            if (raster) {
              const png = await raster.renderGrayPng(pageNumber, OCR_SCALE)
              const ocrText = tidyText(await recognizePng(ocrWorker, png))
              const useOcr = ocrText.length > 0
                && (ocrMode === 'always' || thinText < 8 || ocrText.length > thinText * 1.5)
              if (useOcr) {
                text = ocrText
                ocrPages.push(pageNumber)
              }
            }
          } catch (error) {
            if (error?.name === 'AbortError' || signal?.aborted) throw abortError()
            pageFailureWarnings += 1
            if (pageFailureWarnings <= 3) {
              warnings.push(`OCR failed on page ${pageNumber}: ${String(error?.message ?? error)}`)
            }
          }
        }
      }

      if (used + text.length > maxChars) {
        if (pages.length === 0) {
          pages.push({ page: pageNumber, text: text.slice(0, maxChars) })
          truncated = true
          if (pageNumber < doc.numPages) nextPage = pageNumber + 1
          warnings.push(
            `Page ${pageNumber} is longer than max_chars and was cut short; call again with a larger max_chars to read it completely.`,
          )
        } else {
          // This page is not returned, so its OCR must not be reported either.
          if (ocrPages[ocrPages.length - 1] === pageNumber) ocrPages.pop()
          truncated = true
          nextPage = pageNumber
          warnings.push(`Stopped before page ${pageNumber} to stay within max_chars.`)
        }
        break
      }

      pages.push({ page: pageNumber, text })
      if (text.length === 0) {
        warnings.push(`Page ${pageNumber} has no extractable text.`)
      }
      used += text.length
    }

    if (pages.length === 0) {
      throw new PdfReadError(
        selection.pages.length === 0
          ? 'No pages were selected.'
          : 'None of the selected pages could be read.',
        'PDF_PAGES_UNREADABLE',
      )
    }

    if (ocrPages.length > 0) {
      warnings.push(
        `OCR (${ocrLanguages.join('+')}) was applied to page${ocrPages.length === 1 ? '' : 's'} ${pageRangeLabel(ocrPages)}.`,
      )
    }

    if (!pages.some((page) => page.text.length > 0)) {
      warnings.push(
        ocrAttempted
          ? 'No extractable text was found, even after OCR. The pages may be blank, or the scan too low quality for OCR.'
          : 'No extractable text was found on the selected pages. This is likely an image-only scan; retry with ocr="auto" (the default) to OCR it.',
      )
    }

    let title = ''
    let author = ''
    try {
      const { info } = await doc.getMetadata()
      title = cleanMetadata(info?.Title)
      author = cleanMetadata(info?.Author)
    } catch {
      // Metadata is optional; its absence never blocks text extraction.
    }

    let outline = ''
    try {
      outline = await readOutline(doc)
    } catch {
      outline = ''
    }

    return {
      pageCount: doc.numPages,
      pages,
      title,
      author,
      outline,
      ocrPages,
      truncated,
      nextPage,
      warnings,
    }
  } catch (error) {
    throw translateEngineError(error)
  } finally {
    if (ocrWorker) {
      try {
        await ocrWorker.terminate()
      } catch {
        // The worker may already be gone after a failed initialization.
      }
    }
    try {
      raster?.close()
    } catch {
      // Best-effort release.
    }
    if (doc) {
      try {
        await doc.destroy()
      } catch {
        // Nothing useful to do if an already-broken document fails to destroy.
      }
    }
  }
}
