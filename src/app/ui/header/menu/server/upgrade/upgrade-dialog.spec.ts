import { Dialog, DialogRef } from '@angular/cdk/dialog';
import { TestBed } from '@angular/core/testing';
import { SwUpdate } from '@angular/service-worker';
import { gameManager, labelManager } from 'src/app/game/businesslogic/Managers';
import { openServerUpgradeDialog, ServerUpgradeDialogComponent } from 'src/app/ui/header/menu/server/upgrade/upgrade-dialog';
import { OFFICIAL_URL, RELEASES_URL, UpgradeEnvironment } from 'src/app/ui/header/menu/server/upgrade/upgrade-option';
import en from 'src/assets/locales/en.json';

// Renders the dialog with the English copy for every platform; the platform comes from a stubbed upgradeEnvironment().

describe('ServerUpgradeDialogComponent', () => {
  let environment: UpgradeEnvironment;

  function render() {
    TestBed.configureTestingModule({
      imports: [ServerUpgradeDialogComponent],
      providers: [
        { provide: DialogRef, useValue: { close: () => {}, overlayRef: { hostElement: { style: {} }, backdropElement: undefined } } },
        { provide: SwUpdate, useValue: { isEnabled: false, activateUpdate: () => Promise.resolve(false) } }
      ]
    });
    vi.spyOn(ServerUpgradeDialogComponent.prototype, 'upgradeEnvironment').mockImplementation(() => ({ ...environment }));
    const fixture = TestBed.createComponent(ServerUpgradeDialogComponent);
    fixture.detectChanges();
    return fixture;
  }

  function text(fixture: any, selector: string): string {
    return (fixture.nativeElement.querySelector(selector)?.textContent || '').trim();
  }

  beforeEach(() => {
    labelManager.label = JSON.parse(JSON.stringify(en));
    environment = {
      hostname: 'gloomhaven-secretariat.de',
      capacitorPlatform: 'web',
      electron: false,
      updateDownloaded: false
    };
  });

  afterEach(() => {
    labelManager.label = {};
    delete (window as any).electron;
  });

  it('shows the title, the reason and the close button', () => {
    const fixture = render();
    expect(text(fixture, '.title')).toBe('Update Gloomhaven Secretariat');
    expect(text(fixture, '.reason')).toBe('This server needs a newer version of the app. Offline play is still available.');
    expect(text(fixture, '.cancel')).toBe('Not now');
  });

  it('reloads on the official site', () => {
    const fixture = render();
    expect(text(fixture, '.platform')).toBe('Reload to update your client.');
    expect(text(fixture, '.confirm')).toBe('Reload');
    expect(fixture.nativeElement.querySelector('.confirm').getAttribute('href')).toBeNull();
  });

  it('opens the current or the minimum version on a pinned version host', () => {
    environment.hostname = 'v1-3-0.gloomhaven-secretariat.de';
    environment.minApiVersion = '1.5.0';
    const fixture = render();
    expect(text(fixture, '.platform')).toBe('This address serves version 1.3.0. Open version 1.5.0 or higher.');
    expect(text(fixture, '.confirm.openCurrent')).toBe('Open current version');
    expect(fixture.nativeElement.querySelector('.confirm.openCurrent').getAttribute('href')).toBe(OFFICIAL_URL);
    expect(text(fixture, '.confirm.openMinimum')).toBe('Open minimum version');
    expect(fixture.nativeElement.querySelector('.confirm.openMinimum').getAttribute('href')).toBe(
      'https://v1-5-0.gloomhaven-secretariat.de'
    );
  });

  it('only opens the current version on a pinned version host without a known minimum', () => {
    environment.hostname = 'v1-3-0.gloomhaven-secretariat.de';
    const fixture = render();
    expect(text(fixture, '.platform')).toBe('This address serves version 1.3.0. Open the current version.');
    expect(text(fixture, '.confirm.openCurrent')).toBe('Open current version');
    expect(fixture.nativeElement.querySelector('.confirm.openMinimum')).toBeNull();
  });

  it('reloads a self-hosted copy and names its host', () => {
    environment = { ...environment, hostname: 'ghs.example.com' };
    const fixture = render();
    expect(text(fixture, '.platform')).toBe(
      'Reload to get the latest version. If this message comes back, whoever hosts this copy of the app needs to update it.'
    );
    expect(text(fixture, '.confirm')).toBe('Reload');
  });

  it('downloads the APK on android', () => {
    environment = { ...environment, hostname: 'localhost', capacitorPlatform: 'android' };
    const fixture = render();
    expect(text(fixture, '.platform')).toBe('Download the latest APK from the releases page and install it over this one.');
    const link = fixture.nativeElement.querySelector('.confirm');
    expect(link.textContent.trim()).toBe('Download update');
    expect(link.getAttribute('href')).toBe(RELEASES_URL);
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('opens the releases page on electron and switches to restart once an update is downloaded', async () => {
    environment = { ...environment, hostname: '', electron: true };
    const fixture = render();
    expect(text(fixture, '.platform')).toBe('Download the latest version from the releases page.');
    expect(text(fixture, '.confirm')).toBe('Open releases page');
    expect(fixture.nativeElement.querySelector('.confirm').getAttribute('href')).toBe(RELEASES_URL);

    environment.updateDownloaded = true;
    gameManager.triggerUiChange();
    // the ui change effect marks the dialog for check in a timeout
    TestBed.tick();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
    expect(text(fixture, '.platform')).toBe('An update is ready. Restart the app to install it.');
    expect(text(fixture, '.confirm')).toBe('Restart and update');
  });

  it('restarts electron to install the update', () => {
    environment = { ...environment, hostname: '', electron: true, updateDownloaded: true };
    const quitAndInstall = vi.fn();
    (window as any).electron = { quitAndInstall };
    const fixture = render();
    fixture.nativeElement.querySelector('.confirm').click();
    expect(quitAndInstall).toHaveBeenCalled();
  });

  it('opens once', () => {
    const opened: any[] = [];
    const dialog = {
      openDialogs: [] as any[],
      open: (component: any, config: any) => {
        opened.push({ component, config });
        dialog.openDialogs.push({ componentInstance: Object.create(ServerUpgradeDialogComponent.prototype) });
      }
    };
    openServerUpgradeDialog(dialog as unknown as Dialog);
    openServerUpgradeDialog(dialog as unknown as Dialog);
    expect(opened.length).toBe(1);
    expect(opened[0].component).toBe(ServerUpgradeDialogComponent);
    expect(opened[0].config.panelClass).toEqual(['dialog']);
  });
});
