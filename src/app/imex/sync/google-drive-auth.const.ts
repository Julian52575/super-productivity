import { getEnvOptional } from '../../util/env';
import { IS_ELECTRON } from '../../app.constants';
import { IS_NATIVE_PLATFORM } from '../../util/is-native-platform';

/** Public value: the browser token flow needs no client secret. */
export const GOOGLE_DRIVE_CLIENT_ID = getEnvOptional('GOOGLE_DRIVE_CLIENT_ID') || '';

/** Google only accepts its token flow from a registered web origin. */
export const IS_GOOGLE_DRIVE_SUPPORTED =
  !!GOOGLE_DRIVE_CLIENT_ID && !IS_ELECTRON && !IS_NATIVE_PLATFORM;

export const GOOGLE_DRIVE_FOLDER_NAME = 'super-productivity-julian52575';
