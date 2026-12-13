import { isDesktopApp, isTauriEnv } from '@/services/storage/platformAdapter'

/** A language file found by the app: its folder ("bundled" next to the app, or "user"), name and text. */
export interface LanguageFileEntry {
  source: 'bundled' | 'user'
  fileName: string
  text: string
}

/**
 * Reads the `*.json` files of the bundled `languages` folder and the user one (app data folder).
 * Empty on the web build, where only the built-in languages exist.
 */
export async function listLanguageFiles(): Promise<LanguageFileEntry[]> {
  if (!isTauriEnv()) return []
  const { invoke } = await import('@tauri-apps/api/core')
  const list = await invoke<LanguageFileEntry[]>('list_language_files')
  return Array.isArray(list)
    ? list.filter(
        (e) =>
          e &&
          (e.source === 'bundled' || e.source === 'user') &&
          typeof e.fileName === 'string' &&
          typeof e.text === 'string'
      )
    : []
}

/** Whether the user languages folder can be opened (desktop app only). */
export async function canOpenUserLanguagesDir(): Promise<boolean> {
  return isDesktopApp()
}

/** Opens the user `languages` folder in Explorer/Finder (creating it); returns its path. */
export async function openUserLanguagesDir(): Promise<string> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<string>('open_languages_dir')
}
