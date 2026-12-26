/** Display name of the staged, unsigned macOS build, independent of Electron's profile name. */
export const LOCAL_MAC_BRAND = 'olumi'

/** Keep the executable used by the bundled dsh launcher and both generations of local installs. */
export const LOCAL_MAC_EXECUTABLE = 'DeepSeek Harness'

/** Bundle directory shared by staging, installation and the deployment service. */
export const LOCAL_MAC_APP = `${LOCAL_MAC_BRAND}.app`

/** Only this predecessor is eligible for migration into the current installation. */
export const LEGACY_MAC_APP = 'DeepSeek Harness Local Dev.app'
