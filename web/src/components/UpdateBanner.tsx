import { ArrowDownToLine, Server, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { t } from '../i18n'
import { api } from '../lib/api'
import { appUpdate, downloadUrl, skip, skipped, type AppKind } from '../lib/updates'
import { useStore } from '../store'
import { cx, IconBtn } from './ui'

type Notice = { id: 'app' | 'server'; v: string; url: string; kind?: AppKind }

/**
 * Плашка «Вышла новая версия» вверху Главной. Отдельно — про это приложение (телефон / ПК: кнопка «Скачать» — сразу
 * файл последнего релиза) и про сервер (его обновляет владелец — показываем только ему). На «Главной» закрывается крестиком
 * (до следующей версии); вверху «Настроек» — та же плашка без крестика: висит, пока не обновишься
 */
export function UpdateBanner({ className, closable }: { className?: string; closable?: boolean }) {
  const online = useStore((s) => s.conn === 'online')
  const owner = useStore((s) => s.me?.role === 'owner')
  const [list, setList] = useState<Notice[]>([])

  useEffect(() => {
    let live = true
    void appUpdate().then((u) => {
      if (live && u && !(closable && skipped(`app:${u.v}`))) setList((l) => [...l.filter((x) => x.id !== 'app'), { id: 'app', v: u.v, url: u.url, kind: u.kind }])
    })
    return () => {
      live = false
    }
  }, [closable])
  useEffect(() => {
    if (!online || !owner) return
    let live = true
    api<{ latest: { version: string; url: string } | null }>('/server/update').then(
      (r) => {
        const u = r.latest
        if (live && u && !(closable && skipped(`server:${u.version}`))) setList((l) => [...l.filter((x) => x.id !== 'server'), { id: 'server', v: u.version, url: u.url }])
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [online, owner, closable])

  if (!list.length) return null
  const close = (n: Notice) => {
    skip(`${n.id}:${n.v}`)
    setList((l) => l.filter((x) => x.id !== n.id))
  }
  return (
    <>
      {list.map((n) => (
        <section key={n.id} className={cx('widget rise flex items-start gap-3 p-4', className)}>
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-red text-on-red">
            {n.id === 'app' ? <ArrowDownToLine size={18} /> : <Server size={18} />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-medium">{t(n.id === 'app' ? 'upd.appTitle' : 'upd.serverTitle', { v: n.v })}</div>
            <div className="mt-0.5 text-xs leading-snug text-muted">
              {t(n.id === 'server' ? 'upd.serverHint' : n.kind === 'pc' ? 'upd.pcHint' : 'upd.phoneHint')}
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {n.kind && (
                <a href={downloadUrl(n.kind)} target="_blank" rel="noopener noreferrer" className="rounded-full bg-red px-4 py-2 text-sm text-on-red transition-transform active:scale-95">
                  {t('upd.download')}
                </a>
              )}
              <a
                href={n.url}
                target="_blank"
                rel="noopener noreferrer"
                className={cx('rounded-full px-4 py-2 text-sm transition-transform active:scale-95', n.kind ? 'bg-card-3' : 'bg-red text-on-red')}
              >
                {t('upd.whatsNew')}
              </a>
            </div>
          </div>
          {closable && (
            <IconBtn title={t('common.close')} onClick={() => close(n)} className="-me-1 -mt-1 h-9 w-9 text-muted">
              <X size={16} />
            </IconBtn>
          )}
        </section>
      ))}
    </>
  )
}
