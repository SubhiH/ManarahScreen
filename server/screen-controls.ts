import type { SettingsShape } from './db';

// This is the entire public contract for Muse. Never spread a website payload
// into settings, which also contains credentials and permission switches.
type Preferences = Pick<SettingsShape, 'presentationEnabled' | 'presentationShowPrayerTimes' | 'presentationOnline' | 'streamMode'>;
type Context = {
  live: boolean;
  draining: boolean;
  testing: boolean;
  relayConfigured: boolean;
  presentationVisible: boolean | null;
};

export function screenControls(s: Preferences & { websiteStreamEnabled: boolean }, context: Context) {
  return {
    version: 1,
    allowed: s.websiteStreamEnabled,
    presentationEnabled: s.presentationEnabled,
    presentationVisible: context.presentationVisible,
    presentationFullScreen: !s.presentationShowPrayerTimes,
    presentationOnline: s.presentationOnline,
    streamMode: s.streamMode,
    relayConfigured: context.relayConfigured,
    routeLocked: context.live || context.draining || context.testing,
  };
}

export function validateControls(raw: unknown, context: Context, start: boolean) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) {
    throw new Error('Provide at least one screen setting.');
  }
  const busy = context.live || context.draining || context.testing;
  if (start && busy) throw new Error('Wait for the current stream or test to finish before starting.');
  const patch: Partial<Preferences> = {};
  const summary: string[] = [];
  let visible: boolean | undefined;
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case 'presentationVisible':
        if (typeof value !== 'boolean') throw new Error('presentationVisible must be true or false.');
        if (context.presentationVisible === null) throw new Error('No presentation is active.');
        visible = value;
        summary.push(value ? 'Presentation shown' : 'Presentation hidden');
        break;
      case 'presentationEnabled':
        if (typeof value !== 'boolean') throw new Error('presentationEnabled must be true or false.');
        patch.presentationEnabled = value;
        summary.push(value ? 'Presentations enabled' : 'Presentations disabled');
        break;
      case 'presentationFullScreen':
        if (typeof value !== 'boolean') throw new Error('presentationFullScreen must be true or false.');
        patch.presentationShowPrayerTimes = !value;
        summary.push(value ? 'Full screen' : 'Prayer times shown');
        break;
      case 'presentationOnline':
        if (value !== 'camera' && value !== 'slides' && value !== 'monitor') {
          throw new Error('Choose camera, slides or monitor for presentationOnline.');
        }
        patch.presentationOnline = value;
        summary.push(value === 'camera' ? 'Camera only' : value === 'slides' ? 'Presentation only' : 'Match monitor');
        break;
      case 'streamMode':
        if (value !== 'direct' && value !== 'relay') throw new Error('Choose direct or relay for streamMode.');
        if (busy) throw new Error('Wait for the current stream or test to finish before changing the upload route.');
        if (value === 'relay' && !context.relayConfigured) throw new Error('Set up the relay on the screen computer first.');
        patch.streamMode = value;
        summary.push(value === 'relay' ? 'Relay upload' : 'Direct upload');
        break;
      default:
        throw new Error('Unsupported screen setting. Nothing changed.');
    }
  }
  if (visible !== undefined && patch.presentationEnabled === false) {
    throw new Error('Cannot change visibility while disabling presentations.');
  }
  if (start && patch.presentationOnline && patch.presentationOnline !== 'camera' &&
      (!(visible ?? context.presentationVisible) || patch.presentationEnabled === false)) {
    throw new Error('Start the presentation first. No broadcast started.');
  }
  return { patch, visible, message: summary.join(' · ') };
}
