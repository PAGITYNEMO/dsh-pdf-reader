/**
 * The model-facing `pdf_read` tool: argument validation, file loading, result
 * shaping, and the text the model actually reads.
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { PdfReadError, readPdf } from './read.js'
import { DEFAULT_OCR_LANGUAGE, OCR_LANGUAGES } from './ocr.js'

/** Default and accepted text budgets, in characters. */
const DEFAULT_MAX_CHARS = 30_000
const MIN_MAX_CHARS = 1_000
const MAX_MAX_CHARS = 200_000
/** Refuse PDFs above this size: pdf.js holds the whole file in memory. */
const MAX_PDF_BYTES = 128 * 1024 * 1024
/** One call extracts text only; two minutes is generous for a large document. */
const TOOL_TIMEOUT_MS = 120_000

const ALLOWED_ARGUMENTS = ['path', 'pages', 'password', 'max_chars', 'ocr', 'ocr_lang']

const PARAMETERS = {
  type: 'object',
  properties: {
    path: {
      type: 'string',
      description: 'PDF file path, absolute or relative to the session working directory.',
    },
    pages: {
      type: 'string',
      description: 'Pages to read: "all" (default), "3", "1-5", or "1,4,7-9". Pages past the end are clamped.',
    },
    password: {
      type: 'string',
      description: 'Password for an encrypted PDF. Omit for PDFs that open without one.',
    },
    max_chars: {
      type: 'integer',
      description: `Total text limit in characters, ${MIN_MAX_CHARS}-${MAX_MAX_CHARS}. Default ${DEFAULT_MAX_CHARS}. Raise it when a page was cut short.`,
    },
    ocr: {
      type: 'string',
      enum: ['auto', 'always', 'never'],
      description: 'When to OCR: "auto" (default) reads pages without a usable text layer, "always" re-OCRs every selected page, "never" uses only the text layer.',
    },
    ocr_lang: {
      type: 'string',
      description: `OCR languages, joined by "+": ${OCR_LANGUAGES.join(', ')}. Default "${DEFAULT_OCR_LANGUAGE}".`,
    },
  },
  required: ['path'],
  additionalProperties: false,
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    page_count: { type: 'integer' },
    pages: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          page: { type: 'integer' },
          text: { type: 'string' },
        },
        required: ['page', 'text'],
        additionalProperties: false,
      },
    },
    title: { type: 'string' },
    author: { type: 'string' },
    outline: { type: 'string' },
    ocr_pages: { type: 'array', items: { type: 'integer' } },
    truncated: { type: 'boolean' },
    next_page: { type: 'integer' },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['path', 'page_count', 'pages', 'truncated', 'warnings'],
  additionalProperties: false,
}

function argumentError(message) {
  return new PdfReadError(message, 'PDF_ARGUMENTS_INVALID')
}

function parseArguments(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw argumentError('Arguments must be an object.')
  }
  const unknown = Object.keys(args).filter((key) => !ALLOWED_ARGUMENTS.includes(key))
  if (unknown.length > 0) {
    throw argumentError(
      `Unknown argument${unknown.length === 1 ? '' : 's'} ${unknown.map((key) => `“${key}”`).join(', ')}. `
      + `This tool accepts: ${ALLOWED_ARGUMENTS.join(', ')}.`,
    )
  }

  if (typeof args.path !== 'string' || args.path.trim() === '') {
    throw argumentError('`path` must be a non-empty string.')
  }
  const pages = args.pages === undefined ? 'all' : args.pages
  if (typeof pages !== 'string' || pages.trim() === '') {
    throw argumentError('`pages` must be a string such as "all", "3", "1-5", or "1,4,7-9".')
  }
  if (args.password !== undefined && typeof args.password !== 'string') {
    throw argumentError('`password` must be a string.')
  }
  if (typeof args.password === 'string' && args.password.length > 1024) {
    throw argumentError('`password` is longer than 1024 characters.')
  }
  let maxChars = DEFAULT_MAX_CHARS
  if (args.max_chars !== undefined) {
    if (!Number.isInteger(args.max_chars) || args.max_chars < MIN_MAX_CHARS || args.max_chars > MAX_MAX_CHARS) {
      throw argumentError(
        `\`max_chars\` must be an integer from ${MIN_MAX_CHARS} to ${MAX_MAX_CHARS}.`,
      )
    }
    maxChars = args.max_chars
  }

  let ocr = 'auto'
  if (args.ocr !== undefined) {
    if (args.ocr !== 'auto' && args.ocr !== 'always' && args.ocr !== 'never') {
      throw argumentError('`ocr` must be "auto", "always", or "never".')
    }
    ocr = args.ocr
  }

  let ocrLanguages = DEFAULT_OCR_LANGUAGE.split('+')
  if (args.ocr_lang !== undefined) {
    if (typeof args.ocr_lang !== 'string') {
      throw argumentError('`ocr_lang` must be a string such as "chi_sim+eng".')
    }
    const languages = [...new Set(
      args.ocr_lang.toLowerCase().split('+').map((language) => language.trim()).filter(Boolean),
    )]
    if (languages.length === 0) {
      throw argumentError('`ocr_lang` must name at least one language.')
    }
    const unknownLanguages = languages.filter((language) => !OCR_LANGUAGES.includes(language))
    if (unknownLanguages.length > 0) {
      throw argumentError(
        `Unsupported OCR language${unknownLanguages.length === 1 ? '' : 's'} ${unknownLanguages.join(', ')}. `
        + `Bundled languages: ${OCR_LANGUAGES.join(', ')}.`,
      )
    }
    ocrLanguages = languages
  }

  return {
    path: args.path.trim(),
    pages,
    password: args.password === '' ? undefined : args.password,
    maxChars,
    ocr,
    ocrLanguages,
  }
}

/**
 * The current directory of the session that called the tool, when available.
 * `workingDirectory.ensure` is the Agent-typed method; `get` is the fast path.
 */
async function sessionDirectory(ctx, agent, signal) {
  if (!agent) return undefined
  const workingDirectory = ctx.get('workingDirectory')
  if (!workingDirectory) return undefined
  try {
    return workingDirectory.get(agent)
  } catch {
    try {
      return await workingDirectory.ensure(agent, signal)
    } catch {
      return undefined
    }
  }
}

function readErrorMessage(error, requestedPath) {
  const message = String(error?.message ?? error)
  if (/ENOENT|not found|no such file/i.test(message)) {
    return new PdfReadError(`PDF not found: ${requestedPath}`, 'PDF_NOT_FOUND')
  }
  return new PdfReadError(`Could not read ${requestedPath}: ${message}`, 'PDF_UNREADABLE')
}

/**
 * Load the complete PDF through the composed filesystem when the profile has
 * one, so path resolution and access policy match the other file tools.
 */
async function loadPdf(ctx, exec, requestedPath) {
  const signal = exec.signal
  const cwd = await sessionDirectory(ctx, exec.agent, signal)
  const fs = ctx.get('fs')

  if (fs) {
    let target
    try {
      target = await fs.resolve(requestedPath, cwd ? { cwd, signal } : { signal })
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      throw readErrorMessage(error, requestedPath)
    }
    const displayPath = target.displayPath || requestedPath

    let info
    try {
      info = await fs.stat(target, signal)
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      throw readErrorMessage(error, requestedPath)
    }
    if (!info) throw new PdfReadError(`PDF not found: ${displayPath}`, 'PDF_NOT_FOUND')
    if (info.type !== 'file') throw new PdfReadError(`Not a file: ${displayPath}`, 'PDF_NOT_A_FILE')
    if (typeof info.size === 'number' && info.size > MAX_PDF_BYTES) {
      throw new PdfReadError(
        `PDF is larger than the ${MAX_PDF_BYTES / (1024 * 1024)} MB limit: ${displayPath}`,
        'PDF_TOO_LARGE',
      )
    }

    let bytes
    try {
      bytes = await fs.readBytes(target, signal, MAX_PDF_BYTES)
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw error
      if (/FS_TOO_LARGE|too large/i.test(String(error?.code ?? error?.message ?? ''))) {
        throw new PdfReadError(
          `PDF is larger than the ${MAX_PDF_BYTES / (1024 * 1024)} MB limit: ${displayPath}`,
          'PDF_TOO_LARGE',
        )
      }
      throw readErrorMessage(error, requestedPath)
    }
    return { bytes, displayPath }
  }

  const absolute = path.isAbsolute(requestedPath)
    ? requestedPath
    : path.resolve(cwd ?? process.cwd(), requestedPath)
  let info
  try {
    info = await stat(absolute)
  } catch (error) {
    throw readErrorMessage(error, requestedPath)
  }
  if (!info.isFile()) throw new PdfReadError(`Not a file: ${absolute}`, 'PDF_NOT_A_FILE')
  if (info.size > MAX_PDF_BYTES) {
    throw new PdfReadError(
      `PDF is larger than the ${MAX_PDF_BYTES / (1024 * 1024)} MB limit: ${absolute}`,
      'PDF_TOO_LARGE',
    )
  }
  try {
    return { bytes: new Uint8Array(await readFile(absolute)), displayPath: absolute }
  } catch (error) {
    throw readErrorMessage(error, requestedPath)
  }
}

function formatPageList(pages) {
  const numbers = pages.map((page) => page.page)
  const ranges = []
  let start = numbers[0]
  let end = start
  for (let index = 1; index < numbers.length; index += 1) {
    const current = numbers[index]
    if (current === end + 1) {
      end = current
      continue
    }
    ranges.push(start === end ? String(start) : `${start}-${end}`)
    start = current
    end = current
  }
  ranges.push(start === end ? String(start) : `${start}-${end}`)
  return ranges.join(', ')
}

function render(_args, value) {
  const facts = [`${value.page_count} page${value.page_count === 1 ? '' : 's'}`]
  if (value.title) facts.push(`Title: ${value.title}`)
  if (value.author) facts.push(`Author: ${value.author}`)
  const lines = [`PDF: ${value.path}`, facts.join(' | ')]
  if (value.outline) lines.push('', 'Contents:', value.outline)
  if (value.warnings.length > 0) {
    lines.push('', 'Notes:')
    for (const warning of value.warnings) lines.push(`- ${warning}`)
  }

  lines.push('', `Pages read: ${formatPageList(value.pages)} of ${value.page_count}`)
  for (const page of value.pages) {
    lines.push('', `--- Page ${page.page} ---`, page.text.length > 0 ? page.text : '(no extractable text)')
  }
  if (value.next_page) {
    lines.push('', `Continue with pages="${value.next_page}".`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

async function execute(ctx, args, exec) {
  const options = parseArguments(args)
  const file = await loadPdf(ctx, exec, options.path)
  const result = await readPdf({
    bytes: file.bytes,
    password: options.password,
    pagesSpec: options.pages,
    maxChars: options.maxChars,
    signal: exec.signal,
    ocr: options.ocr,
    ocrLanguages: options.ocrLanguages,
  })

  const value = {
    path: file.displayPath,
    page_count: result.pageCount,
    pages: result.pages,
    truncated: result.truncated,
    warnings: result.warnings,
  }
  if (result.title) value.title = result.title
  if (result.author) value.author = result.author
  if (result.outline) value.outline = result.outline
  if (result.ocrPages?.length) value.ocr_pages = result.ocrPages
  if (result.nextPage) value.next_page = result.nextPage
  return value
}

/**
 * Build the tool definition registered on the plugin's context.
 * @param {import('cordis').Context} ctx - the plugin context.
 * @returns {Record<string, any>} a ToolDefinition.
 */
export function createPdfTool(ctx) {
  return {
    name: 'pdf_read',
    description:
      'Read a PDF file\'s text page by page. Returns page-marked text plus the outline, title, and author when the PDF has them. '
      + 'Pages without a text layer are OCR\'d automatically in Chinese and English, so scans are readable too. '
      + 'Output is capped by max_chars and reports which page to continue from.',
    parameters: PARAMETERS,
    output: { schema: OUTPUT_SCHEMA, render },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    execute: (args, exec) => execute(ctx, args, exec),
  }
}
