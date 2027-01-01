import type { GoogleDriveAccessToken } from '@sp/sync-providers/google-drive';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const GIS_SRC = 'https://accounts.google.com/gsi/client';

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
}

interface GoogleIdentity {
  accounts: {
    oauth2: {
      initTokenClient(cfg: {
        client_id: string;
        scope: string;
        callback: (response: TokenResponse) => void;
        error_callback: (error: { type: string }) => void;
      }): { requestAccessToken(options: { prompt: string }): void };
    };
  };
}

type GoogleWindow = Window & { google?: GoogleIdentity };

export class SignInPopupBlockedError extends Error {
  override name = 'SignInPopupBlockedError';
}

let _identityPromise: Promise<GoogleIdentity> | null = null;

/** Loaded on the first sign-in only, so nobody else contacts Google. */
const loadGoogleIdentity = (): Promise<GoogleIdentity> => {
  _identityPromise ??= new Promise<GoogleIdentity>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.onload = () => {
      const google = (window as GoogleWindow).google;
      if (google) {
        resolve(google);
      } else {
        reject(new Error('Google Identity Services did not load'));
      }
    };
    script.onerror = () => {
      script.remove();
      reject(new Error('Google Identity Services did not load'));
    };
    document.head.append(script);
  }).catch((e) => {
    _identityPromise = null;
    throw e;
  });
  return _identityPromise;
};

/**
 * Opens Google's sign-in popup, so call it close to a user gesture. Resolves to
 * `null` when the user cancels.
 */
export const requestGoogleDriveAccessToken = async (
  clientId: string,
  loadIdentity: () => Promise<GoogleIdentity> = loadGoogleIdentity,
): Promise<GoogleDriveAccessToken | null> => {
  const google = await loadIdentity();
  return new Promise((resolve, reject) => {
    google.accounts.oauth2
      .initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        callback: ({ access_token, expires_in, scope, error }) => {
          if (error === 'access_denied') {
            resolve(null);
          } else if (error || !access_token) {
            reject(new Error(`Google sign-in failed: ${error ?? 'no access token'}`));
          } else if (!scope?.split(' ').includes(DRIVE_SCOPE)) {
            // The consent screen lets the user untick the Drive permission.
            reject(new Error('Google sign-in failed: Drive permission not granted'));
          } else {
            const lifetimeMs = Number(expires_in ?? 3600) * 1000;
            resolve({ accessToken: access_token, expiresAt: Date.now() + lifetimeMs });
          }
        },
        error_callback: ({ type }) => {
          if (type === 'popup_closed') {
            resolve(null);
          } else if (type === 'popup_failed_to_open') {
            reject(new SignInPopupBlockedError());
          } else {
            reject(new Error(`Google sign-in failed: ${type}`));
          }
        },
      })
      // Empty: asks for consent only the first time.
      .requestAccessToken({ prompt: '' });
  });
};
