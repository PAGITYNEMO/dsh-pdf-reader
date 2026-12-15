/**
 * OCR engine bridge: Tesseract.js (WASM) with bundled language data.
 *
 * The dependency is loaded lazily so a profile that only reads digital PDFs
 * never pays the worker startup cost. `cacheMethod: 'none'` keeps Tesseract
 * from writing traineddata copies into the host process working directory;
 * language files ship in `../lang`.
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const LANGUAGE_DIRECTORY = path.resolve(fileURLToPath(new URL('../lang/', import.meta.url)))

/** Language data bundled with this plugin. */
export const OCR_LANGUAGES = Object.freeze(['chi_sim', 'eng'])
/** Chinese first: mixed CJK/English scans segment better in this order. */
export const DEFAULT_OCR_LANGUAGE = 'chi_sim+eng'

/**
 * Start one Tesseract worker for the given languages.
 * @param {string[]} languages - bundled language codes, without duplicates.
 * @returns {Promise<any>} the tesseract.js worker.
 */
export async function createOcrWorker(languages) {
  let tesseract
  try {
    tesseract = require('tesseract.js')
  } catch (error) {
    throw new Error(
      `the OCR engine is not installed (${String(error?.message ?? error)}); `
      + 'run "pnpm install" in the plugin directory',
    )
  }

  return tesseract.createWorker(languages.join('+'), tesseract.OEM.LSTM_ONLY, {
    langPath: LANGUAGE_DIRECTORY,
    gzip: false,
    cacheMethod: 'none',
    logger: () => {},
    errorHandler: () => {},
  })
}

/**
 * Recognize text in one grayscale PNG.
 * @param {any} worker - a worker returned by {@link createOcrWorker}.
 * @param {Buffer} png - the page image.
 * @returns {Promise<string>} recognized text.
 */
export async function recognizePng(worker, png) {
  const { data } = await worker.recognize(png)
  return typeof data?.text === 'string' ? data.text : ''
}
