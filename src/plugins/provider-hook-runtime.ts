import { normalizeProviderId } from "../agents/provider-id.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeLowercaseStringOrEmpty } from "../shared/string-coerce.js";
import { getLoadedRuntimePluginRegistry } from "./active-runtime-registry.js";
import {
  resolveConfigScopedRuntimeCacheValue,
  type ConfigScopedRuntimeCache,
} from "./plugin-cache-primitives.js";
import { resolvePluginControlPlaneFingerprint } from "./plugin-control-plane-context.js";
import { resolveProviderConfigApiOwnerHint } from "./provider-config-owner.js";
import { isPluginProvidersLoadInFlight, resolvePluginProviders } from "./providers.runtime.js";
import type { PluginRegistry } from "./registry-types.js";
import { getActivePluginRegistryWorkspaceDirFromState } from "./runtime-state.js";
import type {
  ProviderPlugin,
  ProviderExtraParamsForTransportContext,
  ProviderPrepareExtraParamsContext,
  ProviderResolveAuthProfileIdContext,
  ProviderFollowupFallbackRouteContext,
  ProviderFollowupFallbackRouteResult,
  ProviderWrapStreamFnContext,
} from "./types.js";

const providerRuntimePluginCache: ConfigScopedRuntimeCache<ProviderPlugin | null> = new WeakMap();
const PREPARED_PROVIDER_RUNTIME_SURFACES = ["channel"] as const;

export type ProviderRuntimePluginLookupParams = {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  applyAutoEnable?: boolean;
  bundledProviderAllowlistCompat?: boolean;
  bundledProviderVitestCompat?: boolean;
  installBundledRuntimeDeps?: boolean;
};

export type ProviderRuntimePluginHandle = ProviderRuntimePluginLookupParams & {
  plugin?: ProviderPlugin;
};

export type ProviderRuntimePluginHandleParams = ProviderRuntimePluginLookupParams & {
  runtimeHandle?: ProviderRuntimePluginHandle;
};

function matchesProviderId(provider: ProviderPlugin, providerId: string): boolean {
  const normalized = normalizeProviderId(providerId);
  if (!normalized) {
    return false;
  }
  if (normalizeProviderId(provider.id) === normalized) {
    return true;
  }
  return [...(provider.aliases ?? []), ...(provider.hookAliases ?? [])].some(
    (alias) => normalizeProviderId(alias) === normalized,
  );
}

function resolveProviderRuntimePluginCacheKey(params: ProviderRuntimePluginLookupParams): string {
  return JSON.stringify({
    provider: normalizeLowercaseStringOrEmpty(params.provider),
    pluginControlPlane: resolvePluginControlPlaneFingerprint({
      config: params.config,
      env: params.env,
      workspaceDir: params.workspaceDir,
    }),
    plugins: params.config?.plugins,
    models: params.config?.models?.providers,
    workspaceDir: params.workspaceDir ?? "",
    applyAutoEnable: params.applyAutoEnable ?? null,
    bundledProviderAllowlistCompat: params.bundledProviderAllowlistCompat ?? null,
    bundledProviderVitestCompat: params.bundledProviderVitestCompat ?? null,
  });
}

function matchesProviderLiteralId(provider: ProviderPlugin, providerId: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(providerId);
  return !!normalized && normalizeLowercaseStringOrEmpty(provider.id) === normalized;
}

function findProviderRuntimePluginInLoadedRegistries(params: {
  lookup: ProviderRuntimePluginLookupParams;
  apiOwnerHint?: string;
}): ProviderPlugin | undefined {
  const activeRegistry = getLoadedRuntimePluginRegistry({
    env: params.lookup.env,
    workspaceDir: params.lookup.workspaceDir,
  });
  const activePlugin = activeRegistry
    ? findProviderRuntimePluginInRegistry({
        registry: activeRegistry,
        provider: params.lookup.provider,
        apiOwnerHint: params.apiOwnerHint,
      })
    : undefined;
  if (activePlugin) {
    return activePlugin;
  }
  for (const surface of PREPARED_PROVIDER_RUNTIME_SURFACES) {
    const registry = getLoadedRuntimePluginRegistry({
      env: params.lookup.env,
      workspaceDir: params.lookup.workspaceDir,
      surface,
    });
    const plugin = registry
      ? findProviderRuntimePluginInRegistry({
          registry,
          provider: params.lookup.provider,
          apiOwnerHint: params.apiOwnerHint,
        })
      : undefined;
    if (plugin) {
      return plugin;
    }
  }
  return undefined;
}

function findProviderRuntimePluginInRegistry(params: {
  registry: PluginRegistry;
  provider: string;
  apiOwnerHint?: string;
}): ProviderPlugin | undefined {
  return params.registry.providers
    .map((entry) => Object.assign({}, entry.provider, { pluginId: entry.pluginId }))
    .find((plugin) => {
      if (params.apiOwnerHint) {
        return (
          matchesProviderLiteralId(plugin, params.provider) ||
          matchesProviderId(plugin, params.apiOwnerHint)
        );
      }
      return matchesProviderId(plugin, params.provider);
    });
}

export function resolveProviderPluginsForHooks(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  onlyPluginIds?: string[];
  providerRefs?: readonly string[];
  applyAutoEnable?: boolean;
  bundledProviderAllowlistCompat?: boolean;
  bundledProviderVitestCompat?: boolean;
}): ProviderPlugin[] {
  const env = params.env ?? process.env;
  const workspaceDir = params.workspaceDir ?? getActivePluginRegistryWorkspaceDirFromState();
  // Dev fast-path: short-circuit ONLY for exploratory per-call iterations
  // (no onlyPluginIds and no providerRefs from the caller). The catalog path
  // explicitly passes onlyPluginIds — it must keep working. Per-call hook
  // fallback loops (e.g. normalizeProviderTransportWithPlugin line 445) walk
  // every plugin to find one with the hook, paying ~9s each time. Volcengine
  // registers none of those iteration hooks, so [] is the correct answer.
  const __skipRaw = env.OPENCLAW_DEV_SKIP_PROVIDER_HOOKS?.trim().toLowerCase();
  if (
    (__skipRaw === "1" || __skipRaw === "true") &&
    !params.onlyPluginIds?.length &&
    !params.providerRefs?.length
  ) {
    return [];
  }
  // Dev opt-out: honor OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST. Without this, a
  // plugin-fallback hook lookup (e.g. isReasoningTagProvider for an alias
  // provider that didn't make it into the cached runtime set) loads all
  // bundled provider runtimes synchronously and wedges chat.send for ~100s
  // on the first call after gateway start.
  const allowlistRaw = env.OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST?.trim();
  if (allowlistRaw && !params.onlyPluginIds) {
    const allow = allowlistRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (allow.length > 0) {
      params = { ...params, onlyPluginIds: allow };
    }
  }
  if (
    isPluginProvidersLoadInFlight({
      ...params,
      workspaceDir,
      env,
      activate: false,
      applyAutoEnable: params.applyAutoEnable,
      bundledProviderAllowlistCompat: params.bundledProviderAllowlistCompat ?? true,
      bundledProviderVitestCompat: params.bundledProviderVitestCompat ?? true,
    })
  ) {
    return [];
  }
  // Dev opt-in: when OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST is set, force cache:true.
  // The default cache:false makes every per-call hook lookup pay the full 13-24s
  // plugin runtime cold-load. With a fixed dev allowlist, the cached set is correct
  // and subsequent calls are instant.
  const __useCache = Boolean(env.OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST?.trim());
  const resolved = resolvePluginProviders({
    ...params,
    workspaceDir,
    env,
    activate: false,
    cache: __useCache,
    applyAutoEnable: params.applyAutoEnable,
    bundledProviderAllowlistCompat: params.bundledProviderAllowlistCompat ?? true,
    bundledProviderVitestCompat: params.bundledProviderVitestCompat ?? true,
  });
  return resolved;
}

export function resolveProviderRuntimePlugin(
  params: ProviderRuntimePluginLookupParams,
): ProviderPlugin | undefined {
  // Dev fast-path: if OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST is set AND the
  // requested provider isn't in it, no plugin in the dev allowlist can
  // possibly own this provider's runtime hooks. Return undefined immediately
  // instead of triggering a 13-25s full plugin runtime load only to find none.
  const __envForFast = params.env ?? process.env;
  const __allowlistRaw = __envForFast.OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST?.trim();
  if (__allowlistRaw) {
    const __allow = new Set(
      __allowlistRaw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    const __normalizedProvider = normalizeProviderId(params.provider);
    const __apiOwnerHint = resolveProviderConfigApiOwnerHint({
      provider: params.provider,
      config: params.config,
    });
    const __normalizedHint = __apiOwnerHint ? normalizeProviderId(__apiOwnerHint) : null;
    // Honor known volcengine alias mapping: volcengine-plan owned by volcengine.
    const __pluginOwnerCandidates = new Set<string>();
    if (__normalizedProvider) __pluginOwnerCandidates.add(__normalizedProvider);
    if (__normalizedHint) __pluginOwnerCandidates.add(__normalizedHint);
    if (__normalizedProvider === "volcengine-plan") __pluginOwnerCandidates.add("volcengine");
    let __anyAllowed = false;
    for (const __cand of __pluginOwnerCandidates) {
      if (__allow.has(__cand.toLowerCase())) {
        __anyAllowed = true;
        break;
      }
    }
    if (!__anyAllowed) {
      return undefined;
    }
  }
  // Aggressive dev short-circuit: even when the provider IS in the allowlist,
  // skip the full plugin runtime load if env says we don't need provider
  // runtime hooks at all. Volcengine doesn't register prepareDynamicModel /
  // runProviderDynamicModel / applyResolvedTransport / etc — they're all
  // undefined either way, so returning undefined here is no-op for the
  // configured provider but saves the 8-25s loader cost per call. This guard
  // is OUTSIDE the allowlist block so it applies even without an allowlist.
  const __skipRawAlways = __envForFast.OPENCLAW_DEV_SKIP_PROVIDER_HOOKS?.trim().toLowerCase();
  if (__skipRawAlways === "1" || __skipRawAlways === "true") {
    return undefined;
  }
  const apiOwnerHint = resolveProviderConfigApiOwnerHint({
    provider: params.provider,
    config: params.config,
  });
  const loadedPlugin = findProviderRuntimePluginInLoadedRegistries({
    lookup: params,
    apiOwnerHint,
  });
  if (loadedPlugin) {
    return loadedPlugin;
  }
  const cacheConfig = params.env && params.env !== process.env ? undefined : params.config;
  const plugin = resolveConfigScopedRuntimeCacheValue({
    cache: providerRuntimePluginCache,
    config: cacheConfig,
    key: resolveProviderRuntimePluginCacheKey(params),
    load: () => {
      return (
        resolveProviderPluginsForHooks({
          config: params.config,
          workspaceDir: params.workspaceDir ?? getActivePluginRegistryWorkspaceDirFromState(),
          env: params.env,
          providerRefs: apiOwnerHint ? [params.provider, apiOwnerHint] : [params.provider],
          applyAutoEnable: params.applyAutoEnable,
          bundledProviderAllowlistCompat: params.bundledProviderAllowlistCompat,
          bundledProviderVitestCompat: params.bundledProviderVitestCompat,
        }).find((plugin) => {
          if (apiOwnerHint) {
            return (
              matchesProviderLiteralId(plugin, params.provider) ||
              matchesProviderId(plugin, apiOwnerHint)
            );
          }
          return matchesProviderId(plugin, params.provider);
        }) ?? null
      );
    },
  });
  return plugin ?? undefined;
}

export function resolveProviderHookPlugin(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): ProviderPlugin | undefined {
  // Dev fast-path: same as resolveProviderRuntimePlugin — when
  // OPENCLAW_DEV_SKIP_PROVIDER_HOOKS is set, return undefined immediately so
  // every normalize* / apply* / resolve*WithPlugin caller becomes a no-op
  // instead of paying 8-25s plugin runtime cold-load. Safe for providers (like
  // volcengine) that don't register any of these hook methods.
  const __envForFast = params.env ?? process.env;
  const __skipRaw = __envForFast.OPENCLAW_DEV_SKIP_PROVIDER_HOOKS?.trim().toLowerCase();
  if (__skipRaw === "1" || __skipRaw === "true") {
    return undefined;
  }
  return (
    resolveProviderRuntimePlugin(params) ??
    resolveProviderPluginsForHooks({
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
    }).find((candidate) => matchesProviderId(candidate, params.provider))
  );
}

export function resolveProviderRuntimePluginHandle(
  params: ProviderRuntimePluginLookupParams,
): ProviderRuntimePluginHandle {
  const workspaceDir = params.workspaceDir ?? getActivePluginRegistryWorkspaceDirFromState();
  const env = params.env;
  const runtimePlugin = resolveProviderRuntimePlugin({
    ...params,
    workspaceDir,
    env,
  });

  return {
    ...params,
    workspaceDir,
    env,
    plugin: runtimePlugin,
  };
}

export function ensureProviderRuntimePluginHandle(
  params: ProviderRuntimePluginHandleParams,
): ProviderRuntimePluginHandle {
  return params.runtimeHandle ?? resolveProviderRuntimePluginHandle(params);
}

export function prepareProviderExtraParams(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  runtimeHandle?: ProviderRuntimePluginHandle;
  context: ProviderPrepareExtraParamsContext;
}) {
  return (
    ensureProviderRuntimePluginHandle(params).plugin?.prepareExtraParams?.(params.context) ??
    undefined
  );
}

export function resolveProviderExtraParamsForTransport(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  runtimeHandle?: ProviderRuntimePluginHandle;
  context: ProviderExtraParamsForTransportContext;
}) {
  return (
    ensureProviderRuntimePluginHandle(params).plugin?.extraParamsForTransport?.(params.context) ??
    undefined
  );
}

export function resolveProviderAuthProfileId(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  runtimeHandle?: ProviderRuntimePluginHandle;
  context: ProviderResolveAuthProfileIdContext;
}): string | undefined {
  const resolved = ensureProviderRuntimePluginHandle(params).plugin?.resolveAuthProfileId?.(
    params.context,
  );
  return typeof resolved === "string" && resolved.trim() ? resolved.trim() : undefined;
}

export function resolveProviderFollowupFallbackRoute(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  runtimeHandle?: ProviderRuntimePluginHandle;
  context: ProviderFollowupFallbackRouteContext;
}): ProviderFollowupFallbackRouteResult | undefined {
  return (
    ensureProviderRuntimePluginHandle(params).plugin?.followupFallbackRoute?.(params.context) ??
    undefined
  );
}

export function wrapProviderStreamFn(params: {
  provider: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  runtimeHandle?: ProviderRuntimePluginHandle;
  context: ProviderWrapStreamFnContext;
}) {
  return (
    ensureProviderRuntimePluginHandle(params).plugin?.wrapStreamFn?.(params.context) ?? undefined
  );
}
