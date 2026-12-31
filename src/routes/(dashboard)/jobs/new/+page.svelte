<!-- File: src/routes/(dashboard)/jobs/new/+page.svelte
 * Purpose: 6-step job creation wizard — Source, Environment, Resources, Parameters, Scheduling Preview, Review & Submit.
 * Backlinks: /api/v1/jobs, /api/v1/scheduling/simulate, src/lib/schemas/domain.ts
 * Last: 2025-12-30 -->
<script lang="ts">
  import { createMutation, createQuery } from '@tanstack/svelte-query';
  import { goto } from '$app/navigation';
  import { api } from '$lib/api';
  import PageHeader from '$lib/components/aspa/page-header.svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Card from '$lib/components/ui/card.svelte';
  import Input from '$lib/components/ui/input.svelte';
  import Select from '$lib/components/ui/select.svelte';
  import { toast } from '$lib/components/ui/toast.svelte';

  const steps = ['Source', 'Environment', 'Resources', 'Parameters', 'Scheduling Preview', 'Review & Submit'];
  let step = $state(0);
  let repo = $state('cervanteslabs/gpu-smoke');
  let commit_sha = $state('');
  let manifest_path = $state('cervantes.yaml');
  let image = $state('pytorch/pytorch:2.7.1-cuda12.6-cudnn9-runtime');
  let image_digest = $state('sha256:2b59b1b91885677814f78be1f8df48a25d5dc952eb6580eaecfefca510f9afd3');
  let cpu = $state('4');
  let ram = $state('16');
  let gpu_count = $state('1');
  let vram_gb_required = $state('4');
  let needs_bf16 = $state('false');
  let max_runtime_minutes = $state('10');
  let priority = $state('1');
  let dataset_key = $state('');
  let trust_profile = $state('TRUSTED_SMOKE');
  let params = $state('{}');
  let submittedJob = $state<Record<string, any> | null>(null);

  const resources = $derived({
    cpu: Number(cpu) || 1,
    ram_gb: Number(ram) || 1,
    gpu: { count: Number(gpu_count) || 1, vram_gb: Number(vram_gb_required) || 1, needs_bf16: needs_bf16 === 'true' },
  });

  const simulateQuery = createQuery(() => ({
    queryKey: ['scheduling-simulate', repo, image, vram_gb_required, needs_bf16, trust_profile],
    queryFn: () => api('/api/v1/scheduling/simulate', {
      method: 'POST',
      body: JSON.stringify({
        job: { repo, commit_sha, image, image_digest, resources, vram_gb_required: Number(vram_gb_required), needs_bf16: needs_bf16 === 'true', trust_profile, priority: Number(priority) },
      }),
    }),
    enabled: step === 4,
    retry: false,
  }));

  const submitMutation = createMutation(() => ({
    mutationFn: () => {
      let parsedParams: unknown = {};
      try { parsedParams = JSON.parse(params); } catch { throw new Error('Parameters must be valid JSON'); }
      return api('/api/v1/jobs', {
        method: 'POST',
        body: JSON.stringify({
          repo, commit_sha, manifest_hash: manifest_path, image, image_digest,
          resources, vram_gb_required: Number(vram_gb_required), needs_bf16: needs_bf16 === 'true',
          priority: Number(priority), trust_profile, params: parsedParams,
          max_runtime_minutes: Number(max_runtime_minutes), dataset_key,
        }),
      });
    },
    onSuccess: (data) => {
      submittedJob = data as Record<string, any>;
      toast('Job submitted', 'success');
    },
    onError: (err) => toast(`Submit failed: ${String(err)}`, 'error'),
  }));

  function next() { if (step < steps.length - 1) step += 1; }
  function back() { if (step > 0) step -= 1; }
  function reset() { submittedJob = null; step = 0; }
</script>

<PageHeader title="Create job" description="Wizard with dry-run scheduling preview. Submission never bypasses validation or review." />

{#if submittedJob}
  <Card class="p-6">
    <h2 class="text-lg font-semibold">Job submitted</h2>
    <p class="mt-1 text-sm text-muted-foreground">Display ID: <span class="font-mono">{submittedJob.display_id ?? submittedJob.id ?? '—'}</span></p>
    <pre class="mt-4 max-h-72 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(submittedJob, null, 2)}</pre>
    <div class="mt-4 flex gap-2">
      <Button onclick={() => goto('/jobs')}>View jobs</Button>
      <Button variant="outline" onclick={reset}>Submit another</Button>
    </div>
  </Card>
{:else}
  <ol class="mb-6 grid gap-2 sm:grid-cols-6">
    {#each steps as label, index (label)}
      <li class={index === step ? 'rounded-md border border-primary bg-primary/10 px-3 py-2 text-xs font-medium' : index < step ? 'rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground' : 'rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground'}>
        {index + 1}. {label}
      </li>
    {/each}
  </ol>

  <Card class="max-w-3xl p-6">
    {#if step === 0}
      <div class="space-y-4">
        <Input label="Repository" placeholder="owner/repo" bind:value={repo} />
        <Input label="Commit SHA (immutable)" placeholder="40-char SHA" bind:value={commit_sha} />
        <Input label="Manifest path" bind:value={manifest_path} />
      </div>
    {:else if step === 1}
      <div class="space-y-4">
        <Input label="Runtime image alias / reference" bind:value={image} />
        <Input label="Image digest (immutable)" bind:value={image_digest} />
        <Select label="Trust profile" bind:value={trust_profile} options={[
          { value: 'TRUSTED_SMOKE', label: 'TRUSTED_SMOKE' },
          { value: 'REVIEWED_RESEARCH', label: 'REVIEWED_RESEARCH' },
          { value: 'DEDICATED_SECURE', label: 'DEDICATED_SECURE' },
        ]} />
      </div>
    {:else if step === 2}
      <div class="grid gap-4 sm:grid-cols-2">
        <Input label="CPU cores (max 16)" type="number" bind:value={cpu} />
        <Input label="RAM GB (max 64)" type="number" bind:value={ram} />
        <Input label="GPU count (must be 1)" type="number" bind:value={gpu_count} />
        <Input label="VRAM GB required" type="number" bind:value={vram_gb_required} />
        <Select label="BF16 required" bind:value={needs_bf16} options={[
          { value: 'false', label: 'No' },
          { value: 'true', label: 'Yes' },
        ]} />
        <Input label="Max runtime minutes (smoke ≤ 10, training ≤ 240)" type="number" bind:value={max_runtime_minutes} />
      </div>
    {:else if step === 3}
      <div class="space-y-4">
        <Input label="Priority (1-10)" type="number" bind:value={priority} />
        <Input label="Dataset key (optional allowlisted)" bind:value={dataset_key} />
        <label class="block space-y-1.5">
          <span class="text-xs font-medium text-muted-foreground">Parameters (JSON)</span>
          <textarea bind:value={params} rows="8" class="w-full rounded-md border border-input bg-background p-3 font-mono text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"></textarea>
        </label>
      </div>
    {:else if step === 4}
      <div class="space-y-3">
        <h2 class="text-sm font-semibold">Dry-run scheduling preview</h2>
        <p class="text-xs text-muted-foreground">Uses the same selection policy as the real scheduler; does not reserve resources or create remote tasks.</p>
        {#if simulateQuery.isPending}
          <div class="h-28 animate-pulse rounded-md border bg-muted/40"></div>
        {:else if simulateQuery.isError}
          <div class="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-400">Preview unavailable: {String(simulateQuery.error)}</div>
        {:else}
          <pre class="max-h-72 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(simulateQuery.data, null, 2)}</pre>
        {/if}
      </div>
    {:else}
      <div class="space-y-3">
        <h2 class="text-sm font-semibold">Review & submit</h2>
        <pre class="max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify({
          repo, commit_sha, manifest_path, image, image_digest,
          resources, vram_gb_required: Number(vram_gb_required), needs_bf16: needs_bf16 === 'true',
          priority: Number(priority), trust_profile, dataset_key, max_runtime_minutes: Number(max_runtime_minutes), params,
        }, null, 2)}</pre>
        <p class="text-xs text-muted-foreground">Submission enters SUBMITTED and follows the server-side state machine. Invalid transitions are rejected.</p>
      </div>
    {/if}

    <div class="mt-6 flex justify-between border-t pt-4">
      <Button variant="outline" disabled={step === 0} onclick={back}>Back</Button>
      {#if step < steps.length - 1}
        <Button onclick={next}>Next</Button>
      {:else}
        <Button disabled={submitMutation.isPending} onclick={() => submitMutation.mutate()}>{submitMutation.isPending ? 'Submitting…' : 'Submit job'}</Button>
      {/if}
    </div>
  </Card>
{/if}
