import { Pause, Play } from 'lucide-react'
import { useMemo } from 'react'
import { t as tx } from '../i18n'
import { useStore } from '../store'

/**
 * Большая красная кнопка слева от поиска («Треки», плейлист): играть то, что на экране.
 * Сейчас играет трек из этого списка — кнопка становится «Паузой» и дальше просто ставит на паузу / продолжает,
 * а не запускает список сначала
 */
export function ListPlayButton({ ids, onPlay }: { ids: string[]; onPlay: () => void }) {
  const set = useMemo(() => new Set(ids), [ids])
  const mine = useStore((s) => !!s.currentId && set.has(s.currentId))
  const playing = useStore((s) => s.playing)
  const on = mine && playing
  const Icon = on ? Pause : Play
  return (
    <button
      onClick={() => (mine ? useStore.getState().toggle() : onPlay())}
      disabled={!ids.length}
      title={tx(on ? 'common.pause' : 'common.play')}
      aria-label={tx(on ? 'common.pause' : 'common.play')}
      className="grid h-[60px] w-[60px] shrink-0 place-items-center rounded-full bg-red text-on-red shadow-md transition-transform active:scale-95 disabled:opacity-40"
    >
      <Icon key={String(on)} size={22} fill="currentColor" className={on ? 'pop' : 'pop ml-0.5'} />
    </button>
  )
}
