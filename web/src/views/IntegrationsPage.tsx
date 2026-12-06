import { DirectYandex } from '../components/DirectYandex'
import { directDiskSupported } from '../lib/direct-disk'
import { Integrations } from '../components/Integrations'
import { t } from '../i18n'
import { usePick } from '../store'
import { PageTitle } from './Library'

/** «Интеграции» — своим разделом в меню: Spotify, YouTube Music, Яндекс Музыка, VK и сравнение с библиотекой */
export function IntegrationsPage() {
  const { conn, standalone, syncNow } = usePick('conn', 'standalone', 'syncNow')
  return (
    <div>
      <PageTitle>{t('nav.integrations')}</PageTitle>
      <div className="flex max-w-3xl flex-col gap-4">
        {conn !== 'online' && directDiskSupported && <DirectYandex />}
        {conn === 'online' ? (
          <Integrations section={(title, children) => <section className="widget flex flex-col gap-3 p-5"><h2 className="font-medium">{title}</h2>{children}</section>} />
        ) : (
          <section className="widget flex flex-col items-start gap-3 p-5">
            <h2 className="font-medium">{t('acc.integrations')}</h2>
            <p className="text-sm text-muted">{t(directDiskSupported ? 'disk.serverIntegrations' : 'cloud.needsServer')}</p>
            <button type="button" onClick={syncNow} className="rounded-full bg-sel px-4 py-2 text-sm text-on-sel">
              {t(standalone ? 'solo.bind' : 'off.retry')}
            </button>
          </section>
        )}
      </div>
    </div>
  )
}
