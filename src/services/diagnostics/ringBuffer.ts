/**
 * 固定容量环形缓冲（P3-e）：纯实现，无时钟、无 IO、无全局。
 * 满了再 push 就覆盖最旧一条，并把 droppedCount 加一（让导出时能说「丢了多少」）。
 */
import type { LogRingBufferPort } from './ports.js'

export const createRingBuffer = <T>(capacity: number): LogRingBufferPort<T> => {
  if (!Number.isInteger(capacity) || capacity < 1) {
    throw new RangeError('ring buffer capacity must be a positive integer')
  }
  const slots: (T | undefined)[] = new Array<T | undefined>(capacity).fill(undefined)
  let head = 0
  let size = 0
  let dropped = 0

  return {
    capacity,
    get size() {
      return size
    },
    get droppedCount() {
      return dropped
    },
    push(item) {
      if (size === capacity) {
        slots[head] = item
        head = (head + 1) % capacity
        dropped += 1
        return
      }
      slots[(head + size) % capacity] = item
      size += 1
    },
    toArray() {
      const out: T[] = []
      for (let i = 0; i < size; i += 1) {
        out.push(slots[(head + i) % capacity] as T)
      }
      return out
    },
    removeOldest(count) {
      const n = Number.isFinite(count) ? Math.max(0, Math.min(size, Math.floor(count))) : 0
      for (let i = 0; i < n; i += 1) {
        slots[(head + i) % capacity] = undefined
      }
      head = (head + n) % capacity
      size -= n
      return n
    },
    clear() {
      slots.fill(undefined)
      head = 0
      size = 0
    },
  }
}
