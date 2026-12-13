/** Price scale math. Prices are integer units, so ticks and labels are exact. */

export interface PriceRange {
  min: number
  max: number
}

export class PriceScale {
  readonly range: PriceRange
  readonly height: number

  constructor(range: PriceRange, height: number) {
    this.range = range
    this.height = height
  }

  y(price: number): number {
    return ((this.range.max - price) / (this.range.max - this.range.min)) * this.height
  }

  price(y: number): number {
    return this.range.max - (y / this.height) * (this.range.max - this.range.min)
  }
}

/** Pad a low/high pair. Flat data still gets a readable band of at least `minSpan` units. */
export function padRange(low: number, high: number, minSpan: number, pad = 0.1): PriceRange {
  const span = Math.max(high - low, minSpan)
  const mid = (high + low) / 2
  return { min: mid - span * (0.5 + pad), max: mid + span * (0.5 + pad) }
}

/**
 * Keep the current range while it still frames the data well.
 *
 * Expands at once when data would be clipped. Contracts only when the data fills less
 * than 55% of the height. Without this, every live tick that sets a new high would
 * shift the whole chart by a few pixels.
 */
export function holdRange(previous: PriceRange | null, low: number, high: number, minSpan: number): PriceRange {
  const fresh = padRange(low, high, minSpan)
  if (!previous) return fresh
  const span = previous.max - previous.min
  const clipped = low < previous.min + span * 0.02 || high > previous.max - span * 0.02
  const loose = (Math.max(high - low, minSpan)) / span < 0.55
  return clipped || loose ? fresh : previous
}

/** Ticks on 1, 2 or 5 times a power of ten, at least `minPx` apart. */
export function priceTicks(scale: PriceScale, minPx: number): number[] {
  const { min, max } = scale.range
  const raw = ((max - min) / scale.height) * minPx
  const power = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1))))
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? 10 * power)
  const ticks: number[] = []
  for (let i = Math.ceil(min / step); i * step <= max && ticks.length < 100; i++) ticks.push(i * step)
  return ticks
}

/** 4808062 with precision 2 becomes "48,080.62". */
export function formatPrice(units: number, precision: number, group = true): string {
  const rounded = Math.round(units)
  const digits = Math.abs(rounded).toString().padStart(precision + 1, '0')
  const whole = digits.slice(0, digits.length - precision)
  const fraction = precision ? `.${digits.slice(-precision)}` : ''
  const grouped = group ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : whole
  return `${rounded < 0 ? '−' : ''}${grouped}${fraction}`
}

export const formatSigned = (units: number, precision: number): string =>
  units > 0 ? `+${formatPrice(units, precision)}` : formatPrice(units, precision)
