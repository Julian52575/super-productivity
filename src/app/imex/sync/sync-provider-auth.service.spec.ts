import { TestBed } from '@angular/core/testing';
import { MatDialog } from '@angular/material/dialog';
import { SnackService } from '../../core/snack/snack.service';
import { SignInRequiredSPError } from '../../op-log/core/errors/sync-errors';
import { SyncProviderManager } from '../../op-log/sync-providers/provider-manager.service';
import { SyncProviderId } from '../../op-log/sync-providers/provider.const';
import { T } from '../../t.const';
import { SignInPopupBlockedError } from './google-drive-sign-in.util';
import { SyncProviderAuthService } from './sync-provider-auth.service';

describe('SyncProviderAuthService', () => {
  const ID = SyncProviderId.GoogleDrive;
  const AUTH = { accessToken: 'new', expiresAt: 2, accountId: 'a' };
  let service: SyncProviderAuthService;
  let signIn: jasmine.Spy;
  let manager: jasmine.SpyObj<SyncProviderManager>;
  let snack: jasmine.SpyObj<SnackService>;
  let onConfigured: jasmine.Spy;

  beforeEach(() => {
    signIn = jasmine.createSpy('signIn').and.resolveTo(AUTH);
    onConfigured = jasmine.createSpy('onConfigured');
    manager = jasmine.createSpyObj<SyncProviderManager>('SyncProviderManager', [
      'getActiveProvider',
      'getProviderById',
      'setProviderConfig',
      'setSyncStatus',
    ]);
    manager.setProviderConfig.and.resolveTo();
    const provider = {
      id: ID,
      isReady: async () => true,
      getAuthHelper: async () => ({ signIn }),
      privateCfg: { load: async () => ({ encryptKey: 'key', accessToken: 'old' }) },
    } as unknown as NonNullable<ReturnType<SyncProviderManager['getActiveProvider']>>;
    manager.getActiveProvider.and.returnValue(provider);
    manager.getProviderById.and.resolveTo(provider);
    snack = jasmine.createSpyObj<SnackService>('SnackService', ['open']);
    TestBed.configureTestingModule({
      providers: [
        SyncProviderAuthService,
        { provide: SyncProviderManager, useValue: manager },
        { provide: SnackService, useValue: snack },
        { provide: MatDialog, useValue: {} },
      ],
    });
    service = TestBed.inject(SyncProviderAuthService);
  });

  it('stores a sign-in next to the existing config', async () => {
    expect(await service.configureIfNecessary(ID, true, onConfigured)).toEqual({
      wasConfigured: true,
    });
    expect(manager.setProviderConfig as jasmine.Spy).toHaveBeenCalledOnceWith(ID, {
      encryptKey: 'key',
      ...AUTH,
    });
  });

  it('stores nothing and stays quiet when the user cancels', async () => {
    signIn.and.resolveTo(null);
    expect(await service.configureIfNecessary(ID, true, onConfigured)).toEqual({
      wasConfigured: false,
    });
    expect(manager.setProviderConfig).not.toHaveBeenCalled();
    expect(snack.open).not.toHaveBeenCalled();
  });

  it('keeps the stored config when the sign-in fails', async () => {
    signIn.and.rejectWith(new Error('no account ID'));
    await service.configureIfNecessary(ID, true, onConfigured);
    expect(manager.setProviderConfig).not.toHaveBeenCalled();
    expect(snack.open).toHaveBeenCalledTimes(1);
  });

  it('explains a blocked popup', async () => {
    signIn.and.rejectWith(new SignInPopupBlockedError());
    await service.configureIfNecessary(ID, true, onConfigured);
    expect(snack.open).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ msg: T.F.SYNC.S.SIGN_IN_POPUP_BLOCKED }),
    );
  });

  describe('renewIfExpired', () => {
    const handle = (error: unknown, isUserTriggered: boolean): boolean =>
      service.renewIfExpired(error, isUserTriggered, onConfigured);

    it('ignores other errors', () => {
      expect(handle(new Error('x'), true)).toBe(false);
      expect(manager.setSyncStatus).not.toHaveBeenCalled();
    });

    it('signs in right away for a sync the user started', async () => {
      expect(handle(new SignInRequiredSPError(), true)).toBe(true);
      expect(manager.setSyncStatus).toHaveBeenCalledOnceWith('ERROR');
      await new Promise((resolve) => setTimeout(resolve));
      expect(signIn).toHaveBeenCalledTimes(1);
      expect(snack.open).not.toHaveBeenCalled();
    });

    it('offers it once per expiry for background syncs, without a popup', async () => {
      handle(new SignInRequiredSPError(), false);
      handle(new SignInRequiredSPError(), false);
      expect(snack.open).toHaveBeenCalledTimes(1);
      expect(signIn).not.toHaveBeenCalled();

      await service.configureIfNecessary(ID, true, onConfigured);
      handle(new SignInRequiredSPError(), false);
      expect(snack.open).toHaveBeenCalledTimes(2);
    });
  });
});
