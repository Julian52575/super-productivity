export interface GoogleDriveAccessToken {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
}

export interface GoogleDrivePrivateCfg {
  encryptKey?: string;
  isEncryptionEnabled?: boolean;
  accessToken?: string;
  /** Epoch ms. The browser token flow issues no refresh token. */
  expiresAt?: number;
  /** Drive's `permissionId` of the user; tells a new sign-in from another account. */
  accountId?: string;
}
