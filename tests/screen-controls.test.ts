import assert from 'node:assert/strict';
import { test } from 'node:test';
import { screenControls, validateControls } from '../server/screen-controls';

const idle = {
  live: false, draining: false, testing: false, relayConfigured: true, presentationVisible: null,
};
const talk = { ...idle, presentationVisible: true };

test('Muse reports only the public choices, distinguishes hidden from inactive, and maps full screen', () => {
  const settings = {
    presentationEnabled: true, presentationShowPrayerTimes: true, presentationOnline: 'monitor' as const,
    streamMode: 'relay' as const, websiteStreamEnabled: false, websiteStreamKey: 'never sent in status',
  };
  assert.deepEqual(screenControls(settings, { ...idle, live: true }), {
    version: 1, allowed: false, presentationEnabled: true, presentationVisible: null,
    presentationFullScreen: false, presentationOnline: 'monitor', streamMode: 'relay',
    routeLocked: true, relayConfigured: true,
  });
  assert.equal(screenControls(settings, { ...talk, presentationVisible: false }).presentationVisible, false);
  assert.deepEqual(validateControls({ presentationFullScreen: false }, idle, false).patch,
    { presentationShowPrayerTimes: true });
  assert.deepEqual(validateControls({ presentationEnabled: true, presentationFullScreen: true }, idle, false).patch,
    { presentationEnabled: true, presentationShowPrayerTimes: false });
});

test('Muse rejects empty, malformed and mixed unsupported settings as a whole', () => {
  for (const raw of [null, [], {}, 'direct', { presentationEnabled: 1 }, { presentationFullScreen: 'false' },
    { presentationVisible: 0 }, { presentationOnline: 'both' }, { streamMode: 'auto' },
    { presentationEnabled: true, websiteStreamEnabled: true }, { streamOn: true }, { streamTitle: 'title' },
    JSON.parse('{"__proto__":{"streamOn":true}}')]) {
    assert.throws(() => validateControls(raw, talk, false));
  }
  assert.throws(() => validateControls({ presentationVisible: false }, idle, false));
  assert.throws(() => validateControls({ presentationVisible: true, presentationEnabled: false }, talk, false));
});

test('website route changes and configured starts respect the same busy states as Admin', () => {
  for (const flag of ['live', 'testing', 'draining']) {
    const busy = { ...talk, [flag]: true };
    assert.throws(() => validateControls({ streamMode: 'direct' }, busy, false));
    assert.throws(() => validateControls({ presentationOnline: 'camera' }, busy, true));
    assert.equal(validateControls({ presentationVisible: false }, busy, false).visible, false);
  }
  assert.throws(() => validateControls({ streamMode: 'relay' }, { ...idle, relayConfigured: false }, false));
  assert.deepEqual(validateControls({ streamMode: 'direct', presentationOnline: 'camera' }, idle, true).patch,
    { streamMode: 'direct', presentationOnline: 'camera' });
});

test('configured starts never silently substitute camera for an explicit presentation request', () => {
  for (const presentationOnline of ['slides', 'monitor']) {
    const choice = { presentationOnline, streamMode: 'relay' };
    assert.throws(() => validateControls(choice, idle, true));
    assert.throws(() => validateControls({ ...choice, presentationVisible: false }, talk, true));
    assert.deepEqual(validateControls(choice, idle, false).patch, choice);
    const show = validateControls({ ...choice, presentationVisible: true }, { ...talk, presentationVisible: false }, true);
    assert.equal(show.visible, true);
    assert.deepEqual(show.patch, choice);
  }
});
