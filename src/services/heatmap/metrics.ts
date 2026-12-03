const failures = { ingest: 0, publish: 0, storage: 0 };

export function recordHeatmapFailure(operation: keyof typeof failures): void {
  const count = ++failures[operation];
  if (count === 1 || count % 100 === 0) {
    console.warn("heatmap operation failures", { operation, count });
  }
}
