import { OFFICIAL_URL, RELEASES_URL, UpgradeEnvironment, upgradeOption } from 'src/app/ui/header/menu/server/upgrade/upgrade-option';

function env(overrides: Partial<UpgradeEnvironment> = {}): UpgradeEnvironment {
  return {
    hostname: 'gloomhaven-secretariat.de',
    capacitorPlatform: 'web',
    electron: false,
    updateDownloaded: false,
    ...overrides
  };
}

describe('upgradeOption', () => {
  it('reloads on the official site', () => {
    expect(upgradeOption(env())).toEqual({ line: 'web', button: 'reload', action: 'reload' });
  });

  it('takes other hosts, like the docker image, for self-hosted copies', () => {
    expect(upgradeOption(env({ hostname: 'ghs.example.com' })).line).toBe('webHosted');
    expect(upgradeOption(env({ hostname: 'localhost' })).line).toBe('webHosted');
  });

  it('opens the current or the minimum version on pinned version hosts', () => {
    expect(upgradeOption(env({ hostname: 'v1-3-0.gloomhaven-secretariat.de', minApiVersion: '1.5.0' }))).toEqual({
      line: 'webPinned',
      button: 'openCurrent',
      action: 'link',
      url: OFFICIAL_URL,
      version: '1.3.0',
      minimumUrl: 'https://v1-5-0.gloomhaven-secretariat.de',
      minimumVersion: '1.5.0'
    });
    expect(upgradeOption(env({ hostname: 'v0-112-15.gloomhaven-secretariat.de', minApiVersion: '1.5.0' })).version).toBe('0.112.15');
  });

  it('reads the minimum version as the server writes it', () => {
    expect(upgradeOption(env({ hostname: 'v1-3-0.gloomhaven-secretariat.de', minApiVersion: 'v1.10.2-beta' })).minimumUrl).toBe(
      'https://v1-10-2.gloomhaven-secretariat.de'
    );
  });

  it('only opens the current version on pinned version hosts without a known minimum', () => {
    for (const minApiVersion of [undefined, '', 'next', '1.5']) {
      expect(upgradeOption(env({ hostname: 'v1-3-0.gloomhaven-secretariat.de', minApiVersion }))).toEqual({
        line: 'webPinnedCurrent',
        button: 'openCurrent',
        action: 'link',
        url: OFFICIAL_URL,
        version: '1.3.0'
      });
    }
  });

  it('does not take look-alike hosts for pinned versions', () => {
    expect(upgradeOption(env({ hostname: 'v1-3-0.gloomhaven-secretariat.de.example.com' })).line).toBe('webHosted');
    expect(upgradeOption(env({ hostname: 'v1-3.gloomhaven-secretariat.de' })).line).toBe('webHosted');
  });

  it('reloads self-hosted copies and says who has to update them', () => {
    for (const hostname of ['localhost', '127.0.0.1', 'ghs.example.com', '']) {
      expect(upgradeOption(env({ hostname }))).toEqual({ line: 'webHosted', button: 'reload', action: 'reload' });
    }
  });

  it('downloads the APK on android', () => {
    expect(upgradeOption(env({ capacitorPlatform: 'android', hostname: 'localhost' }))).toEqual({
      line: 'android',
      button: 'download',
      action: 'link',
      url: RELEASES_URL
    });
  });

  it('opens the releases page on other native platforms', () => {
    expect(upgradeOption(env({ capacitorPlatform: 'ios', hostname: 'localhost' }))).toEqual({
      line: 'desktop',
      button: 'releases',
      action: 'link',
      url: RELEASES_URL
    });
  });

  it('opens the releases page on electron without a downloaded update', () => {
    expect(upgradeOption(env({ electron: true, hostname: '' }))).toEqual({
      line: 'desktop',
      button: 'releases',
      action: 'link',
      url: RELEASES_URL
    });
  });

  it('restarts electron with a downloaded update', () => {
    expect(upgradeOption(env({ electron: true, updateDownloaded: true, hostname: '' }))).toEqual({
      line: 'desktopReady',
      button: 'restart',
      action: 'restart'
    });
  });

  it('ignores a downloaded service worker update on the web', () => {
    expect(upgradeOption(env({ updateDownloaded: true })).line).toBe('web');
  });
});
