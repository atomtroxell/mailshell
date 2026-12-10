import { app, ipcMain, BrowserWindow, session, type IpcMainInvokeEvent } from 'electron';
import { getRefreshToken, clearRefreshToken } from './auth/token-store';

/**
 * The only preferences a renderer may write, with the value each one accepts.
 * Add a key here only together with the Settings control that sets it.
 */
const PREFERENCE_CHECKS = {
  gmailCSSEnabled: (value: unknown): boolean => typeof value === 'boolean',
  gmailNewestFirst: (value: unknown): boolean => typeof value === 'boolean',
  mailProvider: (value: unknown): boolean => value === 'gmail' || value === 'exchange',
  autoUpdateStyles: (value: unknown): boolean => typeof value === 'boolean',
  autoUpdateApp: (value: unknown): boolean => typeof value === 'boolean',
} as const;
import { loadPreferences, savePreferences, type Preferences } from './preferences';
import { provider } from './providers';
import { applyUpdateSettings, checkNow } from './updates';
import { newerRelease, openNewerRelease } from './release-notice';
import { decideSender, type SenderPolicy } from './ipc-sender-policy';
import { getSettingsWebContents } from './settings-window';

let mainWindow: BrowserWindow | null = null;

/**
 * Register all IPC handlers for secure communication with renderer process
 * All handlers validate the sender with validateSender (Settings window; the
 * error page for preferences:clearCache only)
 */
export const setupIPC = (window: BrowserWindow): void => {
  mainWindow = window;

  /**
   * Get current access token
   * In Phase 1, we return null (full OAuth flow in Phase 2)
   */
  ipcMain.handle('auth:getAccessToken', async (event) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    try {
      // Phase 1: Return null (no token exchange yet)
      // Phase 2 will implement token refresh using refresh token
      const refreshToken = getRefreshToken();
      if (!refreshToken) {
        return null;
      }

      // TODO: Implement token refresh when access token expires
      // For now, return null to indicate no access token
      return null;
    } catch (error) {
      console.error('Failed to get access token:', (error as Error).message);
      throw new Error('Failed to retrieve access token');
    }
  });

  /**
   * Logout: clear all session data and cookies
   */
  ipcMain.handle('auth:logout', async (event) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    try {
      // Clear stored refresh token
      clearRefreshToken();

      // Clear session storage (cookies, localStorage)
      const session = mainWindow?.webContents.session;
      if (session) {
        await session.clearStorageData({
          storages: ['cookies', 'localstorage'],
        });
      }
    } catch (error) {
      console.error('Failed to logout:', (error as Error).message);
      throw new Error('Failed to logout');
    }
  });

  /**
   * Get application version
   */
  ipcMain.handle('app:getVersion', (event) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    try {
      return app.getVersion();
    } catch (error) {
      console.error('Failed to get version:', (error as Error).message);
      throw new Error('Failed to retrieve version');
    }
  });

  /**
   * Check if current account is saved (refresh token exists)
   */
  ipcMain.handle('account:isSaved', async (event) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    try {
      const refreshToken = getRefreshToken();
      return !!refreshToken;
    } catch (error) {
      console.error('Failed to check account status:', (error as Error).message);
      throw new Error('Failed to check account status');
    }
  });

  /**
   * Save current account (confirm credentials are persisted)
   * In this phase, tokens are already saved via OAuth flow
   * This handler serves as confirmation and future expansion point
   */
  ipcMain.handle('account:save', async (event) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    try {
      const refreshToken = getRefreshToken();
      if (!refreshToken) {
        throw new Error('No refresh token available. Please authenticate first.');
      }
      // Token already persisted via OAuth flow
    } catch (error) {
      console.error('Failed to save account:', (error as Error).message);
      throw new Error('Failed to save account');
    }
  });

  /**
   * Remove current account (clear stored credentials)
   */
  ipcMain.handle('account:remove', async (event) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    try {
      // Clear stored refresh token
      clearRefreshToken();

      // Clear session storage (cookies, localStorage)
      const session = mainWindow?.webContents.session;
      if (session) {
        await session.clearStorageData({
          storages: ['cookies', 'localstorage'],
        });
      }

      // Update window title when account is removed
      if (mainWindow) {
        mainWindow.setTitle(`MailShell - ${provider.name} Client`);
      }
    } catch (error) {
      console.error('Failed to remove account:', (error as Error).message);
      throw new Error('Failed to remove account');
    }
  });

  /**
   * Update window title (called when account status changes)
   */
  ipcMain.handle('window:setTitle', (event, title: string) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    if (mainWindow) {
      mainWindow.setTitle(title);
    }
  });

  /**
   * Get current preferences
   */
  ipcMain.handle('preferences:get', async (event) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    try {
      return await loadPreferences();
    } catch (error) {
      console.error('Failed to load preferences:', (error as Error).message);
      throw new Error('Failed to load preferences');
    }
  });

  /**
   * Set a preference value
   */
  ipcMain.handle('preferences:set', async (event, key: keyof Preferences, value: any) => {
    // Validate sender is the main window
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }

    // Allowlist keys and values before anything is loaded or saved. Only the
    // preferences the Settings window sets can be written; anything else is refused.
    // Own keys only: a name such as "toString" must not match an inherited method
    const known = Object.prototype.hasOwnProperty.call(PREFERENCE_CHECKS, key);
    const check = known ? PREFERENCE_CHECKS[key as keyof typeof PREFERENCE_CHECKS] : null;
    if (!check || !check(value)) {
      throw new Error('Unknown or invalid preference');
    }

    try {
      const prefs = await loadPreferences();
      Object.assign(prefs, { [key]: value });
      await savePreferences(prefs);

      // Apply the Gmail look switches to the open mail page immediately.
      if ((key === 'gmailCSSEnabled' || key === 'gmailNewestFirst') && mainWindow) {
        await provider.applyLook(mainWindow.webContents, prefs);
      }

      // Start or stop the scheduled update checks to match the new setting
      if (key === 'autoUpdateStyles' || key === 'autoUpdateApp') {
        applyUpdateSettings(prefs);
      }
    } catch (error) {
      console.error('Failed to set preference:', (error as Error).message);
      throw new Error('Failed to set preference');
    }
  });

  /**
   * Check now for new Gmail styles and a new MailShell version (Settings button)
   */
  ipcMain.handle('updates:checkNow', async (event) => {
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }
    try {
      return await checkNow();
    } catch (error) {
      console.error('Update check failed:', (error as Error).message);
      throw new Error('Update check failed');
    }
  });

  /**
   * The newer release from the last check, for the Settings window
   */
  ipcMain.handle('updates:latest', async (event) => {
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }
    return newerRelease();
  });

  /**
   * Open the newer release's download page (Settings button)
   */
  ipcMain.handle('updates:openDownload', async (event) => {
    if (!validateSender(event)) {
      throw new Error('Unauthorized IPC call');
    }
    await openNewerRelease();
  });

  /**
   * Clear browser cache and session storage
   */
  ipcMain.handle('preferences:clearCache', async (event) => {
    // Validate sender is the main window
    // The error page's Clear cache button is the only main-window caller allowed
    if (!validateSender(event, 'settings-or-error-page')) {
      throw new Error('Unauthorized IPC call');
    }

    try {
      // Get the persistent session used for Gmail
      const mailshellSession = session.fromPartition('persist:mailshell');
      await mailshellSession.clearCache();
      return true;
    } catch (error) {
      console.error('Failed to clear cache:', (error as Error).message);
      return false;
    }
  });
};

/**
 * Validate the sender of an IPC call. Allowed callers: the Settings window
 * (all channels) and the main window's data: error page (clearCache only,
 * via the 'settings-or-error-page' policy). Gmail is always rejected.
 * Never log the frame URL; only the fixed reason code.
 */
function validateSender(event: IpcMainInvokeEvent, policy: SenderPolicy = 'settings-only'): boolean {
  const decision = decideSender(
    event,
    {
      settingsContents: getSettingsWebContents(),
      mainContents: mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null,
    },
    policy
  );
  if (decision !== 'ok') {
    console.warn('Rejected IPC sender:', decision);
    return false;
  }
  return true;
}
