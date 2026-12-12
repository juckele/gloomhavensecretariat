export const OFFICIAL_HOST = 'gloomhaven-secretariat.de';
export const OFFICIAL_URL = 'https://gloomhaven-secretariat.de';
export const RELEASES_URL = 'https://github.com/Lurkars/gloomhavensecretariat/releases/latest';

// hosts of the official site that always serve one version, like v1-3-0.gloomhaven-secretariat.de
const PINNED_HOST = /^v(\d+)-(\d+)-(\d+)\.gloomhaven-secretariat\.de$/;
// a semantic version as the server sends it: a leading v and a suffix after - or + are allowed
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i;

// the address of the official site that serves the version
export function pinnedUrl(version: string[]): string {
  return 'https://v' + version.join('-') + '.' + OFFICIAL_HOST;
}

// what the app runs on
export type UpgradeEnvironment = {
  // window.location.hostname
  hostname: string;
  // Capacitor.getPlatform(): 'web', 'android' or 'ios'
  capacitorPlatform: string;
  // window.electron exists
  electron: boolean;
  // electron: an update is downloaded and ready to install (stateManager.hasUpdate)
  updateDownloaded: boolean;
  // oldest API version the server accepts, if it said so; API versions are app release versions
  minApiVersion?: string;
};

// line under server.upgrade.reason
export type UpgradeLine = 'web' | 'webPinned' | 'webPinnedCurrent' | 'webHosted' | 'android' | 'desktopReady' | 'desktop';
// label under server.upgrade.button
export type UpgradeButton = 'reload' | 'openCurrent' | 'openMinimum' | 'download' | 'restart' | 'releases';

// how the player updates the app on the platform it runs on
export type UpgradeOption = {
  line: UpgradeLine;
  button: UpgradeButton;
  // reload the page, restart the electron app to install the update, or open the url
  action: 'reload' | 'restart' | 'link';
  url?: string;
  // pinned version of the host, dotted
  version?: string;
  // pinned version hosts: the address of the oldest version the server accepts, a second button
  minimumUrl?: string;
  minimumVersion?: string;
};

export function upgradeOption(env: UpgradeEnvironment): UpgradeOption {
  if (env.electron) {
    if (env.updateDownloaded) {
      return { line: 'desktopReady', button: 'restart', action: 'restart' };
    }
    return { line: 'desktop', button: 'releases', action: 'link', url: RELEASES_URL };
  }

  if (env.capacitorPlatform === 'android') {
    return { line: 'android', button: 'download', action: 'link', url: RELEASES_URL };
  }

  // other native platforms (iOS is not shipped): like android, but the releases page
  if (env.capacitorPlatform && env.capacitorPlatform !== 'web') {
    return { line: 'desktop', button: 'releases', action: 'link', url: RELEASES_URL };
  }

  const hostname = (env.hostname || '').toLowerCase();
  const pinned = PINNED_HOST.exec(hostname);
  if (pinned) {
    const version = pinned.slice(1, 4).join('.');
    const minimum = VERSION.exec((env.minApiVersion || '').trim());
    if (!minimum) {
      return { line: 'webPinnedCurrent', button: 'openCurrent', action: 'link', url: OFFICIAL_URL, version: version };
    }
    return {
      line: 'webPinned',
      button: 'openCurrent',
      action: 'link',
      url: OFFICIAL_URL,
      version: version,
      minimumUrl: pinnedUrl(minimum.slice(1, 4)),
      minimumVersion: minimum.slice(1, 4).join('.')
    };
  }

  // only the official site updates on reload: a branded build hosted elsewhere (docker) is a self-hosted copy
  if (hostname === OFFICIAL_HOST) {
    return { line: 'web', button: 'reload', action: 'reload' };
  }

  // self-hosted copies: a release zip, docker or localhost
  return { line: 'webHosted', button: 'reload', action: 'reload' };
}
