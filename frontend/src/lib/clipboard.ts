type ShowToast = (message: string, variant?: 'success' | 'error') => void;

/** Copies text and reports the real outcome — "Copied" only once the write
 * actually succeeded. navigator.clipboard is undefined outside a secure
 * (HTTPS/localhost) context, and writeText can reject on a permission
 * denial; both previously still showed a success toast. */
export async function copyToClipboard(text: string, showToast: ShowToast): Promise<void> {
  try {
    if (!navigator.clipboard) throw new Error('clipboard API unavailable');
    await navigator.clipboard.writeText(text);
    showToast('Copied to clipboard');
  } catch {
    showToast("Couldn't copy to the clipboard. Select the text and copy it manually.", 'error');
  }
}
