import * as bridge from '../../bridge.js';

const SELECTORS = '#lmp-sleep-timer-btn, #ab-sleep-timer-btn, #radio-sleep-timer-btn';

let _hasAlarms = false;

function apply(enabled: boolean): void {
  document.querySelectorAll<HTMLElement>(SELECTORS).forEach(el => {
    el.classList.toggle('active', enabled);
  });
}

async function refresh(): Promise<void> {
  let any = false;
  try {
    const raw = await bridge.getAlarms();
    const data = JSON.parse(raw || '{"sleep": [], "wake": []}');
    any = (data.sleep || []).some((a: any) => a.armed) ||
          (data.wake || []).some((a: any) => a.armed);
  } catch (_) {}
  _hasAlarms = any;
  apply(any);
}

function pulseIcons(): void {
  if (!_hasAlarms) return;
  document.querySelectorAll<HTMLElement>(SELECTORS).forEach(el => {
    el.classList.remove('alarm-pulse');
    void el.offsetWidth; // restart the animation
    el.classList.add('alarm-pulse');
  });
}

// After the loading screen is dismissed, pulse the timer icons if an alarm
// is armed (3 pulses over 3s).
function watchLoadingScreen(): void {
  const observer = new MutationObserver(() => {
    if (!document.getElementById('loading-screen')) {
      observer.disconnect();
      setTimeout(pulseIcons, 600); // let the fade-out finish
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

export function initAlarmIndicator(): void {
  bridge.onAlarmsChanged(() => refresh());
  document.addEventListener('bridge-ready', () => refresh(), { once: true });
  refresh();
  watchLoadingScreen();
}
