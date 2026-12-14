import { describe, expect, it } from 'vitest';
import { phraseEvents } from '../src/browser.js';

describe('a phrase as the events sent, by beat', () => {
  it('each note its on and, after it, its off — before the phrase ends; at one beat an off before an on', () => {
    const events = phraseEvents({ bpm: 120, beats: 4, notes: [[0, 60, 1], [1, 60, 1, 0.5], [3, 64, 8]] });
    expect(events.map((e) => [e.t, e.on, e.key])).toEqual([[0, true, 60], [0.99, false, 60], [1, true, 60], [1.99, false, 60], [3, true, 64], [3.99, false, 64]]);
    expect(events[2].velocity).toBe(0.5);
    expect(events[0].velocity).toBe(0.8);
  });
  it('a note shorter than the gap before an off, and one at the very end: its off still after its on, inside the phrase', () => {
    for (const notes of [[[0, 60, 0.005]], [[3.995, 60, 1]]] as [number, number, number][][]) {
      const [on, off] = phraseEvents({ bpm: 120, beats: 4, notes });
      expect([on.on, off.on]).toEqual([true, false]);
      expect(off.t).toBeGreaterThan(on.t);
      expect(off.t).toBeLessThan(4);
    }
  });
  it('a note that begins outside the phrase is none of it; a phrase without notes has none', () => {
    expect(phraseEvents({ bpm: 120, beats: 16, notes: [[16, 60, 1], [-1, 61, 1]] })).toEqual([]);
    expect(phraseEvents({ bpm: 120, beats: 16 })).toEqual([]);
  });
  it('a phrase no beats long is refused: it would never end', () => {
    for (const beats of [0, -4, Number.NaN, Infinity]) expect(() => phraseEvents({ bpm: 120, beats, notes: [[0, 60, 1]] })).toThrow('a phrase is some beats long');
  });
});
