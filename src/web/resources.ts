/**
 * Every listener, frame, timer and observer the chart uses is created here and nowhere else.
 * That makes `destroy()` one call, and makes "did it clean up?" a number you can read.
 */
export class Resources {
  private readonly releases = new Set<() => void>()
  private readonly counts = { listeners: 0, frames: 0, timers: 0, observers: 0 }
  private closed = false

  private own(kind: keyof Resources['counts'], release: () => void): () => void {
    this.counts[kind]++
    const once = (): void => {
      if (!this.releases.delete(once)) return
      this.counts[kind]--
      release()
    }
    this.releases.add(once)
    return once
  }

  listen<E extends Event>(target: EventTarget, type: string, handler: (event: E) => void, options: AddEventListenerOptions = {}): () => void {
    if (this.closed) return () => {}
    target.addEventListener(type, handler as EventListener, options)
    return this.own('listeners', () => target.removeEventListener(type, handler as EventListener, options))
  }

  frame(callback: (tick: number) => void): () => void {
    if (this.closed) return () => {}
    let done: () => void = () => {}
    const id = requestAnimationFrame((tick) => {
      done()
      callback(tick)
    })
    done = this.own('frames', () => cancelAnimationFrame(id))
    return done
  }

  timeout(callback: () => void, ms: number): () => void {
    if (this.closed) return () => {}
    let done: () => void = () => {}
    const id = setTimeout(() => {
      done()
      callback()
    }, ms)
    done = this.own('timers', () => clearTimeout(id))
    return done
  }

  observeSize(target: Element, callback: (width: number, height: number) => void): () => void {
    if (this.closed || typeof ResizeObserver === 'undefined') return () => {}
    const observer = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1].contentRect
      callback(box.width, box.height)
    })
    observer.observe(target)
    return this.own('observers', () => observer.disconnect())
  }

  count(): Readonly<{ listeners: number; frames: number; timers: number; observers: number }> {
    return { ...this.counts }
  }

  close(): void {
    this.closed = true
    for (const release of [...this.releases]) release()
  }
}
