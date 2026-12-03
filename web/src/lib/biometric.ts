// Вход по отпечатку или лицу (Настройки → Устройство → Защита) — с PIN-кодом или без него.
// С PIN — быстрее открывает экран блокировки; без PIN — сама защита, запасной вход — блокировка телефона.
// Работает в приложении на телефоне; в браузере и на ПК её нет — переключатель не показывается

import { Capacitor } from '@capacitor/core'

export { bioEnabled, setBioEnabled } from './pin'

/** Отпечаток или лицо настроены на телефоне и ими можно подтвердить вход */
export async function bioAvailable(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false
  try {
    const { NativeBiometric } = await import('@capgo/capacitor-native-biometric')
    return (await NativeBiometric.isAvailable({ useFallback: false })).isAvailable
  } catch {
    return false
  }
}

/** Системное окно «приложите палец / посмотрите на экран». true — подтверждено; отмена или ошибка — false */
/** fallback — можно войти и блокировкой телефона (PIN/графический ключ телефона): когда своего PIN в MUSICH нет */
export async function bioVerify(title: string, cancel: string, fallback = false): Promise<boolean> {
  try {
    const { NativeBiometric, BiometryType } = await import('@capgo/capacitor-native-biometric')
    await NativeBiometric.verifyIdentity({
      title,
      maxAttempts: 5,
      useFallback: fallback,
      ...(fallback
        ? { allowedBiometryTypes: [BiometryType.FINGERPRINT, BiometryType.FACE_AUTHENTICATION, BiometryType.IRIS_AUTHENTICATION, BiometryType.DEVICE_CREDENTIAL] }
        : { negativeButtonText: cancel }),
    })
    return true
  } catch {
    return false
  }
}
