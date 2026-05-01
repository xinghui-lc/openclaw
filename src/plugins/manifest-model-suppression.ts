import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  buildModelCatalogMergeKey,
  planManifestModelCatalogSuppressions,
  type ManifestModelCatalogSuppressionEntry,
} from "../model-catalog/index.js";
import { normalizeLowercaseStringOrEmpty } from "../shared/string-coerce.js";
import { loadPluginManifestRegistryForPluginRegistry } from "./plugin-registry.js";

function listManifestModelCatalogSuppressions(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
}): readonly ManifestModelCatalogSuppressionEntry[] {
  const registry = loadPluginManifestRegistryForPluginRegistry({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
  const planned = planManifestModelCatalogSuppressions({ registry });
  return planned.suppressions;
}

export type BuiltInModelSuppressionPredicate = (input: {
  provider?: string | null;
  id?: string | null;
  baseUrl?: string | null;
}) => boolean;

// Builds a predicate that snapshots the manifest registry and the planned
// suppression list once, so a caller filtering many catalog entries (e.g.
// loadModelCatalog walking 900+ pi-sdk entries) does not pay the
// registry-load + plan cost per call. Scoped to a single flow — the plugins
// boundary forbids persistent caches for control-plane answers.
export function buildBuiltInModelSuppressionPredicate(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): BuiltInModelSuppressionPredicate {
  const env = params.env ?? process.env;
  const suppressions = listManifestModelCatalogSuppressions({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env,
  });
  const byMergeKey = new Map<string, ManifestModelCatalogSuppressionEntry[]>();
  for (const entry of suppressions) {
    const bucket = byMergeKey.get(entry.mergeKey);
    if (bucket) {
      bucket.push(entry);
    } else {
      byMergeKey.set(entry.mergeKey, [entry]);
    }
  }
  return (input) => {
    const provider = normalizeLowercaseStringOrEmpty(input.provider);
    const modelId = normalizeLowercaseStringOrEmpty(input.id);
    if (!provider || !modelId) {
      return false;
    }
    const candidates = byMergeKey.get(buildModelCatalogMergeKey(provider, modelId));
    if (!candidates) {
      return false;
    }
    for (const candidate of candidates) {
      if (
        manifestSuppressionMatchesConditions({
          suppression: candidate,
          provider,
          baseUrl: input.baseUrl ?? null,
          config: params.config,
        })
      ) {
        return true;
      }
    }
    return false;
  };
}

function buildManifestSuppressionError(params: {
  provider: string;
  modelId: string;
  reason?: string;
}): string {
  const ref = `${params.provider}/${params.modelId}`;
  return params.reason ? `Unknown model: ${ref}. ${params.reason}` : `Unknown model: ${ref}.`;
}

function normalizeBaseUrlHost(baseUrl: string | null | undefined): string {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return "";
  }
  try {
    return normalizeSuppressionHost(new URL(trimmed).hostname);
  } catch {
    return "";
  }
}

function normalizeSuppressionHost(host: string): string {
  return normalizeLowercaseStringOrEmpty(host).replace(/\.+$/, "");
}

function resolveConfiguredProviderValue(params: {
  provider: string;
  config?: OpenClawConfig;
}): { api?: string; baseUrl?: string } | undefined {
  const providers = params.config?.models?.providers;
  if (!providers) {
    return undefined;
  }
  for (const [providerId, entry] of Object.entries(providers)) {
    if (normalizeLowercaseStringOrEmpty(providerId) !== params.provider) {
      continue;
    }
    return {
      api: normalizeLowercaseStringOrEmpty(entry?.api),
      baseUrl: typeof entry?.baseUrl === "string" ? entry.baseUrl : undefined,
    };
  }
  return undefined;
}

function manifestSuppressionMatchesConditions(params: {
  suppression: ManifestModelCatalogSuppressionEntry;
  provider: string;
  baseUrl?: string | null;
  config?: OpenClawConfig;
}): boolean {
  const when = params.suppression.when;
  if (!when) {
    return true;
  }
  const configuredProvider = resolveConfiguredProviderValue({
    provider: params.provider,
    config: params.config,
  });
  if (when.providerConfigApiIn?.length && configuredProvider?.api) {
    const allowedApis = new Set(when.providerConfigApiIn.map(normalizeLowercaseStringOrEmpty));
    if (!allowedApis.has(configuredProvider.api)) {
      return false;
    }
  }
  if (when.baseUrlHosts?.length) {
    const baseUrlHost = normalizeBaseUrlHost(params.baseUrl ?? configuredProvider?.baseUrl);
    if (!baseUrlHost) {
      return false;
    }
    const allowedHosts = new Set(when.baseUrlHosts.map(normalizeSuppressionHost));
    if (!allowedHosts.has(baseUrlHost)) {
      return false;
    }
  }
  return true;
}

export function clearManifestModelSuppressionCacheForTest(): void {
  // Manifest suppressions are read fresh. Keep the test hook as a no-op.
}

export function resolveManifestBuiltInModelSuppression(params: {
  provider?: string | null;
  id?: string | null;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  baseUrl?: string | null;
}) {
  const provider = normalizeLowercaseStringOrEmpty(params.provider);
  const modelId = normalizeLowercaseStringOrEmpty(params.id);
  if (!provider || !modelId) {
    return undefined;
  }
  const mergeKey = buildModelCatalogMergeKey(provider, modelId);
  const suppression = listManifestModelCatalogSuppressions({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env ?? process.env,
  }).find(
    (entry) =>
      entry.mergeKey === mergeKey &&
      manifestSuppressionMatchesConditions({
        suppression: entry,
        provider,
        baseUrl: params.baseUrl,
        config: params.config,
      }),
  );
  if (!suppression) {
    return undefined;
  }
  return {
    suppress: true,
    errorMessage: buildManifestSuppressionError({
      provider,
      modelId,
      reason: suppression.reason,
    }),
  };
}
