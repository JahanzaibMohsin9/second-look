import type { CandleBatch, Face, Scene, Tone } from '../core/scene.ts'

export interface Theme {
  background: string
  colors: Record<Tone, string>
  fonts: Record<Face, string>
}

const sans = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif'
const fonts: Theme['fonts'] = { axis: `11px ${sans}`, body: `12px ${sans}`, strong: `600 12px ${sans}` }

export const darkTheme: Theme = {
  background: '#111315',
  fonts,
  colors: {
    grid: '#1c1f23', border: '#2b2f35', axis: '#8d929b', text: '#e9e6df', muted: '#8d929b',
    up: '#35b89f', down: '#f0695f', flat: '#a7abb3', unknown: '#7d828b',
    upSoft: 'rgba(53,184,159,.24)', downSoft: 'rgba(240,105,95,.24)', flatSoft: 'rgba(167,171,179,.24)',
    gap: 'rgba(141,146,155,.34)', offline: 'rgba(232,176,75,.42)', revised: '#e8b04b',
    enter: 'rgba(116,160,255,.17)', leave: 'rgba(141,146,155,.13)', bracket: '#e9e6df',
    cross: '#6c727c', label: '#383d45', labelText: '#ffffff', veil: 'rgba(233,230,223,.07)',
  },
}

export const lightTheme: Theme = {
  background: '#fbfaf7',
  fonts,
  colors: {
    grid: '#efece5', border: '#dcd8ce', axis: '#6b6e73', text: '#1d1f22', muted: '#6b6e73',
    up: '#12806d', down: '#c9403a', flat: '#6f747c', unknown: '#8a8e95',
    upSoft: 'rgba(18,128,109,.18)', downSoft: 'rgba(201,64,58,.18)', flatSoft: 'rgba(111,116,124,.18)',
    gap: 'rgba(107,110,115,.34)', offline: 'rgba(176,112,12,.42)', revised: '#b0700c',
    enter: 'rgba(48,96,214,.12)', leave: 'rgba(107,110,115,.12)', bracket: '#1d1f22',
    cross: '#9a9da2', label: '#3a3d42', labelText: '#ffffff', veil: 'rgba(29,31,34,.05)',
  },
}

/** Executes a scene on one canvas. Knows nothing about candles in time or price. */
export class Painter {
  readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D
  private theme: Theme
  private ratio = 1
  private patterns = new Map<string, CanvasPattern | string>()

  constructor(canvas: HTMLCanvasElement, theme: Theme, opaque: boolean) {
    const ctx = canvas.getContext('2d', { alpha: !opaque })
    if (!ctx) throw new Error('second-look: Canvas 2D is not available')
    this.canvas = canvas
    this.ctx = ctx
    this.theme = theme
  }

  setTheme(theme: Theme): void {
    this.theme = theme
    this.patterns.clear()
  }

  /** Resizing clears a canvas, so it only happens when the size really changed. */
  resize(width: number, height: number, ratio: number): void {
    const w = Math.max(1, Math.round(width * ratio))
    const h = Math.max(1, Math.round(height * ratio))
    if (ratio !== this.ratio) this.patterns.clear()
    this.ratio = ratio
    if (this.canvas.width !== w) this.canvas.width = w
    if (this.canvas.height !== h) this.canvas.height = h
  }

  measure(text: string, face: Face): number {
    this.ctx.font = this.theme.fonts[face]
    return this.ctx.measureText(text).width
  }

  paint(scene: Scene, background: boolean): void {
    const { ctx, canvas, ratio: r, theme } = this
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    if (background) {
      ctx.fillStyle = theme.background
      ctx.fillRect(0, 0, canvas.width, canvas.height)
    } else ctx.clearRect(0, 0, canvas.width, canvas.height)
    let clipped = false
    for (const op of scene) {
      switch (op.op) {
        case 'clip':
          if (clipped) ctx.restore()
          clipped = op.rect !== null
          if (op.rect) {
            const [x, y, w, h] = op.rect
            ctx.save()
            ctx.beginPath()
            ctx.rect(Math.round(x * r), Math.round(y * r), Math.round(w * r), Math.round(h * r))
            ctx.clip()
          }
          break
        case 'rect':
        case 'hatch':
          ctx.fillStyle = op.op === 'rect' ? theme.colors[op.tone] : this.hatching(theme.colors[op.tone])
          for (let i = 0; i < op.data.length; i += 4) {
            const x = Math.round(op.data[i] * r)
            const y = Math.round(op.data[i + 1] * r)
            ctx.fillRect(x, y, Math.max(1, Math.round((op.data[i] + op.data[i + 2]) * r) - x), Math.max(1, Math.round((op.data[i + 1] + op.data[i + 3]) * r) - y))
          }
          break
        case 'line': {
          const width = Math.max(1, Math.round(op.width * r))
          // Straight lines sit on whole device pixels. An odd width needs a half pixel shift.
          const snap = (n: number): number => Math.round(n * r - (width % 2) / 2) + (width % 2) / 2
          ctx.strokeStyle = theme.colors[op.tone]
          ctx.lineWidth = width
          ctx.setLineDash(op.dash ? [op.dash * r, op.dash * r] : [])
          ctx.beginPath()
          for (let i = 0; i < op.data.length; i += 4) {
            ctx.moveTo(snap(op.data[i]), snap(op.data[i + 1]))
            ctx.lineTo(snap(op.data[i + 2]), snap(op.data[i + 3]))
          }
          ctx.stroke()
          ctx.setLineDash([])
          break
        }
        case 'candles':
          this.candles(op)
          break
        case 'text':
          ctx.save()
          ctx.scale(r, r)
          ctx.font = theme.fonts[op.face]
          ctx.fillStyle = theme.colors[op.tone]
          ctx.textAlign = op.align
          ctx.textBaseline = 'middle'
          for (const item of op.items) ctx.fillText(item.s, item.x, item.y + 0.5)
          ctx.restore()
      }
    }
    if (clipped) ctx.restore()
  }

  /** Wick and body share a centre at any pixel ratio, because their widths have equal parity. */
  private candles(batch: CandleBatch): void {
    const { ctx, ratio: r } = this
    const color = this.theme.colors[batch.tone]
    const wick = Math.max(1, Math.floor(r))
    let body = Math.max(wick, Math.round(batch.width * r))
    if ((body - wick) % 2) body--
    const solid = batch.style === 'solid' || body < wick * 4
    const fill = solid ? color : batch.style === 'partial' ? this.hatching(color) : null
    const { data } = batch
    ctx.fillStyle = color
    ctx.strokeStyle = color
    ctx.lineWidth = wick
    ctx.beginPath()
    for (let i = 0; i < data.length; i += 5) {
      const x = Math.round(data[i] * r - wick / 2)
      const high = Math.round(data[i + 1] * r)
      const top = Math.round(data[i + 2] * r)
      const bottom = Math.max(top + wick, Math.round(data[i + 3] * r))
      const low = Math.round(data[i + 4] * r)
      if (top > high) ctx.rect(x, high, wick, top - high)
      if (low > bottom) ctx.rect(x, bottom, wick, low - bottom)
      if (solid) ctx.rect(x - (body - wick) / 2, top, body, bottom - top)
    }
    ctx.fill()
    if (solid) return
    for (let i = 0; i < data.length; i += 5) {
      const x = Math.round(data[i] * r - wick / 2) - (body - wick) / 2
      const top = Math.round(data[i + 2] * r)
      const height = Math.max(wick, Math.round(data[i + 3] * r) - top)
      if (fill) {
        ctx.fillStyle = fill
        ctx.fillRect(x, top, body, height)
      }
      if (height > wick * 2) ctx.strokeRect(x + wick / 2, top + wick / 2, body - wick, height - wick)
      else {
        ctx.fillStyle = color
        ctx.fillRect(x, top, body, height)
      }
    }
  }

  private hatching(color: string): CanvasPattern | string {
    const cached = this.patterns.get(color)
    if (cached) return cached
    const size = Math.max(4, Math.round(6 * this.ratio))
    const tile = this.canvas.ownerDocument.createElement('canvas')
    tile.width = tile.height = size
    const ctx = tile.getContext('2d')
    let pattern: CanvasPattern | string = color
    if (ctx) {
      ctx.strokeStyle = color
      ctx.lineWidth = Math.max(1, this.ratio)
      ctx.beginPath()
      for (const shift of [-size, 0, size]) {
        ctx.moveTo(shift - 1, size + 1)
        ctx.lineTo(shift + size + 1, -1)
      }
      ctx.stroke()
      pattern = this.ctx.createPattern(tile, 'repeat') ?? color
    }
    this.patterns.set(color, pattern)
    return pattern
  }

  destroy(): void {
    this.patterns.clear()
    // Frees the backing store now instead of whenever the element is collected.
    this.canvas.width = this.canvas.height = 0
    this.canvas.remove()
  }
}
