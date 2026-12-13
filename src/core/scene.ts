/**
 * Drawing instructions. The core decides what to draw and where, a painter only draws.
 *
 * Every platform implements these six operations and nothing else. Positions are
 * logical pixels as floats. Colours are names, so a theme never reaches the core.
 * Batches hold flat number arrays, so there is no object per candle.
 */

export type Tone =
  | 'grid' | 'border' | 'axis' | 'text' | 'muted'
  | 'up' | 'down' | 'flat' | 'unknown'
  | 'upSoft' | 'downSoft' | 'flatSoft'
  | 'gap' | 'offline' | 'revised'
  | 'enter' | 'leave' | 'bracket'
  | 'cross' | 'label' | 'labelText' | 'veil'

export type Face = 'axis' | 'body' | 'strong'

export type CandleStyle =
  /** Complete. */
  | 'solid'
  /** Complete, but its direction depends on where the clock starts. */
  | 'hollow'
  /** Some base bars are missing. */
  | 'partial'

export interface CandleBatch {
  op: 'candles'
  tone: Tone
  style: CandleStyle
  width: number
  /** centre x, high, body top, body bottom, low per candle */
  data: number[]
}

export type Op =
  | CandleBatch
  /** x, y, w, h per rectangle */
  | { op: 'rect'; tone: Tone; data: number[] }
  /** Diagonal hatching inside x, y, w, h */
  | { op: 'hatch'; tone: Tone; data: number[] }
  /** x1, y1, x2, y2 per segment. `dash` is the dash length, 0 for a solid line. */
  | { op: 'line'; tone: Tone; width: number; dash: number; data: number[] }
  /** y is the vertical middle of the text */
  | { op: 'text'; tone: Tone; face: Face; align: 'left' | 'center' | 'right'; items: { x: number; y: number; s: string }[] }
  /** Restrict following operations to a rectangle, or lift the restriction with null. */
  | { op: 'clip'; rect: [number, number, number, number] | null }

export type Scene = Op[]

/** Text width in logical pixels. The only thing the core asks of its platform. */
export type Measure = (text: string, face: Face) => number
