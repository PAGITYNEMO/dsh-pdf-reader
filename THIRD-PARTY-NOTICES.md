# Third-party notices

This bundle vendors or depends on the following third-party components. They
are used unmodified; the plugin only drives them.

## pdf.js (pdfjs-dist 5.4.296)

- Copyright: Mozilla Foundation and pdf.js contributors.
- License: Apache License 2.0. Full text: `vendor/LICENSE-pdfjs.txt`.
- Files: `vendor/pdf.mjs`, `vendor/pdf.worker.mjs`, `vendor/standard_fonts/`,
  `vendor/cmaps/`.
- Source: https://github.com/mozilla/pdf.js

## PDFium (@hyzyla/pdfium 3.0.1)

- Wrapper: MIT, Copyright Yevhenii Hyzyla. Full text:
  `vendor/pdfium/LICENSE.md`.
- Engine: PDFium, BSD-3-Clause, Copyright Google Inc. and the PDFium authors.
- Bundled WASM and third-party notices:
  `vendor/pdfium/pdfium.wasm`, `vendor/pdfium/THIRD_PARTY_NOTICES.md`.
- Source: https://github.com/hyzyla/pdfium and
  https://pdfium.googlesource.com/pdfium/

## Tesseract.js (7.0.0) and tesseract.js-core (7.0.0)

- License: Apache License 2.0. Full texts:
  `vendor/LICENSE-tesseractjs.txt`, `vendor/LICENSE-tesseractjs-core.txt`.
- Tesseract.js runs as a Node dependency in `node_modules/`, not copied into
  `vendor/`; its own dependencies keep their package licenses (MIT/Apache-2.0).
- Source: https://github.com/naptha/tesseract.js

## Tesseract language data (tessdata_fast)

- Files: `lang/chi_sim.traineddata`, `lang/eng.traineddata`.
- License: Apache License 2.0. Full text: `lang/LICENSE-tessdata.txt`.
- Source: https://github.com/tesseract-ocr/tessdata_fast

## Fonts and CMaps inside pdf.js

The font and CMap data shipped inside pdf.js keep their own license files:

- `vendor/standard_fonts/LICENSE_FOXIT` — Foxit fonts.
- `vendor/standard_fonts/LICENSE_LIBERATION` — Liberation fonts
  (SIL Open Font License).
- `vendor/cmaps/LICENSE` — Adobe CMap data.

These files are redistributed unchanged together with the resources they cover.

## No modifications

No third-party source was modified. The plugin's own code lives in `index.js`
and `lib/`; `lib/vendor.js` only supplies text-mode initialization stubs and
loads the pdf.js build above.
