import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useSettingsStore } from '../settings'

describe('the artwork of a deployed preset', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('goes on air with its preset, and off with the next one', () => {
    const settings = useSettingsStore()
    settings.updateCgAdvisoryFromDeployedPreset({ themeName: 'frosted', assets: { badgeSvg: '<svg/>' } })
    expect(settings.cgAdvisoryConfig.assets).toEqual({ badgeSvg: '<svg/>' })
    settings.updateCgAdvisoryFromDeployedPreset({ themeName: 'frosted' })
    expect(settings.cgAdvisoryConfig.assets).toBeUndefined()
  })

  it('names the picture that is the station logo, until a look without one', () => {
    const settings = useSettingsStore()
    const image = `assets/${'a'.repeat(64)}.png`
    settings.updateCgAdvisoryFromDeployedPreset({ customLogoSvgPath: '', customLogoImage: image })
    expect(settings.cgAdvisoryConfig.customLogoImage).toBe(image)
    settings.updateCgAdvisoryFromDeployedPreset({ themeName: 'frosted' })
    expect(settings.cgAdvisoryConfig).not.toHaveProperty('customLogoImage')
  })
})
