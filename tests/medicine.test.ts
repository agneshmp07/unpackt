import { describe, expect, it } from 'vitest';
import { auditPack } from '../src/audit';

describe('an Ayurvedic medicine filed as a food', () => {
  it('is not checked as a food', () => {
    const r = auditPack({
      productName: 'Badam Tail',
      category: 'biscuits',
      claims: [{ text: 'Ayurvedic Medicine', location: 'front' as const }, { text: 'Helps relieve constipation', location: 'front' as const }],
      ingredients: [{ name: 'Almond oil', declaredPercent: null, order: 0 }],
      nutrition: null,
      ocrConfidence: 0.95,
    });
    expect(r.status).toBe('unsupported_category');
    expect(r.flags).toEqual([]);
  });
});

describe('a medicine that lists an excipient', () => {
  it('is not checked as a food', () => {
    const r = auditPack({
      productName: 'Badam Tail',
      category: 'biscuits',
      claims: [{ text: 'Helps relieve constipation', location: 'front' as const }],
      ingredients: [{ name: 'Badam Tail (Prunus amygdalus, Kr.Oil)', declaredPercent: null, order: 0 }, { name: 'Excipient', declaredPercent: null, order: 1 }],
      nutrition: null,
      ocrConfidence: 0.95,
    });
    expect(r.flags).toEqual([]);
  });
});
