import { useBuffering } from '../lib/pos'

/** Кольцо вокруг кнопки «играть», пока трек грузится. Кнопка — relative; tone — цвет кольца (по умолчанию акцент: заметен на любой теме и любом фоне кнопки) */
export function BufferRing({ on = true, tone = 'border-red' }: { on?: boolean; tone?: string }) {
  const buffering = useBuffering((s) => s.buffering)
  if (!on || !buffering) return null
  return <span aria-hidden className={`pointer-events-none absolute -inset-[4px] animate-spin rounded-full border-2 border-t-transparent [animation-duration:900ms] ${tone}`} />
}
