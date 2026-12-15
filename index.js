/**
 * Registers the `pdf_read` tool for every agent in this profile.
 *
 * The plugin owns one tool registration on its own context, so disabling the
 * bundle removes the tool and enabling it adds it back.
 */
import { createPdfTool } from './lib/tool.js'

export const inject = ['tools']

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(createPdfTool(ctx)))
}
