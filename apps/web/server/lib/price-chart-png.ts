/** SVG → PNG scaled to `widthPx`. The chart SVG carries no text, so no fonts are loaded. */
export async function rasterizeSvg(svg: string, widthPx: number): Promise<Buffer> {
  // Native library, loaded here because the alerts task runs every minute and rarely draws.
  const { Resvg } = await import('@resvg/resvg-js')
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: widthPx },
    font: { loadSystemFonts: false },
  })
  return resvg.render().asPng()
}
