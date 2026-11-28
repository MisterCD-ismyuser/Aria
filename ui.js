// Thin re-export shell for backward compatibility.
// Feature modules set up their own event listeners when imported.
import './src/ui/editor-ui.js';
import './src/ui/library-manager.js';
import './src/ui/settings-modal.js';

export { escHtml, formatDuration } from './src/ui/shared.js';
export { renderFolders, renderAudiobookFolders, renderCoverConflicts, startScanPoll, stopScanPoll, showStatus, hideStatus, askImportOptions } from './src/ui/library-manager.js';
export { renderKeybinds } from './src/ui/settings-modal.js';
