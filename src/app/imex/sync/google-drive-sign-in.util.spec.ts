import {
  requestGoogleDriveAccessToken,
  SignInPopupBlockedError,
} from './google-drive-sign-in.util';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
type Identity = Awaited<
  ReturnType<NonNullable<Parameters<typeof requestGoogleDriveAccessToken>[1]>>
>;
type Cfg = Parameters<Identity['accounts']['oauth2']['initTokenClient']>[0];

describe('requestGoogleDriveAccessToken', () => {
  const request = (
    answer: (cfg: Cfg) => void,
  ): ReturnType<typeof requestGoogleDriveAccessToken> =>
    requestGoogleDriveAccessToken('client-id', async () => ({
      accounts: {
        oauth2: {
          initTokenClient: (cfg) => ({ requestAccessToken: () => answer(cfg) }),
        },
      },
    }));

  it('requests only access to files of the app', async () => {
    const before = Date.now();
    const token = await request((cfg) => {
      expect(cfg.client_id).toBe('client-id');
      expect(cfg.scope).toBe(SCOPE);
      cfg.callback({ access_token: 'token', expires_in: '3599', scope: SCOPE });
    });
    expect(token?.accessToken).toBe('token');
    expect(token?.expiresAt).toBeGreaterThanOrEqual(before + 3599_000);
  });

  it('resolves to null when the user cancels', async () => {
    expect(await request((cfg) => cfg.callback({ error: 'access_denied' }))).toBeNull();
    expect(
      await request((cfg) => cfg.error_callback({ type: 'popup_closed' })),
    ).toBeNull();
  });

  it('rejects when the popup is blocked or the permission is missing', async () => {
    await expectAsync(
      request((cfg) => cfg.error_callback({ type: 'popup_failed_to_open' })),
    ).toBeRejectedWithError(SignInPopupBlockedError);
    await expectAsync(
      request((cfg) => cfg.callback({ access_token: 'token', scope: 'openid' })),
    ).toBeRejectedWithError(/permission not granted/);
  });
});
