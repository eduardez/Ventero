/**
 * File: tests/queue-selection.test.ts
 * Purpose: PR manifest queue selection contract unit tests: strict parser
 *          rejects unknown/nested/unsupported YAML, enforces runtime bounds and
 *          queue name rules without any DB or ClearML side effects.
 * Backlinks: src/lib/schemas/queue-manifest.ts, contracts/queue-manifest/README.md
 */
import { describe, expect, it } from 'vitest';
import { parseQueueManifestYaml } from '$lib/schemas/queue-manifest';

const valid = `# PR queue declaration
version: 1
queue: vram-24gb
image: pytorch-2-7-cuda12
entrypoint: eval.py
max_runtime_minutes: 90
`;

describe('queue manifest parser', () => {
  it('parses the declarative five-key manifest', () => {
    expect(parseQueueManifestYaml(valid)).toEqual({
      version: 1,
      queue: 'vram-24gb',
      image: 'pytorch-2-7-cuda12',
      entrypoint: 'eval.py',
      max_runtime_minutes: 90,
    });
  });

  it('strips single and double quoted scalars and inline comments', () => {
    const parsed = parseQueueManifestYaml(
      `version: 1
queue: "vram 24gb" # inline comment
image: 'pytorch-2-7-cuda12'
entrypoint: eval.py
max_runtime_minutes: 10
`.replace('vram 24gb', 'vram-24gb'),
    );
    expect(parsed.queue).toBe('vram-24gb');
    expect(parsed.max_runtime_minutes).toBe(10);
  });

  it('rejects unknown keys, nested yaml, lists, tabs and traversal entrypoints', () => {
    expect(() => parseQueueManifestYaml(`${valid}node: gpu-1\n`)).toThrow(/Unrecognized key|unrecognized/i);
    expect(() => parseQueueManifestYaml(`${valid}  nested: 1\n`)).toThrow(/nested YAML/);
    expect(() => parseQueueManifestYaml(`${valid}- item\n`)).toThrow(/lists are not supported/);
    expect(() => parseQueueManifestYaml(`${valid}\tqueue: x\n`)).toThrow(/tabs are not allowed/);
    expect(() => parseQueueManifestYaml(valid.replace('eval.py', '../eval.py'))).toThrow(/relative|traversal/i);
    expect(() => parseQueueManifestYaml(valid.replace('vram-24gb', 'bad queue'))).toThrow(/queue must be/);
    expect(() => parseQueueManifestYaml(valid.replace('90', '241'))).toThrow(/<=240|max_runtime_minutes/);
    expect(() => parseQueueManifestYaml(valid.replace('90', '0'))).toThrow(/max_runtime_minutes/);
    expect(() => parseQueueManifestYaml(valid.replace('version: 1', 'version: 2'))).toThrow();
    expect(() => parseQueueManifestYaml('version: 1\nversion: 1\n')).toThrow(/duplicate key/);
    expect(() => parseQueueManifestYaml(valid.replace('90', '1'.repeat(6000)))).toThrow();
  });
});
