import * as bridge from '../../bridge.js';
import * as config from '../../config.js';

export function mountRadioPanel(): void {
  let aside = document.getElementById('radio-panel') as HTMLElement | null;
  if (aside && aside.querySelector('#radio-panel-name')) return;

  if (!aside) {
    aside = document.createElement('aside');
    aside.id = 'radio-panel';
    aside.className = 'radio-panel';
    const container = document.querySelector('.app-content');
    if (!container) return;
    container.appendChild(aside);
  }

  aside.style.display = 'none';
  aside.innerHTML = `
    <div class="radio-panel-header">
      <div class="radio-panel-icon" id="radio-panel-icon">
        <img id="radio-panel-icon-img" style="display:none; width:100%; height:100%; object-fit:cover; border-radius:8px;">
        <i class="fas fa-radio"></i>
      </div>
      <div class="radio-panel-name" id="radio-panel-name">Station</div>
      <button id="radio-sleep-timer-btn" class="lmp-icon-btn" title="Sleep Timer" style="margin-left:auto;"><i class="fas fa-clock" style="font-size:13px;"></i></button>
    </div>
    <div class="radio-panel-now-playing">
      <div class="radio-panel-label">Now Playing</div>
      <div class="radio-panel-cover" id="radio-panel-cover">
        <i class="fas fa-radio"></i>
        <img id="radio-panel-cover-img" style="display:none; width:100%; height:100%; object-fit:cover; border-radius:8px;">
      </div>
      <div class="radio-panel-song" id="radio-panel-song"></div>
      <div class="radio-panel-artist" id="radio-panel-artist"></div>
    </div>
    <div class="radio-panel-info">
      <div class="radio-panel-label">Station Info</div>
      <div class="radio-panel-info-row"><span class="rpi-label">Format:</span><span class="rpi-value" id="radio-panel-format">Streaming</span></div>
    </div>
  `;
  // Wire sleep timer button
  const sleepBtn = aside.querySelector('#radio-sleep-timer-btn');
  if (sleepBtn) {
    sleepBtn.addEventListener('click', () => {
      import('./sleep-timer-modal.ts').then(m => m.openModal());
    });
  }
}
