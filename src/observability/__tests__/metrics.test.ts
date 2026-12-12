import { afterEach, describe, expect, it } from 'vitest';
import { getMetricSamples, metrics, resetMetricSamples } from '../metrics.js';

describe('metrics', () => {
  afterEach(() => {
    resetMetricSamples();
  });

  it('Given recall instrumentation records samples, when metrics are read, then histogram and counter samples are available', () => {
    metrics.histogram('recall_duration_ms', 12, { scope: 'project', ok: true });
    metrics.counter('layer_degraded_total', 1, { layer: 'vector', scope: 'project' });

    expect(getMetricSamples()).toEqual([
      expect.objectContaining({
        type: 'histogram',
        name: 'recall_duration_ms',
        value: 12,
        fields: { scope: 'project', ok: true },
        timestamp: expect.any(String),
      }),
      expect.objectContaining({
        type: 'counter',
        name: 'layer_degraded_total',
        value: 1,
        fields: { layer: 'vector', scope: 'project' },
        timestamp: expect.any(String),
      }),
    ]);
  });
});
