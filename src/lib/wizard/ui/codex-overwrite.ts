import type { OverwriteOffer } from '../../core/config-transaction.js';
import { t } from '../../i18n.js';
import { promptHelper } from './prompt-helper.js';
import { uiRenderer } from './ui-renderer.js';

export async function confirmCodexOverwrite(offer: OverwriteOffer): Promise<boolean> {
  uiRenderer.renderWarning(t('codex_overwrite_files', { files: offer.files.join(', ') }));
  uiRenderer.renderHint(t('codex_overwrite_warning'));
  return promptHelper.confirm(t('codex_overwrite_confirm'), false);
}
