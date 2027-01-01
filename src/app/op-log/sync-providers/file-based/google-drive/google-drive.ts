import {
  GoogleDrive,
  PROVIDER_ID_GOOGLE_DRIVE,
  type GoogleDriveDeps,
} from '@sp/sync-providers/google-drive';
import { SyncProviderId } from '../../provider.const';
import { SyncCredentialStore } from '../../credential-store.service';
import { OP_LOG_SYNC_LOGGER } from '../../../core/sync-logger.adapter';
import { APP_WEB_FETCH } from '../../platform/app-web-fetch';
import {
  GOOGLE_DRIVE_CLIENT_ID,
  GOOGLE_DRIVE_FOLDER_NAME,
} from '../../../../imex/sync/google-drive-auth.const';
import { requestGoogleDriveAccessToken } from '../../../../imex/sync/google-drive-sign-in.util';

type AssertGoogleDriveId =
  SyncProviderId.GoogleDrive extends typeof PROVIDER_ID_GOOGLE_DRIVE ? true : never;
const _idCheck: AssertGoogleDriveId = true;
void _idCheck;

export const createGoogleDriveProvider = (cfg: { isDev: boolean }): GoogleDrive =>
  new GoogleDrive(
    { folderName: GOOGLE_DRIVE_FOLDER_NAME + (cfg.isDev ? '-dev' : '') },
    {
      logger: OP_LOG_SYNC_LOGGER,
      webFetch: APP_WEB_FETCH,
      credentialStore: new SyncCredentialStore(
        SyncProviderId.GoogleDrive,
      ) as GoogleDriveDeps['credentialStore'],
      requestAccessToken: () => requestGoogleDriveAccessToken(GOOGLE_DRIVE_CLIENT_ID),
    },
  );
